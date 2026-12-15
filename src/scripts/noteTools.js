const { login, createNote, getNote, deleteNote } = require("./helpers");

const [cmd, id] = process.argv.slice(2);

(async () => {
  await login();

  if (cmd === "create") {
    console.log("NOTE ID:", await createNote("restart test"));
  } else if (cmd === "show") {
    const { note } = await getNote(id);
    console.log("REST content:", JSON.stringify(note.content));
  } else if (cmd === "delete") {
    await deleteNote(id);
    console.log("deleted");
  } else {
    console.log("usage: node src/scripts/noteTools.js create | show ID | delete ID");
  }
  process.exit(0);
})().catch((err) => {
  console.error("FAILED:", err.message);
  process.exit(1);
});