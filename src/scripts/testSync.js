const assert = require("assert");
const {
  login,
  createNote,
  deleteNote,
  createClient,
  rawUpgradeStatus,
  waitFor,
  sleep,
} = require("./helpers");

(async () => {
  // A real, logged-in user and a real note (rooms now require both)
  await login();
  const roomId = await createNote("sync test");
  console.log("room:", roomId);

  const a = await createClient(roomId, "A");
  const b = await createClient(roomId, "B");
  console.log("PASS 1: two clients connected and synced");

  a.text.insert(0, "hello");
  assert.ok(await waitFor(() => b.text.toString() === "hello"), "A -> B failed");
  console.log("PASS 2: A's edit reached B");

  b.text.insert(b.text.length, " world");
  assert.ok(await waitFor(() => a.text.toString() === "hello world"), "B -> A failed");
  console.log("PASS 3: B's edit reached A");

  // Edits made at the same moment, in different places
  a.text.insert(0, "A:");
  b.text.insert(b.text.length, "!");
  assert.ok(
    await waitFor(
      () => a.text.toString() === "A:hello world!" && b.text.toString() === "A:hello world!"
    ),
    `concurrent edits diverged: A="${a.text}" B="${b.text}"`
  );
  console.log("PASS 4: concurrent edits merged identically ->", a.text.toString());

  // A client joining later gets the existing content
  const c = await createClient(roomId, "C");
  assert.ok(
    await waitFor(() => c.text.toString() === "A:hello world!"),
    "late joiner did not catch up"
  );
  console.log("PASS 5: late joiner caught up");

  // Same position at the same moment: the order may vary, but all copies must match
  a.text.insert(0, "X");
  b.text.insert(0, "Y");
  c.text.insert(0, "Z");
  assert.ok(
    await waitFor(
      () =>
        a.text.toString() === b.text.toString() &&
        b.text.toString() === c.text.toString() &&
        a.text.length === "A:hello world!".length + 3
    ),
    "same-position edits diverged"
  );
  console.log("PASS 6: same-position edits converged ->", a.text.toString());

  // An invalid room id is rejected (400), as a logged-in user
  const result = await rawUpgradeStatus("abc");
  assert.strictEqual(result, 400, `invalid room should return 400, got ${result}`);
  console.log("PASS 7: invalid room id rejected with 400");

  // Cleanup: disconnect everyone, let the final save finish, then delete the test note
  [a, b, c].forEach((x) => x.destroy());
  await sleep(500);
  await deleteNote(roomId);

  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});