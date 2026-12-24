// Applies the project's new database changes (prisma/migrations) to the DISPOSABLE test database, and nothing else.
//
//   npm run db:migrate-test            show which changes are waiting, then apply them
//   npm run db:migrate-test -- --check only show which changes are waiting
//
// Safety rules (the script stops before touching anything if one fails):
//   1. The connection comes from .env.test (TEST_OWNER_URL), never from .env.
//   2. It must point at exactly "hr_recruitment_test" on this computer (localhost), as the owner account "hr_app".
//   3. Prisma is given ONLY that connection: MIGRATION_DATABASE_URL is replaced for this one run, and Prisma's own
//      reading of .env never overrides a value that is already set.
// The real database (hr_recruitment) is released only with the release scripts in scripts/ops, by the owner.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error(`db:migrate-test refused: ${message}`);
  process.exit(1);
};

let text;
try {
  text = readFileSync(path.join(project, ".env.test"), "utf8");
} catch {
  fail(".env.test is missing (it must hold TEST_OWNER_URL).");
}
const line = text.split(/\r?\n/).find((l) => l.startsWith("TEST_OWNER_URL="));
const value = line?.slice("TEST_OWNER_URL=".length).trim().replace(/^"|"$/g, "");
if (!value) fail("TEST_OWNER_URL is not set in .env.test.");
let url;
try {
  url = new URL(value);
} catch {
  fail("TEST_OWNER_URL is not a valid connection string.");
}
if (!/^postgres(ql)?:$/.test(url.protocol)) fail("TEST_OWNER_URL is not a PostgreSQL connection.");
if (decodeURIComponent(url.pathname) !== "/hr_recruitment_test") fail('TEST_OWNER_URL does not point at the database "hr_recruitment_test".');
if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) fail("TEST_OWNER_URL does not point at this computer (localhost).");
if (decodeURIComponent(url.username) !== "hr_app") fail('TEST_OWNER_URL must use the owner account "hr_app".');

console.log(`db:migrate-test: ${url.protocol}//${url.username}:***@${url.host}${url.pathname}`);
const env = { ...process.env, MIGRATION_DATABASE_URL: value };
delete env.DATABASE_URL;
delete env.MAINTENANCE_DATABASE_URL;
const run = (args) => spawnSync("npx", ["prisma", "migrate", ...args], { cwd: project, stdio: "inherit", shell: true, env }).status ?? 1;

run(["status"]); // lists the waiting changes (exits non-zero while some are waiting; that is expected here)
if (process.argv.includes("--check")) process.exit(0);
const code = run(["deploy"]);
if (code !== 0) fail("prisma migrate deploy failed (see above). Nothing after the failing change was applied.");
console.log("db:migrate-test: the test database is up to date.");
