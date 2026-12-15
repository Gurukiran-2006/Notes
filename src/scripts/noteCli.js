const { createClient } = require("./helpers");

const [noteId, cmd, ...rest] = process.argv.slice(2);

(async () => {
  const c = await createClient(noteId, "cli");
  if (cmd === "write") {
    c.text.insert(c.text.length, rest.join(" "));
    await new Promise((r) => setTimeout(r, 500)); // give the update time to be sent
  }
  console.log("content:", JSON.stringify(c.text.toString()));
  c.destroy();
  process.exit(0);
})();