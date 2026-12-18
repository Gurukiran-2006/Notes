require("dotenv").config();

const PORT = process.env.PORT || 5000;
const HTTP = `http://127.0.0.1:${PORT}`;

(async () => {
  const login = await fetch(`${HTTP}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD }),
  });
  console.log("login status:", login.status);

  const setCookies = login.headers.getSetCookie();
  // prints cookie names and flags only, never the token value
  console.log(
    "cookies set:",
    setCookies.map((c) => c.split("=")[0] + "  [" + c.split(";").slice(1).join(";").trim() + "]")
  );

  const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
  const res = await fetch(`${HTTP}/notes`, { headers: { Cookie: cookie } });
  console.log("GET /notes status:", res.status);
  console.log("body:", await res.text());
})();