const assert = require("assert");
const { waitFor, loginAs, apiAs, createClient } = require("./helpers");

const NGINX = Number(process.env.NGINX_PORT || 8080);

(async () => {
  const cookieA = await loginAs(process.env.TEST_EMAIL, process.env.TEST_PASSWORD, NGINX);
  const cookieB = await loginAs(process.env.TEST_EMAIL_B, process.env.TEST_PASSWORD_B, NGINX);

  const created = await apiAs(cookieA, "POST", "/notes", { title: "balanced presence" }, NGINX);
  assert.strictEqual(created.status, 201);
  const noteId = created.data.note._id;
  const shared = await apiAs(cookieA, "POST", `/notes/${noteId}/share`, { email: process.env.TEST_EMAIL_B, role: "viewer" }, NGINX);
  assert.strictEqual(shared.status, 200);

  // Nginx spreads these over both servers
  const clients = [];
  for (let i = 0; i < 4; i++) clients.push(await createClient(noteId, `A${i}`, cookieA, NGINX));
  clients.push(await createClient(noteId, "B", cookieB, NGINX));

  const ask = async () =>
    (await apiAs(cookieA, "GET", `/notes/${noteId}/presence`, undefined, NGINX)).data.online || [];
  const complete = (list) =>
    list.length === 2 && list.find((u) => u.role === "owner")?.connections === 4;

  assert.ok(await waitFor(async () => complete(await ask()), 5000), "presence never became complete");

  // Nginx now alternates between servers: EVERY answer must be complete, whichever server replies
  for (let i = 1; i <= 12; i++) {
    const list = await ask();
    assert.ok(complete(list), `answer ${i} was incomplete: ${JSON.stringify(list)}`);
  }
  console.log("PASS: 12 /presence answers through the load balancer were all complete");

  clients.forEach((c) => c.destroy());
  await apiAs(cookieA, "DELETE", `/notes/${noteId}`, undefined, NGINX);
  process.exit(0);
})().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});