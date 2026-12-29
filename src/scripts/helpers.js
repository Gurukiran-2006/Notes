require("dotenv").config();
const assert = require("assert");
const WebSocket = require("ws");
const Y = require("yjs");
const { WebsocketProvider } = require("y-websocket");
const decoding = require("lib0/decoding");

const PORT = process.env.PORT || 5000;
const HOST = "127.0.0.1";
const httpUrl = (port = PORT) => `http://${HOST}:${port}`;
const wsUrl = (port = PORT) => `ws://${HOST}:${port}`;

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
const loginAs = async (email, password, port = PORT) => {
  let res;
  try {
    res = await fetch(`${httpUrl(port)}/auth/login`, {   // adjust the path if yours differs
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  } catch (err) {
    throw new Error(`login request to ${httpUrl(port)} failed: ${explain(err)}`);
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

// port is optional: it picks which server instance receives the request
const apiAs = async (cookie, method, path, body, port = PORT) => {
  let res;
  try {
    res = await fetch(`${httpUrl(port)}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`${method} ${path} (port ${port}) failed: ${explain(err)}`);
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

// port is optional: it picks which server instance the client connects to
const createClient = async (roomId, name = "client", cookie = defaultCookie, port = PORT) => {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(wsUrl(port), roomId, doc, {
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
// opts.cookie: "" for none (default is the main user's cookie), opts.origin: a fake Origin header,
// opts.port: which server instance to try
const rawUpgradeStatus = (roomId, opts = {}) =>
  new Promise((resolve) => {
    const cookie = "cookie" in opts ? opts.cookie : defaultCookie;
    const ws = new WebSocket(`${wsUrl(opts.port || PORT)}/${roomId}`, {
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

// ---------- offline simulation (Phase 5) ----------

const toBytes = (data) =>
  data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

// Simulates losing the network: the client stops syncing but keeps its local document
const goOffline = async (client) => {
  client.provider.disconnect();
  assert.ok(
    await waitFor(() => client.provider.ws === null && !client.provider.wsconnected, 3000),
    `${client.name} did not go offline`
  );
};

// Starts reconnecting, and records every "permission denied" reason the server sends
const reconnect = (client) => {
  const reasons = [];
  client.provider.connect();
  const ws = client.provider.ws;
  if (ws) {
    ws.on("message", (data) => {
      try {
        const dec = decoding.createDecoder(toBytes(data));
        if (decoding.readVarUint(dec) !== 2) return; // 2 = auth message
        if (decoding.readVarUint(dec) !== 0) return; // 0 = permission denied
        reasons.push(decoding.readVarString(dec));
      } catch (err) {
        // not an auth message
      }
    });
  }
  return reasons;
};

const goOnline = async (client) => {
  const reasons = reconnect(client);
  assert.ok(await waitFor(() => client.provider.synced, 8000), `${client.name} failed to resync`);
  return reasons;
};

// A bare WebSocket (no Yjs), resolved once it's open
const openRaw = (roomId, cookie, port = PORT) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl(port)}/${roomId}`, { headers: { Cookie: cookie } });
    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (req, res) => reject(new Error("handshake status " + res.statusCode)));
    ws.on("error", reject);
  });

module.exports = {
  sleep, waitFor, login, loginAs, api, apiAs,
  createNote, getNote, deleteNote, createClient, rawUpgradeStatus,
  goOffline, goOnline, reconnect, openRaw,
};