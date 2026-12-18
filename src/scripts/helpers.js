require("dotenv").config();
const assert = require("assert");
const WebSocket = require("ws");
const Y = require("yjs");
const { WebsocketProvider } = require("y-websocket");

const PORT = process.env.PORT || 5000;
const HTTP = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (condition, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await condition()) return true;
    await sleep(50);
  }
  return false;
};

// Turns Node's vague "fetch failed" into the real reason (ECONNREFUSED, ECONNRESET, ...)
const explain = (err) => err.cause?.code || err.cause?.message || err.message;

// ---------- login and REST ----------

let defaultCookie = ""; // the "main" test user (TEST_EMAIL)

// Logs in as any user and returns that user's cookie string
const loginAs = async (email, password) => {
  let res;
  try {
    res = await fetch(`${HTTP}/auth/login`, {   // adjust the path if yours differs
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  } catch (err) {
    throw new Error(`login request to ${HTTP} failed: ${explain(err)}`);
  }
  assert.ok(res.ok, `login failed for ${email} (${res.status}): check the .env values and the route`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  assert.ok(cookie, "login did not set a cookie");
  return cookie;
};

const login = async () => {
  defaultCookie = await loginAs(process.env.TEST_EMAIL, process.env.TEST_PASSWORD);
  return defaultCookie;
};

const apiAs = async (cookie, method, path, body) => {
  let res;
  try {
    res = await fetch(`${HTTP}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`${method} ${path} failed: ${explain(err)}`);
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const api = (method, path, body) => apiAs(defaultCookie, method, path, body);

const createNote = async (title, content = "") => {
  const { status, data } = await api("POST", "/notes", { title, content });
  assert.strictEqual(status, 201, `create note failed (${status}) ${JSON.stringify(data)}`);
  return data.note._id;
};

const getNote = async (id) => (await api("GET", `/notes/${id}`)).data;
const deleteNote = (id) => api("DELETE", `/notes/${id}`);

// ---------- WebSocket clients ----------

// A WebSocket class that sends the login cookie with the handshake (like a logged-in browser does)
const withCookie = (cookie) =>
  class extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { headers: cookie ? { Cookie: cookie } : {} });
    }
  };

const createClient = async (roomId, name = "client", cookie = defaultCookie) => {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(WS, roomId, doc, {
    WebSocketPolyfill: withCookie(cookie),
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

// Returns the HTTP status of a WebSocket handshake (101 means it was accepted).
// opts.cookie: "" for none (default is the main user's cookie), opts.origin: a fake Origin header
const rawUpgradeStatus = (roomId, opts = {}) =>
  new Promise((resolve) => {
    const cookie = "cookie" in opts ? opts.cookie : defaultCookie;
    const ws = new WebSocket(`${WS}/${roomId}`, {
      headers: cookie ? { Cookie: cookie } : {},
      origin: opts.origin,
    });
    ws.on("unexpected-response", (req, res) => resolve(res.statusCode));
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("error", () => {});
  });

module.exports = {
  sleep, waitFor, login, loginAs, api, apiAs,
  createNote, getNote, deleteNote, createClient, rawUpgradeStatus,
};