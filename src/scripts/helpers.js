require("dotenv").config();
const assert = require("assert");
const WebSocket = require("ws");
const Y = require("yjs");
const { WebsocketProvider } = require("y-websocket");

const PORT = process.env.PORT || 5000;
const HTTP = `http://localhost:${PORT}`;
const WS = `ws://localhost:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (condition, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await condition()) return true;
    await sleep(50);
  }
  return false;
};

let cookie = "";

const login = async () => {
  const res = await fetch(`${HTTP}/auth/login`, {   // adjust the path if yours differs
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD }),
  });
  assert.ok(res.ok, `login failed (${res.status}): check TEST_EMAIL, TEST_PASSWORD and the route`);
  cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  assert.ok(cookie, "login did not set a cookie");
};

const api = async (method, path, body) => {
  const res = await fetch(`${HTTP}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const createNote = async (title, content = "") => {
  const { status, data } = await api("POST", "/notes", { title, content });
  assert.strictEqual(status, 201, `create note failed (${status})`);
  return data.note._id;
};

const getNote = async (id) => (await api("GET", `/notes/${id}`)).data;
const deleteNote = (id) => api("DELETE", `/notes/${id}`);

const createClient = async (roomId, name = "client") => {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(WS, roomId, doc, {
    WebSocketPolyfill: WebSocket,
    disableBc: true,
  });
  assert.ok(await waitFor(() => provider.synced, 5000), `${name} failed to sync`);
  return {
    name,
    doc,
    provider,
    text: doc.getText("content"),
    destroy: () => {
      provider.destroy();
      doc.destroy();
    },
  };
};

// Returns the HTTP status of a WebSocket handshake (101 means it was accepted)
const rawUpgradeStatus = (roomId) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`${WS}/${roomId}`);
    ws.on("unexpected-response", (req, res) => resolve(res.statusCode));
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("error", () => {});
  });

module.exports = {
  sleep, waitFor, login, api, createNote, getNote, deleteNote, createClient, rawUpgradeStatus,
};