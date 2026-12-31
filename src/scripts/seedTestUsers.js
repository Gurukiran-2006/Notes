require("dotenv").config();

const PORT = process.env.PORT || 5000;
const users = [
  [process.env.TEST_EMAIL, process.env.TEST_PASSWORD],
  [process.env.TEST_EMAIL_B, process.env.TEST_PASSWORD_B],
];

(async () => {
  for (const [email, password] of users) {
    if (!email || !password) throw new Error("TEST_EMAIL/TEST_PASSWORD (and the _B pair) must be set");

    // Adjust this body if your signup expects different fields
    const res = await fetch(`http://127.0.0.1:${PORT}/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: email.split("@")[0], email, password }),
    });

    if (![200, 201, 409].includes(res.status)) {
      throw new Error(`signup failed for ${email}: ${res.status} ${await res.text()}`);
    }
    console.log(`${email}: ${res.status === 409 ? "already exists" : "created"}`);
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});