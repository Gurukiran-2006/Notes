const encoding = require("lib0/encoding");
const decoding = require("lib0/decoding");

const MAX_ENTRIES = 8;          // entries per awareness message
const MAX_STATE_CHARS = 2048;   // size of one state, as JSON text
const MAX_IDS_PER_CONN = 3;     // client ids one connection may use (normally just 1)

const PALETTE = [
  "#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4",
  "#008080", "#9a6324", "#800000", "#808000", "#000075",
];

// Same user -> same color, on every tab and every note
const colorFor = (userId) => {
  let h = 0;
  for (const ch of String(userId)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
};

const cleanName = (name) =>
  String(name || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 40) || "User";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// A cursor is { anchor, head }, both objects (Yjs "relative positions")
const isValidCursor = (c) => isObject(c) && isObject(c.anchor) && isObject(c.head);

// Can this connection speak for this client id?
const mayUseClientId = (room, ws, clientID) => {
  if (clientID === room.doc.clientID) return false; // the server's own id
  const mine = room.conns.get(ws);
  if (!mine) return false;
  if (mine.has(clientID)) return true;

  for (const [other, ids] of room.conns) {
    if (other !== ws && ids.has(clientID)) return false; // belongs to someone else
  }
  return mine.size < MAX_IDS_PER_CONN; // a new id: allowed, up to a limit
};

const buildAwarenessUpdate = (entries) => {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, entries.length);
  entries.forEach(({ clientID, clock, state }) => {
    encoding.writeVarUint(enc, clientID);
    encoding.writeVarUint(enc, clock);
    encoding.writeVarString(enc, JSON.stringify(state));
  });
  return encoding.toUint8Array(enc);
};

// Takes a raw awareness update from a client; returns a cleaned update, or null if nothing is left
const sanitizeAwareness = (room, ws, update) => {
  const out = [];

  try {
    const decoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(decoder);
    if (count > MAX_ENTRIES) return null;

    for (let i = 0; i < count; i++) {
      const clientID = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const raw = decoding.readVarString(decoder);

      if (raw.length > MAX_STATE_CHARS) continue;
      if (!mayUseClientId(room, ws, clientID)) continue;

      let state;
      try {
        state = JSON.parse(raw);
      } catch (err) {
        continue;
      }

      if (state === null) {
        out.push({ clientID, clock, state: null }); // "I left": allowed for own ids
        continue;
      }
      if (!isObject(state)) continue;

      // Rebuild the state from scratch: only fields we know, identity from the server
      const clean = {
        user: {
          id: ws.userId,
          name: ws.userName,
          color: ws.color,
          colorLight: ws.color + "33",
          role: ws.role,
        },
      };
      if (state.cursor === null) clean.cursor = null; // editor lost focus
      else if (isValidCursor(state.cursor)) clean.cursor = state.cursor;

      out.push({ clientID, clock, state: clean });
    }
  } catch (err) {
    console.error("[ws] bad awareness message:", err.message);
    return null;
  }

  return out.length ? buildAwarenessUpdate(out) : null;
};

module.exports = { sanitizeAwareness, colorFor, cleanName };