const assert = require("assert");
const crypto = require("crypto");
const WebSocket = require("ws");
const Y = require("yjs");
const { WebsocketProvider } = require("y-websocket");

const PORT = process.env.PORT || 5000;
const URL = `ws://localhost:${PORT}`;
const roomId = crypto.randomBytes(12).toString("hex"); // a valid 24-char ObjectId-shaped id

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (condition, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (condition()) return true;
    await sleep(50);
  }
  return false;
};

const createClient = async (name) => {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(URL, roomId, doc, {
    WebSocketPolyfill: WebSocket, // Node has no built-in WebSocket client
    disableBc: true,              // stop clients in this process from syncing with each other directly
  });
  const synced = await waitFor(() => provider.synced);
  assert.ok(synced, `${name} failed to sync with the server`);
  return { name, doc, provider, text: doc.getText("content") };
};

const checkBadRoomIsRejected = () =>
  new Promise((resolve) => {
    const ws = new WebSocket(`${URL}/abc`);
    ws.on("unexpected-response", (req, res) => resolve(res.statusCode));
    ws.on("error", () => resolve("error"));
    ws.on("open", () => resolve("opened"));
  });

(async () => {
  console.log("room:", roomId);

  const a = await createClient("A");
  const b = await createClient("B");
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
  const c = await createClient("C");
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

  const result = await checkBadRoomIsRejected();
  assert.strictEqual(result, 400, `invalid room should return 400, got ${result}`);
  console.log("PASS 7: invalid room id rejected with 400");

  [a, b, c].forEach((x) => x.provider.destroy());
  console.log("\nAll checks passed.");
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});