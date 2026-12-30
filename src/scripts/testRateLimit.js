const assert = require("assert");
const crypto = require("crypto");
const WebSocket = require("ws");
const { sleep, loginAs, apiAs, openRaw, createClient } = require("./helpers");

const PORT = process.env.PORT || 5000;
const BASE = `http://127.0.0.1:${PORT}`;

const need = (name) => {
  assert.ok(process.env[name], `${name} is missing in .env`);
  return process.env[name];
};

const postLogin = async (email, password) => {
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return { status: res.status, retryAfter: res.headers.get("retry-after") };
};

const handshake = (roomId, cookie) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/${roomId}`, {
      headers: cookie ? { Cookie: cookie } : {},
    });
    ws.on("unexpected-response", (req, res) => {
      resolve({ status: res.statusCode, retryAfter: res.headers["retry-after"] });
      res.resume();
    });
    ws.on("open", () => {
      ws.close();
      resolve({ status: 101 });
    });
    ws.on("error", () => {});
  });

(async () => {
  const cookieA = await loginAs(need("TEST_EMAIL"), need("TEST_PASSWORD"));
  const cookieB = await loginAs(need("TEST_EMAIL_B"), need("TEST_PASSWORD_B"));

  // 1. Too many failed logins for one account from one IP -> 429 with Retry-After
  const limit = Number(process.env.LOGIN_MAX_FAILURES || 5);
  const victim = `ratelimit-${crypto.randomBytes(4).toString("hex")}@example.com`;
  for (let i = 1; i <= limit; i++) {
    const r = await postLogin(victim, "wrong-password");
    assert.notStrictEqual(r.status, 429, `attempt ${i} was blocked too early`);
  }
  const blocked = await postLogin(victim, "wrong-password");
  assert.strictEqual(blocked.status, 429, `attempt ${limit + 1} should be blocked, got ${blocked.status}`);
  assert.ok(Number(blocked.retryAfter) > 0, "missing Retry-After header");
  console.log(`PASS 1: login blocked after ${limit} failures (Retry-After: ${blocked.retryAfter} s)`);

  // 2. The lock is per account: another email from the same IP still works normally
  const other = `ratelimit-${crypto.randomBytes(4).toString("hex")}@example.com`;
  assert.notStrictEqual((await postLogin(other, "wrong-password")).status, 429);
  console.log("PASS 2: a different account is not affected");

  // 3. Successful logins are refunded, so they never lock anyone out
  for (let i = 0; i < limit + 3; i++) await loginAs(process.env.TEST_EMAIL, process.env.TEST_PASSWORD);
  console.log(`PASS 3: ${limit + 3} successful logins in a row were never blocked`);

  // 4. A socket that floods messages is closed with 4029
  const created = await apiAs(cookieA, "POST", "/notes", { title: "rate limit test" });
  assert.strictEqual(created.status, 201);
  const noteId = created.data.note._id;

  const flood = await openRaw(noteId, cookieA);
  const closedWith = new Promise((resolve) => flood.on("close", (code) => resolve(code)));
  const emptyPresence = Buffer.from([1, 1, 0]); // a valid, empty presence message
  for (let i = 0; i < 2000; i++) flood.send(emptyPresence);
  const code = await Promise.race([closedWith, sleep(5000).then(() => "timeout")]);
  assert.strictEqual(code, 4029, `expected close code 4029, got ${code}`);
  console.log("PASS 4: a flooding socket was closed with code 4029");

  // 5. Normal fast typing is not affected (about 50 messages per second for 3 seconds)
  const typist = await createClient(noteId, "typist", cookieA);
  for (let i = 0; i < 150; i++) {
    typist.text.insert(typist.text.length, "x");
    await sleep(20);
  }
  assert.ok(typist.provider.wsconnected, "fast typing was wrongly rate limited");
  assert.strictEqual(typist.text.length, 150);
  typist.destroy();
  console.log("PASS 5: fast typing (about 50 messages/s) was not limited");

  // 6. Handshake limits per user, then per IP, then recovery once the window passes
  const userLimit = Number(process.env.WS_HANDSHAKES_PER_MIN_USER || 120);
  const ipLimit = Number(process.env.WS_HANDSHAKES_PER_MIN_IP || 300);

  if (Math.max(userLimit, ipLimit) > 2000) {
    console.log("SKIP 6: the handshake limits are set very high");
  } else {
    // user B asks for a note it has no access to, over and over
    let userBlockedAt = 0;
    for (let i = 1; i <= userLimit + 40 && !userBlockedAt; i++) {
      if ((await handshake(noteId, cookieB)).status === 429) userBlockedAt = i;
    }
    assert.ok(userBlockedAt > 0, "the per-user handshake limit never triggered");

    // anonymous clients, until the per-IP limit triggers
    let ipBlockedAt = 0;
    for (let i = 1; i <= ipLimit + 50 && !ipBlockedAt; i++) {
      if ((await handshake(noteId, "")).status === 429) ipBlockedAt = i;
    }
    assert.ok(ipBlockedAt > 0, "the per-IP handshake limit never triggered");
    console.log(`PASS 6: handshakes blocked per user (after ${userBlockedAt}) and per IP (after ${ipBlockedAt})`);

    // recovery: the owner can connect again once the one-minute windows end
    console.log("        waiting for the rate-limit windows to reset (up to about a minute)...");
    const start = Date.now();
    let recovered = false;
    while (Date.now() - start < 80000) {
      const a = await handshake(noteId, cookieA);
      const b = await handshake(noteId, cookieB);
      if (a.status === 101 && b.status !== 429) {
        recovered = true;
        break;
      }
      await sleep(3000);
    }
    assert.ok(recovered, "handshakes were still blocked after the window should have ended");
    console.log(`PASS 7: access came back after ${Math.round((Date.now() - start) / 1000)} s`);
  }

  await apiAs(cookieA, "DELETE", `/notes/${noteId}`);
  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});