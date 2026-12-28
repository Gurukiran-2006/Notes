const { sleep, waitFor, login, createNote, getNote, deleteNote, createClient } = require("./helpers");

(async () => {
  await login();
  const noteId = await createNote("offline demo");
  const c = await createClient(noteId, "demo");
  console.log("note:", noteId);

  c.provider.on("status", ({ status }) => console.log(new Date().toLocaleTimeString(), "status:", status));

  let n = 0;
  const timer = setInterval(() => {
    n++;
    c.text.insert(c.text.length, `tick${n} `);
    console.log(`typed tick${n}`, c.provider.wsconnected ? "(online)" : "(OFFLINE: kept locally)");
  }, 3000);

  // Stop typing after 75 seconds, then check that the server has every tick
  setTimeout(async () => {
    clearInterval(timer);
    await waitFor(() => c.provider.synced, 30000);
    await sleep(4000); // let the debounced save happen
    const { note } = await getNote(noteId);

    const missing = [];
    for (let i = 1; i <= n; i++) if (!note.content.includes(`tick${i} `)) missing.push(i);

    console.log(missing.length === 0
      ? `PASS: the server has all ${n} ticks`
      : `FAIL: missing ticks ${missing.join(", ")}`);
    console.log("same as local copy:", note.content === c.text.toString());

    c.destroy();
    await deleteNote(noteId);
    process.exit(0);
  }, 75000);
})();