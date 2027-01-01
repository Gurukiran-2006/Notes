const assert = require("assert");
const Y = require("yjs");
const awarenessProtocol = require("y-protocols/awareness");
const encoding = require("lib0/encoding");
const { sleep, waitFor, loginAs, apiAs, createClient, rawUpgradeStatus } = require("./helpers");

(async () => {
  const cookieA = await loginAs(process.env.TEST_EMAIL, process.env.TEST_PASSWORD);
  const cookieB = await loginAs(process.env.TEST_EMAIL_B, process.env.TEST_PASSWORD_B);

  const created = await apiAs(cookieA, "POST", "/notes", { title: "presence test" });
  assert.strictEqual(created.status, 201);
  const noteId = created.data.note._id;

  const share = (role) =>
    apiAs(cookieA, "POST", `/notes/${noteId}/share`, { email: process.env.TEST_EMAIL_B, role });
  const online = async () =>
    (await apiAs(cookieA, "GET", `/notes/${noteId}/presence`)).data.online;
  const seen = (observer, target) =>
    observer.provider.awareness.getStates().get(target.doc.clientID);

  assert.strictEqual((await share("viewer")).status, 200);
  const a = await createClient(noteId, "A", cookieA);
  const b = await createClient(noteId, "B", cookieB);

  // 1. Identity is stamped by the server; unknown fields are removed
  a.provider.awareness.setLocalState({
    user: { name: "FAKE ADMIN", color: "#000000" },
    cursor: { anchor: { x: 1 }, head: { x: 1 } },
    junk: "should disappear",
  });
  assert.ok(await waitFor(() => seen(b, a)?.cursor), "B never saw A's presence");
  const sa = seen(b, a);
  assert.notStrictEqual(sa.user.name, "FAKE ADMIN");
  assert.notStrictEqual(sa.user.color, "#000000");
  assert.match(sa.user.id, /^[0-9a-f]{24}$/);
  assert.strictEqual(sa.user.role, "owner");
  assert.ok(!("junk" in sa), "unknown field was relayed");
  console.log("PASS 1: identity comes from the server, unknown fields are stripped ->", sa.user.name);

  // 2. One connection cannot speak for another connection's client id
  const fakeDoc = new Y.Doc();
  fakeDoc.clientID = a.doc.clientID;                 // pretend to be A's tab
  const fake = new awarenessProtocol.Awareness(fakeDoc);
  for (let i = 0; i < 100; i++) {                    // push the clock far ahead so it would win
    fake.setLocalState({ user: { name: "EVIL" }, cursor: { anchor: { x: 9 }, head: { x: 9 } } });
  }
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 1); // MSG_AWARENESS
  encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(fake, [a.doc.clientID]));
  b.provider.ws.send(encoding.toUint8Array(enc));    // B sends it over its own socket
  await sleep(1000);
  const after = seen(b, a);
  assert.notStrictEqual(after.user.name, "EVIL");
  assert.notStrictEqual(after.cursor.anchor.x, 9, "B overwrote A's cursor");
  fake.destroy();
  fakeDoc.destroy();
  console.log("PASS 2: a connection can't send presence for someone else's client id");

  // 3. Viewers have presence, labelled with their role
  b.provider.awareness.setLocalStateField("cursor", { anchor: { x: 2 }, head: { x: 2 } });
  assert.ok(await waitFor(() => seen(a, b)?.cursor?.anchor?.x === 2), "A never saw the viewer's cursor");
  assert.strictEqual(seen(a, b).user.role, "viewer");
  console.log("PASS 3: viewer presence works and is labelled 'viewer'");

  // 4. The role label follows role changes (stamped on the next presence message)
  assert.strictEqual((await share("editor")).status, 200);
  b.provider.awareness.setLocalStateField("cursor", { anchor: { x: 3 }, head: { x: 3 } });
  assert.ok(
    await waitFor(() => seen(a, b)?.user?.role === "editor" && seen(a, b)?.cursor?.anchor?.x === 3),
    "role label did not update"
  );
  console.log("PASS 4: role label updated to 'editor'");

  // 5. Oversized presence is dropped
  b.provider.awareness.setLocalStateField("cursor", {
    anchor: { x: "y".repeat(5000) },
    head: { x: 1 },
  });
  await sleep(1000);
  assert.strictEqual(seen(a, b).cursor.anchor.x, 3, "oversized state was relayed");
  console.log("PASS 5: oversized presence state was dropped");

  // 6. REST presence groups several tabs of one user
  const a2 = await createClient(noteId, "A2", cookieA);
  let list = [];
  assert.ok(
    await waitFor(async () => {
      list = await online();
      return list.length === 2 && list.find((u) => u.role === "owner")?.connections === 2;
    }, 4000),
    `unexpected /presence answer: ${JSON.stringify(list)}`
  );
  assert.ok(list.every((u) => u.name && u.color && !("email" in u)));
  console.log("PASS 6: /presence lists one entry per user, with a tab count");

  // 7. Leaving removes presence for everyone
  const bClientId = b.doc.clientID;
  b.destroy();
  assert.ok(
    await waitFor(() => !a.provider.awareness.getStates().has(bClientId)),
    "B's presence stayed after leaving"
  );
  assert.ok(
    await waitFor(async () => (await online()).length === 1, 4000),
    "/presence still lists the user who left"
  );
  console.log("PASS 7: leaving removes the user's presence");

  // 8. Connection cap per user per note (A already has 2 tabs).
  // The cap is per server, so this check only makes sense when talking to ONE server directly.
  const extra = [];
  for (let i = 0; i < 3; i++) extra.push(await createClient(noteId, `X${i}`, cookieA));
  assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieA }), 429);
  console.log("PASS 8: sixth tab is refused with 429");

  [a, a2, ...extra].forEach((c) => c.destroy());
  await apiAs(cookieA, "DELETE", `/notes/${noteId}`);
  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});