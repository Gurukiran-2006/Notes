const assert = require("assert");
const { execSync } = require("child_process");
const Y = require("yjs");
const awarenessProtocol = require("y-protocols/awareness");
const encoding = require("lib0/encoding");
const { sleep, waitFor, loginAs, apiAs, createClient } = require("./helpers");

const P1 = Number(process.env.PORT || 5000);
const P2 = Number(process.env.PORT2 || 5001);

const need = (name) => {
  assert.ok(process.env[name], `${name} is missing in .env`);
  return process.env[name];
};

// Same address style as helpers.js (127.0.0.1), so "localhost" resolving to IPv6 can't cause false failures
const up = async (port) => {
  try {
    await fetch(`http://127.0.0.1:${port}/`);
    return true;
  } catch (err) {
    return false;
  }
};

(async () => {
  assert.ok(await up(P1), `no server on port ${P1}`);
  assert.ok(await up(P2), `no second server on port ${P2}. Start it first`);

  const cookieA = await loginAs(need("TEST_EMAIL"), need("TEST_PASSWORD"));
  const cookieB = await loginAs(need("TEST_EMAIL_B"), need("TEST_PASSWORD_B"));

  const api1 = (cookie, method, path, body) => apiAs(cookie, method, path, body, P1);
  const api2 = (cookie, method, path, body) => apiAs(cookie, method, path, body, P2);

  const newNote = async (content) => {
    const created = await api1(cookieA, "POST", "/notes", { title: "cluster test", content });
    assert.strictEqual(created.status, 201, "could not create the test note");
    return created.data.note._id;
  };
  const share = (noteId, role) =>
    api1(cookieA, "POST", `/notes/${noteId}/share`, { email: process.env.TEST_EMAIL_B, role });
  const savedContent = async (noteId) =>
    (await api1(cookieA, "GET", `/notes/${noteId}`)).data.note?.content;
  const removeNote = (noteId) => api1(cookieA, "DELETE", `/notes/${noteId}`);
  const stateOf = (observer, target) =>
    observer.provider.awareness.getStates().get(target.doc.clientID);

  // 1. + 2. Edits cross between servers, and concurrent edits converge
  {
    const noteId = await newNote();
    const a = await createClient(noteId, "A@S1", cookieA, P1);
    const b = await createClient(noteId, "B@S2", cookieA, P2);

    a.text.insert(0, "hello");
    assert.ok(await waitFor(() => b.text.toString() === "hello"), "S1 -> S2 failed");
    b.text.insert(b.text.length, " world");
    assert.ok(await waitFor(() => a.text.toString() === "hello world"), "S2 -> S1 failed");
    console.log("PASS 1: edits flow in both directions between two servers");

    a.text.insert(0, "A:");
    b.text.insert(b.text.length, "!");
    assert.ok(
      await waitFor(() => a.text.toString() === "A:hello world!" && b.text.toString() === "A:hello world!"),
      `diverged: A="${a.text}" B="${b.text}"`
    );
    console.log("PASS 2: concurrent edits on different servers converged");

    a.destroy();
    b.destroy();
    await removeNote(noteId);
  }

  // 3. A server opening a note gets edits the other server hasn't saved yet
  {
    const noteId = await newNote();
    const a = await createClient(noteId, "A@S1", cookieA, P1);
    a.text.insert(0, "only in S1 memory");
    const c = await createClient(noteId, "C@S2", cookieA, P2); // MongoDB is still empty at this point
    assert.ok(
      await waitFor(() => c.text.toString() === "only in S1 memory", 4000),
      `late server did not catch up: "${c.text}"`
    );
    console.log("PASS 3: a server joining late caught up from the other server, not from MongoDB");
    a.destroy();
    c.destroy();
    await removeNote(noteId);
  }

  // 4. Presence is shared, and /presence sees users on both servers
  // 5. A user on one server can't forge presence for a tab on the other
  // 6. Sharing changes reach sockets on the other server
  // 7. Deleting a note on one server disconnects clients on the other
  {
    const noteId = await newNote();
    const shared = await share(noteId, "viewer");
    assert.strictEqual(shared.status, 200);
    const userBId = shared.data.collaborators[0].user;

    const a = await createClient(noteId, "A@S1", cookieA, P1);
    const b = await createClient(noteId, "B@S2", cookieB, P2);

    // A real editor sets presence as soon as it starts, so both clients do the same here.
    // (A brand-new presence state with clock 0 is ignored by everyone who hasn't seen it yet.)
    a.provider.awareness.setLocalStateField("cursor", { anchor: { x: 1 }, head: { x: 1 } });
    b.provider.awareness.setLocalStateField("cursor", { anchor: { x: 5 }, head: { x: 5 } });

    assert.ok(await waitFor(() => stateOf(b, a)?.cursor), "B never saw A's presence");
    assert.strictEqual(stateOf(b, a).user.role, "owner");
    assert.ok(await waitFor(() => stateOf(a, b)?.cursor), "A never saw B's presence");
    assert.strictEqual(stateOf(a, b).user.role, "viewer");

    const lists = async () => [
      (await api1(cookieA, "GET", `/notes/${noteId}/presence`)).data.online,
      (await api2(cookieA, "GET", `/notes/${noteId}/presence`)).data.online,
    ];
    assert.ok(
      await waitFor(async () => (await lists()).every((l) => l?.length === 2)),
      "/presence is incomplete"
    );
    console.log("PASS 4: presence crosses servers, and /presence lists users from both");

    // 5. B (on S2) forges presence for A's tab (on S1), with a clock far in the future
    const fakeDoc = new Y.Doc();
    fakeDoc.clientID = a.doc.clientID;
    const fake = new awarenessProtocol.Awareness(fakeDoc);
    for (let i = 0; i < 100; i++) {
      fake.setLocalState({ user: { name: "EVIL" }, cursor: { anchor: { x: 9 }, head: { x: 9 } } });
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 1); // 1 = awareness message
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(fake, [a.doc.clientID]));
    b.provider.ws.send(encoding.toUint8Array(enc));
    await sleep(1200);
    assert.notStrictEqual(stateOf(b, a).user.name, "EVIL");
    assert.strictEqual(stateOf(b, a).cursor.anchor.x, 1, "A's presence was overwritten from the other server");
    assert.notStrictEqual(stateOf(a, a)?.cursor?.anchor?.x, 9, "A's own presence was overwritten");
    fake.destroy();
    fakeDoc.destroy();
    console.log("PASS 5: forging presence for a tab on another server was blocked");

    // 6. Promote B to editor through S1: B's socket is on S2
    assert.strictEqual((await share(noteId, "editor")).status, 200);
    await sleep(500);
    b.text.insert(0, "B-edit ");
    assert.ok(
      await waitFor(() => a.text.toString() === "B-edit "),
      "promotion through S1 didn't reach B's socket on S2"
    );

    // Demote again, then remove B entirely, both through S1
    assert.strictEqual((await share(noteId, "viewer")).status, 200);
    await sleep(500);
    b.text.insert(b.text.length, "nope");
    await sleep(1200);
    assert.strictEqual(a.text.toString(), "B-edit ", "a demoted viewer's write got through on S2");

    const removed = await api1(cookieA, "DELETE", `/notes/${noteId}/share/${userBId}`);
    assert.strictEqual(removed.status, 200);
    assert.ok(await waitFor(() => !b.provider.wsconnected), "removed user stayed connected on S2");
    console.log("PASS 6: promote, demote and remove made on S1 applied to a socket on S2");

    // 7. Delete through S1 while a client is connected to S2
    const c = await createClient(noteId, "C@S2", cookieA, P2);
    await removeNote(noteId);
    assert.ok(await waitFor(() => !c.provider.wsconnected), "client on S2 stayed connected after delete");
    console.log("PASS 7: deleting a note on S1 disconnected a client on S2");

    [a, b, c].forEach((x) => x.destroy());
  }

  // 8. Edits from both servers are saved, and survive everyone leaving
  {
    const noteId = await newNote();
    assert.strictEqual((await share(noteId, "editor")).status, 200);
    const a = await createClient(noteId, "A@S1", cookieA, P1);
    const b = await createClient(noteId, "B@S2", cookieB, P2);

    a.text.insert(0, "from S1;");
    b.text.insert(b.text.length, "from S2;");
    assert.ok(
      await waitFor(() => a.text.toString() === b.text.toString() && a.text.length === 16),
      `diverged: A="${a.text}" B="${b.text}"`
    );
    const merged = a.text.toString();

    assert.ok(
      await waitFor(async () => (await savedContent(noteId)) === merged, 10000),
      "merged text not saved"
    );
    a.destroy();
    b.destroy();
    await sleep(1200);

    const c = await createClient(noteId, "C@S2", cookieA, P2);
    assert.strictEqual(c.text.toString(), merged);
    console.log("PASS 8: edits from both servers were saved and reloaded ->", merged);
    c.destroy();
    await removeNote(noteId);
  }

  // 9. Two servers seeding the same legacy note at the same time don't duplicate its text
  {
    const noteId = await newNote("seed");
    const [a, b] = await Promise.all([
      createClient(noteId, "A@S1", cookieA, P1),
      createClient(noteId, "B@S2", cookieA, P2),
    ]);
    await sleep(1500);
    assert.strictEqual(a.text.toString(), "seed", `A has "${a.text}"`);
    assert.strictEqual(b.text.toString(), "seed", `B has "${b.text}"`);

    a.destroy();
    b.destroy();
    await sleep(1500);
    const c = await createClient(noteId, "C@S1", cookieA, P1);
    assert.strictEqual(c.text.toString(), "seed", `after reload: "${c.text}"`);
    console.log("PASS 9: simultaneous seeding on two servers produced the text exactly once");
    c.destroy();
    await removeNote(noteId);
  }

  // 10. Optional: Redis goes down, both servers keep editing, and they converge after it returns
  if (process.env.TEST_REDIS_CONTAINER) {
    const container = process.env.TEST_REDIS_CONTAINER;
    const noteId = await newNote("base ");
    const a = await createClient(noteId, "A@S1", cookieA, P1);
    const b = await createClient(noteId, "B@S2", cookieA, P2);
    assert.ok(await waitFor(() => a.text.toString() === "base " && b.text.toString() === "base "));

    execSync(`docker stop ${container}`);
    await sleep(1500);
    a.text.insert(a.text.length, "[S1 during outage]");
    b.text.insert(b.text.length, "[S2 during outage]");
    await sleep(2000);
    assert.notStrictEqual(a.text.toString(), b.text.toString(), "servers should have diverged during the outage");

    execSync(`docker start ${container}`);
    assert.ok(
      await waitFor(
        () =>
          a.text.toString() === b.text.toString() &&
          a.text.toString().includes("[S1 during outage]") &&
          a.text.toString().includes("[S2 during outage]"),
        90000
      ),
      `did not converge after Redis returned: A="${a.text}" B="${b.text}"`
    );
    console.log("PASS 10: servers diverged during a Redis outage and converged after it came back");
    a.destroy();
    b.destroy();
    await removeNote(noteId);
  } else {
    console.log("SKIP 10: set TEST_REDIS_CONTAINER in .env to test a Redis outage");
  }

  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});