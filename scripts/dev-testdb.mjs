// Starts the app on http://localhost:3001 against the DISPOSABLE test database only.
//
//   npm run dev:testdb            start the test site
//   npm run dev:testdb -- --check only run the safety checks and print what would be used
//   npm run dev:testdb -- --email send REAL invitation emails from the test site (see rule 5)
//   npm run dev:testdb -- --lan   let other devices on this network open the test site (see rule 6)
//   npm run dev:testdb -- --production  build and start it as on the server, on port 3002 (see rule 8)
//
// Safety rules (the script stops before starting anything if one fails):
//   1. The database comes from .env.test (TEST_RUNTIME_URL), never from .env.
//   2. That database must be exactly "hr_recruitment_test" on this computer (localhost),
//      reached as the restricted "hr_runtime" account.
//   3. The owner/migration connection is also replaced by the TEST one, so the real database's
//      connection string from .env is never in this process.
//   4. Uploaded files go to storage/test-private, never the real store (storage/private).
//   5. No email is sent from the test site unless you ask with --email: any email service in .env is switched off
//      here, and invitation links are shown on screen instead, marked TEST ONLY (the app allows that only on a
//      database named *_test). With --email the mail settings come from .env.test only (EMAIL_FROM, SMTP_HOST,
//      SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD), never from .env; links are then emailed and not shown.
//      The database is still the test one. The people you invite get real emails, so use addresses you may write to.
//   6. The site answers only on this computer unless you ask with --lan. Then it answers on this computer's own
//      private network address (http://192.168.x.x:3001 or similar) INSTEAD of localhost, and links in emails
//      point there. Only a private address of this computer is accepted, never a public one. The connection is
//      not encrypted (http): use it on a network you trust, with test accounts and throwaway passwords only.
//      With several network addresses, name one: --lan=192.168.1.20
//   7. AUTH_SECRET is a new random value at every start, so the real one from .env is never used here. Nobody is
//      signed out by it; only a public form that was open during a restart has to be reloaded.
//   8. --production runs "next build" and "next start" with the same test settings. The app then insists on an https
//      address and never shows invitation links, as on the server. It answers on http://localhost:3002, so a browser
//      will not keep its sign-in; it is for checks made by a script that sends "Origin: https://localhost:3002".
// Variables set here win over .env, because Next.js never overrides variables that already exist.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error(`dev:testdb refused to start: ${message}`);
  process.exit(1);
};

function readEnvFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    fail(".env.test is missing (it must hold TEST_OWNER_URL and TEST_RUNTIME_URL).");
  }
  return Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^"|"$/g, "")]),
  );
}

// Checks one connection string; never prints the password.
function checkTestUrl(name, value, expectedUser) {
  if (!value) fail(`${name} is not set in .env.test.`);
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`${name} is not a valid connection string.`);
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) fail(`${name} is not a PostgreSQL connection.`);
  if (decodeURIComponent(url.pathname) !== "/hr_recruitment_test") fail(`${name} does not point at the database "hr_recruitment_test".`);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) fail(`${name} does not point at this computer (localhost).`);
  if (decodeURIComponent(url.username) !== expectedUser) fail(`${name} must use the "${expectedUser}" account.`);
  return `${url.protocol}//${url.username}:***@${url.host}${url.pathname}`;
}

const testEnv = readEnvFile(path.join(project, ".env.test"));
const runtimeShown = checkTestUrl("TEST_RUNTIME_URL", testEnv.TEST_RUNTIME_URL, "hr_runtime");
const ownerShown = checkTestUrl("TEST_OWNER_URL", testEnv.TEST_OWNER_URL, "hr_app");

const realStore = path.join(project, "storage", "private");
const testStore = path.join(project, "storage", "test-private");
if (path.resolve(testStore) === path.resolve(realStore)) fail("the test upload folder would be the real one.");
mkdirSync(testStore, { recursive: true });

// Real email from the test site, only on request and only from .env.test. Values are never printed.
const withEmail = process.argv.includes("--email");
const MAIL_NAMES = ["EMAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD"];
const mail = {};
if (withEmail) {
  const missing = ["EMAIL_FROM", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"].filter((name) => !testEnv[name]);
  if (missing.length > 0) fail(`--email needs these in .env.test: ${missing.join(", ")}.`);
  for (const name of MAIL_NAMES) if (testEnv[name]) mail[name] = testEnv[name];
}

// Other devices, only on request and only over this computer's own private network address.
const lanArg = process.argv.find((a) => a === "--lan" || a.startsWith("--lan="));
let host = "localhost";
if (lanArg) {
  const isPrivate = (a) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
  const mine = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal && isPrivate(i.address))
    .map((i) => i.address);
  const wanted = lanArg.includes("=") ? lanArg.slice(lanArg.indexOf("=") + 1) : null;
  if (mine.length === 0) fail("--lan found no private network address on this computer. Is it connected to the network?");
  if (wanted && !mine.includes(wanted)) fail(`--lan=${wanted} is not one of this computer's private network addresses (${mine.join(", ")}).`);
  if (!wanted && mine.length > 1) fail(`this computer has several network addresses. Choose one: ${mine.map((a) => `--lan=${a}`).join(" or ")}`);
  host = wanted ?? mine[0];
}
const production = process.argv.includes("--production");
if (production && (withEmail || lanArg)) fail("--production cannot be combined with --email or --lan.");
const origin = production ? "https://localhost:3002" : `http://${host}:3001`;

const env = {
  ...process.env,
  DATABASE_URL: testEnv.TEST_RUNTIME_URL,
  MIGRATION_DATABASE_URL: testEnv.TEST_OWNER_URL,
  FILE_STORAGE_DIR: testStore,
  APP_ORIGIN: origin,
  DB_SESSION_TIME_ZONE: "UTC",
  EMAIL_PROVIDER: withEmail ? "smtp" : "none",
  INVITATION_TEST_LINKS: withEmail || production ? "off" : "on",
  AUTH_SECRET: randomBytes(48).toString("base64url"),
  ...(production ? { NODE_ENV: "production" } : {}),
  ...mail,
};
// The web app must never hold the maintenance account's connection (it refuses to start with it).
delete env.MAINTENANCE_DATABASE_URL;

console.log("dev:testdb safety checks passed:");
console.log(`  app database      ${runtimeShown}`);
console.log(`  owner connection  ${ownerShown} (replaces the one in .env)`);
console.log(`  test uploads      ${path.relative(project, testStore)}`);
console.log(
  withEmail
    ? `  email             REAL emails are sent through ${mail.SMTP_HOST} (settings from .env.test); links are not shown`
    : production
      ? "  email             none sent; invitations are switched off"
      : "  email             none sent; invitation links are shown on screen (TEST ONLY)",
);
console.log(`  address           ${origin}${lanArg ? " (other devices on this network can open it; NOT encrypted; localhost will not answer)" : ""}`);
if (process.argv.includes("--check")) process.exit(0);

if (production) {
  const built = spawnSync("npx", ["next", "build"], { cwd: project, stdio: "inherit", shell: true, env });
  if (built.status !== 0) fail("the production build failed (see above).");
}
const command = production ? ["next", "start", "-p", "3002", "-H", "127.0.0.1"] : ["next", "dev", "-p", "3001", ...(lanArg ? ["-H", host] : [])];

const child = spawn("npx", command, { cwd: project, stdio: "inherit", shell: true, env });
child.on("exit", (code) => process.exit(code ?? 0));
