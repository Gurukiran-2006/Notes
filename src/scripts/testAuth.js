const assert = require("assert");
const { sleep, waitFor, loginAs, apiAs, createClient, rawUpgradeStatus } = require("./helpers");

const need = (name) => {
  assert.ok(process.env[name], `${name} is missing in .env`);
  return process.env[name];
};

(async () => {
  const cookieA = await loginAs(need("TEST_EMAIL"), need("TEST_PASSWORD"));
  const cookieB = await loginAs(need("TEST_EMAIL_B"), need("TEST_PASSWORD_B"));

  const created = await apiAs(cookieA, "POST", "/notes", { title: "auth test" });
 assert.strictEqual(
  created.status,
  201,
  `could not create the test note: ${created.status} ${JSON.stringify(created.data)}`
);
  const noteId = created.data.note._id;

  const share = (role) =>
    apiAs(cookieA, "POST", `/notes/${noteId}/share`, { email: process.env.TEST_EMAIL_B, role });
  const savedContent = async () =>
    (await apiAs(cookieA, "GET", `/notes/${noteId}`)).data.note?.content;

  // 1. Not logged in
  assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: "" }), 401);
  assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: "token=not-a-real-token" }), 401);
  console.log("PASS 1: no cookie or a garbage token -> 401");

  // 2. Logged in, but no access to this note
  assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieB }), 404);
  console.log("PASS 2: logged-in stranger -> 404");

  // 3. Origin check (only testable when CLIENT_ORIGINS is set)
  const allowed = (process.env.CLIENT_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length) {
    assert.strictEqual(
      await rawUpgradeStatus(noteId, { cookie: cookieA, origin: "http://evil.example" }), 403
    );
    assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieA, origin: allowed[0] }), 101);
    console.log("PASS 3: foreign Origin -> 403, allowed Origin -> accepted");
  } else {
    console.log("SKIP 3: set CLIENT_ORIGINS in .env to test the Origin check");
  }

  // 4. The owner can connect and edit
  const a = await createClient(noteId, "A", cookieA);
  a.text.insert(0, "hello");
  assert.ok(await waitFor(async () => (await savedContent()) === "hello", 6000), "owner edit not saved");
  console.log("PASS 4: owner connected and edited");

  // 5. A viewer can read, but writes are dropped
  const shared = await share("viewer");
  assert.strictEqual(shared.status, 200);
  const userBId = shared.data.collaborators[0].user;

  const b = await createClient(noteId, "B", cookieB);
  assert.strictEqual(b.text.toString(), "hello", "viewer could not read the note");
  b.text.insert(b.text.length, " HACK");
  await sleep(1500);
  assert.strictEqual(a.text.toString(), "hello", "a viewer's write reached the owner!");
  assert.strictEqual(await savedContent(), "hello", "a viewer's write was saved!");
  b.destroy(); // its local copy has diverged, so a real client would reload
  console.log("PASS 5: viewer can read, viewer writes are dropped");

  // 6. Promote viewer -> editor while connected (no reconnect needed)
  const b2 = await createClient(noteId, "B2", cookieB);
  assert.strictEqual((await share("editor")).status, 200);
  await sleep(300);
  b2.text.insert(b2.text.length, " world");
  assert.ok(await waitFor(() => a.text.toString() === "hello world"), "promotion did not take effect live");
  console.log("PASS 6: viewer -> editor took effect on the open connection");

  // 7. Demote editor -> viewer while connected
  assert.strictEqual((await share("viewer")).status, 200);
  await sleep(300);
  b2.text.insert(b2.text.length, " nope");
  await sleep(1500);
  assert.strictEqual(a.text.toString(), "hello world", "demoted user could still write");
  console.log("PASS 7: editor -> viewer took effect on the open connection");

  // 8. Removing access disconnects the user and blocks reconnecting
  const removed = await apiAs(cookieA, "DELETE", `/notes/${noteId}/share/${userBId}`);
  assert.strictEqual(removed.status, 200);
  assert.ok(await waitFor(() => !b2.provider.wsconnected), "removed user stayed connected");
  assert.strictEqual(await rawUpgradeStatus(noteId, { cookie: cookieB }), 404);
  b2.destroy();
  console.log("PASS 8: removed user was disconnected and can't reconnect");

  a.destroy();
  await apiAs(cookieA, "DELETE", `/notes/${noteId}`);
  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});