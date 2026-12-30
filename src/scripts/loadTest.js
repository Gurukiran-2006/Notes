const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { performance } = require("perf_hooks");
const { sleep, loginAs, apiAs, createClient } = require("./helpers");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) : fallback;
};

const ROOMS = arg("rooms", 10);      // notes being edited at the same time
const CLIENTS = arg("clients", 5);   // connections per note
const SECONDS = arg("seconds", 30);  // how long the typing lasts
const RATE = arg("rate", 5);         // edits per second per note
const SERVERS = arg("servers", 2);   // 1 = everyone on server 1, 2 = split across both

const P1 = Number(process.env.PORT || 5000);
const P2 = Number(process.env.PORT2 || 5001);
const ports = SERVERS === 1 ? [P1] : [P1, P2];

const maxClients = SERVERS === 2 ? 20 : 10; // each user may hold 5 tabs per note per server
assert.ok(SERVERS === 1 || SERVERS === 2, "--servers must be 1 or 2");
assert.ok(CLIENTS >= 2 && CLIENTS <= maxClients, `--clients must be between 2 and ${maxClients}`);

const portFor = (i) => (SERVERS === 1 || i % 2 === 0 ? P1 : P2);
const userFor = (i) => (SERVERS === 2 ? Math.floor(i / 2) % 2 : i % 2); // 0 = user A, 1 = user B

const fetchStats = async (port) => {
  if (!process.env.METRICS_KEY) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/internal/stats`, {
      headers: { "x-metrics-key": process.env.METRICS_KEY },
    });
    return res.ok ? await res.json() : null;
  } catch (err) {
    return null;
  }
};

const pct = (values, q) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

const summarize = (values) =>
  values.length
    ? { n: values.length, p50: pct(values, 0.5), p95: pct(values, 0.95), p99: pct(values, 0.99), max: Math.max(...values) }
    : null;

const line = (label, s) =>
  s
    ? `${label.padEnd(34)} p50 ${s.p50.toFixed(1).padStart(6)} ms   p95 ${s.p95.toFixed(1).padStart(6)} ms   p99 ${s.p99.toFixed(1).padStart(6)} ms   max ${s.max.toFixed(1).padStart(6)} ms   (n=${s.n})`
    : `${label.padEnd(34)} no samples`;

(async () => {
  assert.ok(process.env.TEST_EMAIL && process.env.TEST_EMAIL_B, "TEST_EMAIL and TEST_EMAIL_B are needed in .env");
  const cookies = [
    await loginAs(process.env.TEST_EMAIL, process.env.TEST_PASSWORD),
    await loginAs(process.env.TEST_EMAIL_B, process.env.TEST_PASSWORD_B),
  ];

  if (!process.env.METRICS_KEY) console.log("note: METRICS_KEY is not set, so server memory and loop-lag numbers will be skipped\n");
  const before = await Promise.all(ports.map(fetchStats));

  // 1. Create the notes (shared with user B so both users can edit)
  const noteIds = [];
  for (let r = 0; r < ROOMS; r++) {
    const created = await apiAs(cookies[0], "POST", "/notes", { title: `load test ${r}` }, P1);
    assert.strictEqual(created.status, 201, `could not create note ${r} (${created.status})`);
    const id = created.data.note._id;
    const shared = await apiAs(cookies[0], "POST", `/notes/${id}/share`, { email: process.env.TEST_EMAIL_B, role: "editor" }, P1);
    assert.strictEqual(shared.status, 200);
    noteIds.push(id);
  }

  // 2. Connect everybody (10 at a time) and time how long opening a note takes
  const rooms = Array.from({ length: ROOMS }, () => ({ clients: [], writer: null }));
  const connectMs = [];
  const queue = [];
  for (let r = 0; r < ROOMS; r++) for (let i = 0; i < CLIENTS; i++) queue.push({ r, i });

  const worker = async () => {
    while (queue.length) {
      const { r, i } = queue.shift();
      const port = portFor(i);
      const started = performance.now();
      const client = await createClient(noteIds[r], `r${r}c${i}`, cookies[userFor(i)], port);
      connectMs.push(performance.now() - started);
      client.port = port;
      client.index = i;
      rooms[r].clients.push(client);
    }
  };
  console.log(`Connecting ${ROOMS * CLIENTS} clients...`);
  await Promise.all(Array.from({ length: 10 }, worker));
  await sleep(1000);

  // 3. Every other client in a room watches for the writer's tokens and records how long they took to arrive
  const sentAt = new Map();
  const sameServer = [];
  const crossServer = [];
  let sent = 0;
  let received = 0;
  const TOKEN = /\d+\.\d+\|/g;

  rooms.forEach((room, r) => {
    const writerIndex = SERVERS === 2 && r % 2 === 1 ? 1 : 0; // alternate which server hosts the writer
    room.writer = room.clients.find((c) => c.index === writerIndex);

    room.clients.forEach((client) => {
      if (client === room.writer) return;
      client.text.observe((event) => {
        if (event.transaction.local) return;
        const now = performance.now();
        for (const op of event.changes.delta) {
          if (typeof op.insert !== "string") continue;
          for (const token of op.insert.match(TOKEN) || []) {
            const t0 = sentAt.get(token);
            if (t0 === undefined) continue;
            received++;
            (client.port === room.writer.port ? sameServer : crossServer).push(now - t0);
          }
        }
      });
    });
  });

  // 4. Type: each room's writer appends a small numbered token at a steady rate
  console.log(`Typing: ${ROOMS} rooms x ${RATE} edits/s for ${SECONDS} s (${ROOMS * RATE} edits/s in total)...`);
  const timers = [];
  rooms.forEach((room, r) => {
    let seq = 0;
    const offset = (r / ROOMS) * (1000 / RATE); // spread the writers out
    timers.push(
      setTimeout(() => {
        timers.push(
          setInterval(() => {
            const token = `${r}.${seq++}|`;
            sentAt.set(token, performance.now());
            room.writer.text.insert(room.writer.text.length, token);
            sent++;
          }, 1000 / RATE)
        );
      }, offset)
    );
  });

  // Sample the servers while the test runs and keep the worst values
  const peaks = ports.map(() => ({ heapMB: 0, rssMB: 0, lagP99: 0, lagMax: 0 }));
  const sampler = setInterval(async () => {
    const all = await Promise.all(ports.map(fetchStats));
    all.forEach((s, i) => {
      if (!s) return;
      peaks[i].heapMB = Math.max(peaks[i].heapMB, s.heapUsedMB);
      peaks[i].rssMB = Math.max(peaks[i].rssMB, s.rssMB);
      peaks[i].lagP99 = Math.max(peaks[i].lagP99, s.loopLagMs.p99);
      peaks[i].lagMax = Math.max(peaks[i].lagMax, s.loopLagMs.max);
    });
  }, 4000);

  await sleep(SECONDS * 1000);
  timers.forEach(clearInterval); // also cancels the pending start timers
  clearInterval(sampler);
  await sleep(3000); // let the last edits arrive

  // 5. Results
  const expected = sent * (CLIENTS - 1);
  const converged = rooms.filter((room) => new Set(room.clients.map((c) => c.text.toString())).size === 1).length;
  const after = await Promise.all(ports.map(fetchStats));

  const result = {
    when: new Date().toISOString(),
    config: { rooms: ROOMS, clientsPerRoom: CLIENTS, connections: ROOMS * CLIENTS, seconds: SECONDS, editsPerSecPerRoom: RATE, servers: SERVERS },
    connect: summarize(connectMs),
    latencySameServer: summarize(sameServer),
    latencyCrossServer: summarize(crossServer),
    edits: { sent, deliveriesExpected: expected, deliveriesReceived: received, deliveryPct: expected ? (100 * received) / expected : 0 },
    roomsConverged: `${converged}/${ROOMS}`,
    servers: ports.map((port, i) => ({
      port,
      before: before[i],
      after: after[i],
      peak: peaks[i],
    })),
  };

  console.log("\n================ LOAD TEST RESULTS ================");
  console.log(`${ROOMS} rooms x ${CLIENTS} clients = ${ROOMS * CLIENTS} connections, ${SERVERS} server(s), ${RATE} edits/s per room, ${SECONDS} s`);
  console.log(line("Open a note (connect + sync):", result.connect));
  console.log(line("Edit latency, same server:", result.latencySameServer));
  console.log(line("Edit latency, across servers:", result.latencyCrossServer));
  console.log(`Edits sent: ${sent}   deliveries: ${received}/${expected} (${result.edits.deliveryPct.toFixed(2)}%)`);
  console.log(`Rooms with identical text on every client: ${result.roomsConverged}`);
  result.servers.forEach((s) => {
    if (!s.after) return;
    const growth = s.after.heapUsedMB - (s.before ? s.before.heapUsedMB : 0);
    const perRoom = s.after.rooms ? ((growth * 1024) / s.after.rooms).toFixed(0) : "n/a";
    console.log(
      `Server :${s.port}  rooms ${s.after.rooms}, connections ${s.after.connections}, heap ${s.before ? s.before.heapUsedMB : "?"} -> ${s.after.heapUsedMB} MB (about ${perRoom} KB per room), peak rss ${s.peak.rssMB} MB, event-loop lag p99 ${s.peak.lagP99} ms (max ${s.peak.lagMax} ms)`
    );
  });
  console.log("===================================================");

  const file = path.join(__dirname, "loadtest-results.json");
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(`Saved: ${file}`);

  // 6. Clean up
  rooms.forEach((room) => room.clients.forEach((c) => c.destroy()));
  await sleep(2000);
  for (const id of noteIds) await apiAs(cookies[0], "DELETE", `/notes/${id}`, undefined, P1);
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});