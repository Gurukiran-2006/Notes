const assert = require("assert");
const {
  sleep, waitFor, loginAs, apiAs, createClient, rawUpgradeStatus,
  goOffline, goOnline, reconnect, openRaw,
} = require("./helpers");

const need = (name) => {
  assert.ok(process.env[name], `${name} is missing in .env`);
  return process.env[name];
};

let cookieA, cookieB;

const share = (noteId, role) =>
  apiAs(cookieA, "POST", `/notes/${noteId}/share`, { email: process.env.TEST_EMAIL_B, role });
const serverContent = async (noteId) =>
  (await apiAs(cookieA, "GET", `/notes/${noteId}`)).data.note?.content;
const count = (text, part) => text.split(part).length - 1;
const same = (a, b) => a.text.toString() === b.text.toString();

// A fresh note shared with B as editor, both connected, optionally with starting text
const setup = async (initial = "") => {
  const created = await apiAs(cookieA, "POST", "/notes", { title: "offline test" });
  assert.strictEqual(created.status, 201);
  const noteId = created.data.note._id;

  const shared = await share(noteId, "editor");
  assert.strictEqual(shared.status, 200);
  const userBId = shared.data.collaborators[0].user;

  const a = await createClient(noteId, "A", cookieA);
  const b = await createClient(noteId, "B", cookieB);
  if (initial) {
    a.text.insert(0, initial);
    assert.ok(await waitFor(() => b.text.toString() === initial), "setup: B never saw the text");
  }
  return { noteId, a, b, userBId };
};

const cleanup = async ({ noteId, a, b }) => {
  a.destroy();
  b.destroy();
  await apiAs(cookieA, "DELETE", `/notes/${noteId}`);
};

(async () => {
  cookieA = await loginAs(need("TEST_EMAIL"), need("TEST_PASSWORD"));
  cookieB = await loginAs(need("TEST_EMAIL_B"), need("TEST_PASSWORD_B"));

  // 1. Both clients offline at once: the server unloads the room, then rebuilds it from MongoDB
  {
    const ctx = await setup("The quick fox");
    const { noteId, a, b } = ctx;
    await goOffline(a);
    await goOffline(b);
    await sleep(1000); // nobody is connected, so the room is saved and unloaded

    a.text.insert(0, "Wow! ");
    b.text.insert(b.text.length, " jumps.");
    await goOnline(a);
    await goOnline(b);

    const expected = "Wow! The quick fox jumps.";
    assert.ok(
      await waitFor(() => a.text.toString() === expected && b.text.toString() === expected),
      `did not merge: A="${a.text}" B="${b.text}"`
    );
    assert.ok(await waitFor(async () => (await serverContent(noteId)) === expected, 6000));
    console.log("PASS 1: two offline sessions merged, even though the room was unloaded in between");
    await cleanup(ctx);
  }

  // 2. One client offline while the other keeps editing live
  {
    const ctx = await setup("The quick fox");
    const { a, b } = ctx;
    await goOffline(a);
    a.text.insert(0, "[A offline] ");
    b.text.insert(b.text.length, " [B online]");
    await sleep(500);
    await goOnline(a);

    const expected = "[A offline] The quick fox [B online]";
    assert.ok(
      await waitFor(() => a.text.toString() === expected && b.text.toString() === expected),
      `did not merge: A="${a.text}" B="${b.text}"`
    );
    console.log("PASS 2: offline client merged with a client that kept editing");
    await cleanup(ctx);
  }

  // 3. Both insert at the same spot while offline: both survive, and both copies agree
  {
    const ctx = await setup("The quick fox");
    const { a, b } = ctx;
    await goOffline(a);
    await goOffline(b);
    a.text.insert(4, "big ");
    b.text.insert(4, "red ");
    await goOnline(a);
    await goOnline(b);

    assert.ok(
      await waitFor(() => same(a, b) && a.text.length === "The quick fox".length + 8),
      `diverged: A="${a.text}" B="${b.text}"`
    );
    assert.ok(a.text.toString().includes("big ") && a.text.toString().includes("red "));
    console.log("PASS 3: same-spot offline inserts both kept ->", a.text.toString());
    await cleanup(ctx);
  }

  // 4. One deletes a word offline while the other types inside it
  {
    const ctx = await setup("The quick fox");
    const { a, b } = ctx;
    await goOffline(a);
    await goOffline(b);
    a.text.delete(4, 6);       // removes "quick "
    b.text.insert(4, "very "); // inserts right before "quick"
    await goOnline(a);
    await goOnline(b);

    assert.ok(await waitFor(() => same(a, b)), `diverged: A="${a.text}" B="${b.text}"`);
    const merged = a.text.toString();
    assert.ok(merged.includes("very ") && !merged.includes("quick"), `unexpected result "${merged}"`);
    console.log("PASS 4: delete vs insert conflict resolved ->", merged);
    await cleanup(ctx);
  }

  // 5. A long offline session: 500 edits on each side
  {
    const ctx = await setup("The quick fox");
    const { noteId, a, b } = ctx;
    const N = 500;
    await goOffline(a);
    await goOffline(b);
    for (let i = 0; i < N; i++) a.text.insert(a.text.length, "a");
    for (let i = 0; i < N; i++) b.text.insert(0, "b");

    const start = Date.now();
    await goOnline(a);
    await goOnline(b);
    assert.ok(
      await waitFor(() => same(a, b) && a.text.length === "The quick fox".length + 2 * N, 8000),
      `diverged or lost edits: A=${a.text.length} B=${b.text.length}`
    );
    const merged = a.text.toString();
    assert.strictEqual(count(merged, "a"), N);
    assert.strictEqual(count(merged, "b"), N);
    assert.ok(await waitFor(async () => (await serverContent(noteId)) === merged, 6000));
    console.log(`PASS 5: ${2 * N} offline edits merged and saved in ${Date.now() - start} ms`);
    await cleanup(ctx);
  }

  // 6. Reconnecting repeatedly never duplicates an edit
  {
    const ctx = await setup("base");
    const { a, b } = ctx;
    await goOffline(a);
    a.text.insert(a.text.length, "[once]");
    for (let i = 0; i < 3; i++) {
      reconnect(a);
      await sleep(300);
      await goOffline(a);
    }
    await goOnline(a);
    assert.ok(await waitFor(() => b.text.toString().includes("[once]")), "B never saw the edit");
    await sleep(500);
    assert.strictEqual(count(a.text.toString(), "[once]"), 1);
    assert.strictEqual(count(b.text.toString(), "[once]"), 1);
    console.log("PASS 6: repeated reconnects applied the edit exactly once");
    await cleanup(ctx);
  }

  // 7. Demoted to viewer while offline: the edits are refused, the client is told, others are unaffected
  {
    const ctx = await setup("hello");
    const { noteId, a, b } = ctx;
    await goOffline(b);
    b.text.insert(b.text.length, " [offline edit]");
    assert.strictEqual((await share(noteId, "viewer")).status, 200);

    const reasons = await goOnline(b);
    assert.ok(await waitFor(() => reasons.length > 0), "the client was never told its edits were rejected");
    assert.strictEqual(reasons[0], "read-only");
    await sleep(1000);
    assert.strictEqual(a.text.toString(), "hello", "a viewer's offline edit reached the owner");

    // The owner's "hello" is saved by the debounce (within about 10 s), so wait for it first...
    assert.ok(
      await waitFor(async () => (await serverContent(noteId)) === "hello", 12000),
      "the owner's text was never saved"
    );
    // ...then make sure the viewer's text never shows up in the database afterwards
    await sleep(2500);
    assert.strictEqual(await serverContent(noteId), "hello", "a viewer's offline edit was saved");

    a.text.insert(a.text.length, "!");   // the viewer still receives live changes
    assert.ok(await waitFor(() => b.text.toString().includes("!")), "the viewer stopped receiving updates");
    console.log("PASS 7: offline edits from a demoted user were refused, and the client was told why");
    await cleanup(ctx);
  }

  // 8. Removed while offline: reconnecting is refused
  {
    const ctx = await setup("hello");
    const { noteId, a, b, userBId } = ctx;
    await goOffline(b);
    const removed = await apiAs(cookieA, "DELETE", `/notes/${noteId}/share/${userBId}`);
    assert.strictEqual(removed.status, 200);

    reconnect(b);
    await sleep(1500);
    assert.ok(!b.provider.wsconnected && !b.provider.synced, "removed user managed to reconnect");
    assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieB }), 404);
    console.log("PASS 8: a user removed while offline can't reconnect");
    await cleanup(ctx);
  }

  // 9. Dead sockets don't block reconnecting (this one takes up to ~20 seconds)
  {
    const created = await apiAs(cookieA, "POST", "/notes", { title: "zombie test" });
    const noteId = created.data.note._id;

    const frozen = [];
    for (let i = 0; i < 5; i++) frozen.push(await openRaw(noteId, cookieA));
    frozen.forEach((w) => w._socket.pause()); // stops reading, so pings are never answered: a dead network

    assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieA }), 429);

    const start = Date.now();
    let status = 429;
    while (status === 429 && Date.now() - start < 40000) {
      await sleep(1000);
      status = await rawUpgradeStatus(noteId, { cookie: cookieA });
    }
    assert.strictEqual(status, 101, "dead connections were never cleaned up");
    console.log(`PASS 9: dead sockets were reaped, and the user could reconnect after ${Math.round((Date.now() - start) / 1000)} s`);

    frozen.forEach((w) => w.terminate());
    await apiAs(cookieA, "DELETE", `/notes/${noteId}`);
  }

  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});