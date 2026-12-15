const assert = require("assert");
const crypto = require("crypto");
const {
  sleep, waitFor, login, createNote, getNote, deleteNote, createClient, rawUpgradeStatus,
} = require("./helpers");

(async () => {
  await login();
  const noteId = await createNote("persistence test", "seed text");
  console.log("note:", noteId);

  // 1. A note with existing plain text becomes the starting document
  const a = await createClient(noteId, "A");
  assert.strictEqual(a.text.toString(), "seed text");
  console.log("PASS 1: existing content was loaded into the document");

  // 2. Debounced save reaches MongoDB while the client is still connected
  a.text.insert(a.text.length, " + edit");
  assert.ok(
    await waitFor(async () => (await getNote(noteId)).note?.content === "seed text + edit", 6000),
    "debounced save did not update `content`"
  );
  console.log("PASS 2: edit was saved while the client was still connected");

  // 3. The binary state is never exposed through the REST API
  const body = await getNote(noteId);
  assert.ok(!("ydocState" in body.note), "ydocState leaked in the API response");
  console.log("PASS 3: ydocState is not exposed by the API");

  // 4. After everyone leaves, the room is unloaded, and the next client gets the text from MongoDB
  a.destroy();
  await sleep(1000);
  const b = await createClient(noteId, "B");
  assert.strictEqual(b.text.toString(), "seed text + edit");
  console.log("PASS 4: document reloaded from MongoDB after the room was unloaded");

  // 5. An edit made right before disconnecting (before the debounce fires) is flushed
  b.text.insert(b.text.length, "!");
  b.destroy();
  assert.ok(
    await waitFor(async () => (await getNote(noteId)).note?.content === "seed text + edit!", 4000),
    "last edit was lost when the final client left"
  );
  console.log("PASS 5: final edit flushed when the last client left");

  // 6. Deleting a note disconnects live clients, and the room can no longer be opened
  await sleep(500);
  const d = await createClient(noteId, "D");
  await deleteNote(noteId);
  assert.ok(await waitFor(() => !d.provider.wsconnected), "client stayed connected after delete");
  d.destroy();
  assert.strictEqual(await rawUpgradeStatus(noteId), 404);
  console.log("PASS 6: deleted note disconnected clients and now returns 404");

  // 7. Invalid and unknown ids
  assert.strictEqual(await rawUpgradeStatus("abc"), 400);
  assert.strictEqual(await rawUpgradeStatus(crypto.randomBytes(12).toString("hex")), 404);
  console.log("PASS 7: invalid id -> 400, unknown note -> 404");

  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});