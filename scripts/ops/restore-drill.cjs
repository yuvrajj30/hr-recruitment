// Restore drill on the TEST database only (Milestone 7, WP4). It proves that a backup made the way the daily
// backup makes it can be restored, and that the restored copy is the same as the database it came from.
//
//   node scripts/ops/restore-drill.cjs [--tests] [--keep] [--strict-files] [--out <folder>] [--copy <database name>]
//   node scripts/ops/restore-drill.cjs --drop-only [--copy <database name>]     remove a copy left by --keep
//
// What it does, timing every step:
//   1. pg_dump (custom format) of the test database, SHA-256, and pg_restore --list   (as scripts/ops/db-backup.cjs)
//   2. a copy of the test file store with a manifest of sizes and SHA-256              (as scripts/ops/storage-backup.cjs)
//   3. CREATE DATABASE <copy> and pg_restore into it
//   3b. puts back the rights on the database itself (copied from the source) and 3c. runs ANALYZE: a dump of one
//      database carries neither
//   4. compares the copy with the source, which is only READ: every table's row count and content, the migration
//      history, columns, enum types, views, functions, triggers, policies, row-level-security flags, indexes,
//      constraints, sequences, extensions, owners, per-database settings, default privileges and the rights of
//      the application's accounts on the database, the schema, tables, columns, sequences and functions
//   5. checks every file in the copy against the manifest and the original, and counts the files the restored
//      database points to that are missing from the copy
//   6. prisma migrate status against the copy; with --tests, the database test suite against the copy
//   7. DROP DATABASE <copy> (unless --keep, or unless something differed: then the copy is kept as evidence)
//
// Limits of the comparison: CHECK rules are compared with their brackets left out, because a restored rule is
// printed back with fewer of them; a change in how a CHECK groups AND and OR would therefore not be seen here
// (the table contents and, with --tests, the database tests cover that). Files the database points to that are
// not in the file copy are counted, and fail the drill only with --strict-files (the test database holds rows
// whose files never existed). Rights are compared for hr_runtime, hr_maintenance and PUBLIC, not for other accounts.
//
// Safety: connections come from .env.test only (never .env). The source and the copy must both be databases
// whose names end in "_test"; the copy's name must contain "restore", must differ from the source and must not
// exist yet. Stop the test site first: the source must not change between the dump and the comparison.
// --drop-only removes only a database this script made (it marks its copy with a comment).
// Prints no password, and connection addresses are taken out of its messages; an error from PostgreSQL itself may
// still name the host, the port or the account. Writes drill-result.json into the output folder.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const cp = require("child_process");
const req = (m) => require(require.resolve(m, { paths: [process.cwd()] }));
const { Client } = req("pg");

const scrub = (s) => String(s).replace(/postgres(ql)?:\/\/\S+/g, "<url>");
let copyMade = false;
const stop = (m) => {
  console.error("STOPPED: " + scrub(m));
  if (copyMade) console.error(`NOTE  the copy ${COPY} was left in place. Remove it with: node scripts/ops/restore-drill.cjs --drop-only`);
  process.exit(2);
};
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (name) => process.argv.includes(name);

// --- settings: .env.test only ---------------------------------------------------------------------------------
if (!fs.existsSync(".env.test")) stop(".env.test not found in the current folder");
const testEnv = req("dotenv").parse(fs.readFileSync(".env.test"));
const ownerUrl = testEnv.TEST_OWNER_URL;
if (!ownerUrl) stop("TEST_OWNER_URL is missing from .env.test");
let u;
try { u = new URL(ownerUrl); } catch { stop("TEST_OWNER_URL is not a valid address"); }
const SOURCE = decodeURIComponent(u.pathname.slice(1));
const COPY = arg("--copy") || "hr_recruitment_wp4_restore_test";
if (!/_test$/.test(SOURCE)) stop("the source is not a *_test database");
if (!/^[a-z][a-z0-9_]*restore[a-z0-9_]*_test$/.test(COPY) || COPY === SOURCE) stop('the copy must be named like "..._restore_..._test" and differ from the source');
const OWNER = decodeURIComponent(u.username);
const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const literal = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const MARK = `restore-drill throw-away copy of ${SOURCE}`;
const urlFor = (base, db) => { const x = new URL(base); x.pathname = "/" + db; return x.toString(); };
const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(u.password) };
const conn = ["--no-password", "--host", u.hostname, "--port", u.port || "5432", "--username", OWNER];

// --- PostgreSQL tools: the newest install on Windows, the PATH elsewhere -------------------------------------------
function tool(name) {
  if (process.platform !== "win32") return name;
  const root = "C:\\Program Files\\PostgreSQL";
  const versions = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^\d+$/.test(d)).sort((a, b) => b - a) : [];
  const exe = versions.length ? path.join(root, versions[0], "bin", name + ".exe") : "";
  if (!exe || !fs.existsSync(exe)) stop(`${name}.exe not found under ${root}\\<version>\\bin`);
  return exe;
}

const steps = [];
let failures = 0;
const differ = (what) => { failures++; console.log("FAIL  differs: " + what); };
async function step(name, fn) {
  const t = Date.now(), before = failures;
  const detail = await fn();
  const seconds = (Date.now() - t) / 1000;
  const ok = failures === before;
  steps.push({ name, ok, seconds, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} (${seconds.toFixed(1)} s)${detail ? ": " + detail : ""}`);
}
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) stop("symbolic link in the file store: " + full);
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join("/")];
  });
}

// One line of text per thing compared; the same query runs on both databases.
const CATALOG = {
  "migration history": `SELECT migration_name || ' ' || checksum || ' ' || (finished_at IS NOT NULL)::text || ' ' || (rolled_back_at IS NOT NULL)::text FROM _prisma_migrations`,
  functions: `SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')`,
  triggers: `SELECT c.relname::text || ' ' || pg_get_triggerdef(t.oid) || ' ' || t.tgenabled::text FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace`,
  policies: `SELECT tablename::text || ' ' || policyname::text || ' ' || permissive::text || ' ' || roles::text || ' ' || cmd::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'`,
  "row-level-security flags": `SELECT relname::text || ' ' || relrowsecurity::text || ' ' || relforcerowsecurity::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`,
  indexes: `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'`,
  columns: `SELECT c.relname::text || ' ' || row_number() OVER (PARTITION BY a.attrelid ORDER BY a.attnum)::text || ' ' || a.attname::text || ' ' || format_type(a.atttypid, a.atttypmod)
                   || ' ' || a.attnotnull::text || ' [' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') || '] ' || a.attgenerated::text || a.attidentity::text
            FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
  "enum types": `SELECT t.typname::text || ' ' || string_agg(e.enumlabel::text, ',' ORDER BY e.enumsortorder) FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace = 'public'::regnamespace GROUP BY t.typname`,
  views: `SELECT viewname::text || ' ' || definition FROM pg_views WHERE schemaname = 'public'`,
  constraints: `SELECT conrelid::regclass::text || ' ' || conname::text || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'c'`,
  "check constraints": `SELECT conrelid::regclass::text || ' ' || conname::text || ' ' || convalidated::text || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c'`,
  owners: `SELECT c.relkind::text || ' ' || c.relname::text || ' ' || pg_get_userbyid(c.relowner)::text FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S', 'v', 'm', 'p')
           UNION ALL SELECT 'function ' || p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
           UNION ALL SELECT 'schema public ' || pg_get_userbyid(nspowner)::text FROM pg_namespace WHERE nspname = 'public'
           UNION ALL SELECT 'database ' || pg_get_userbyid(datdba)::text FROM pg_database WHERE datname = current_database()`,
  // Like the rights on the database, settings made with ALTER DATABASE / ALTER ROLE ... IN DATABASE are not in a dump.
  "per-database settings": `SELECT coalesce(r.rolname::text, '(everyone)') || ' ' || array_to_string(s.setconfig, ',') FROM pg_db_role_setting s
                            JOIN pg_database d ON d.oid = s.setdatabase LEFT JOIN pg_roles r ON r.oid = s.setrole WHERE d.datname = current_database()`,
  "default privileges": `SELECT pg_get_userbyid(d.defaclrole)::text || ' ' || coalesce(d.defaclnamespace::regnamespace::text, '') || ' ' || d.defaclobjtype::text || ' ' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END || ' ' || x.privilege_type || ' ' || x.is_grantable::text FROM pg_default_acl d, aclexplode(d.defaclacl) x`,
  "schema and sequence rights": `SELECT 'schema public ' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END || ' ' || x.privilege_type || ' ' || x.is_grantable::text FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x WHERE n.nspname = 'public'
                                 UNION ALL SELECT 'sequence ' || c.relname::text || ' ' || CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END || ' ' || x.privilege_type || ' ' || x.is_grantable::text FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('s', c.relowner))) x
                                 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S'`,
  sequences: `SELECT sequencename::text || ' ' || coalesce(last_value::text, 'unused') FROM pg_sequences WHERE schemaname = 'public'`,
  extensions: `SELECT extname::text || ' ' || extversion::text FROM pg_extension`,
  // Rights on the database itself are NOT inside a dump of one database; step 3b puts them back.
  "database rights": `SELECT r.rolname::text || ' ' || p.priv || ' ' || has_database_privilege(r.rolname, current_database(), p.priv)::text
                      FROM pg_roles r, (VALUES ('CONNECT'), ('CREATE'), ('TEMPORARY')) p(priv) WHERE r.rolname IN ('hr_app', 'hr_runtime', 'hr_maintenance')
                      UNION ALL
                      SELECT 'PUBLIC ' || x.privilege_type FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) x
                      WHERE d.datname = current_database() AND x.grantee = 0`,
  "table rights": `SELECT grantee::text || ' ' || table_name::text || ' ' || privilege_type::text || ' ' || is_grantable::text FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('hr_runtime', 'hr_maintenance', 'PUBLIC')`,
  "column rights": `SELECT grantee::text || ' ' || table_name::text || ' ' || column_name::text || ' ' || privilege_type::text || ' ' || is_grantable::text FROM information_schema.column_privileges WHERE table_schema = 'public' AND grantee IN ('hr_runtime', 'hr_maintenance', 'PUBLIC')`,
  "function rights": `SELECT grantee::text || ' ' || specific_name::text || ' ' || privilege_type::text || ' ' || is_grantable::text FROM information_schema.routine_privileges WHERE routine_schema = 'public' AND grantee IN ('hr_runtime', 'hr_maintenance', 'PUBLIC')`,
};
// specific_name ends in the function's internal number, which differs between databases.
// A restored CHECK is printed back with fewer brackets ("((a AND b) AND c)" becomes "(a AND b AND c)"): the same
// rule, so brackets are left out of the comparison of CHECK constraints only. Every other kind is compared exactly.
const normal = (key, line) => (key === "function rights" ? line.replace(/_\d+ /, " ") : key === "check constraints" ? line.replace(/[()]/g, "") : line);
async function catalog(client) {
  const out = {};
  for (const [key, sql] of Object.entries(CATALOG)) {
    const { rows } = await client.query(sql);
    const lines = rows.map((r) => normal(key, String(Object.values(r)[0]))).sort();
    out[key] = { count: lines.length, lines, hash: crypto.createHash("sha256").update(lines.join("\n")).digest("hex") };
  }
  return out;
}
async function tables(client) {
  const { rows } = await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
  const out = {};
  for (const { tablename } of rows) {
    const q = await client.query(`SELECT count(*)::int AS n, coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '') AS h FROM ${ident(tablename)} t`);
    out[tablename] = { rows: q.rows[0].n, hash: q.rows[0].h };
  }
  return out;
}

async function main() {
  const admin = new Client({ connectionString: urlFor(ownerUrl, "postgres"), application_name: "restore-drill" });
  await admin.connect();
  const exists = async () => (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [COPY])).rowCount > 0;

  if (has("--drop-only")) {
    if (!(await exists())) { console.log(`nothing to remove: ${COPY} does not exist`); await admin.end(); return; }
    const mark = (await admin.query("SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = $1", [COPY])).rows[0].c;
    if (mark !== MARK) stop(`${COPY} does not carry this script's mark, so it was not made by a drill of ${SOURCE}. Not removed.`);
    await admin.query(`DROP DATABASE ${ident(COPY)} WITH (FORCE)`);
    console.log(`removed ${COPY}`);
    await admin.end();
    return;
  }
  if (await exists()) stop(`${COPY} already exists. Remove it with --drop-only, or choose another --copy name.`);
  const busy = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [SOURCE]);
  if (busy.rows[0].n > 0) console.log(`NOTE  ${busy.rows[0].n} other connection(s) to ${SOURCE} are open. If one of them writes, the comparison will fail.`);

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const OUT = path.resolve(arg("--out") || path.join(os.tmpdir(), `cafeos-restore-drill-${stamp}`));
  fs.mkdirSync(OUT, { recursive: true });
  const DUMP = path.join(OUT, `${SOURCE}-drill-${stamp}.dump`);
  const STORE = path.resolve("storage", "test-private");
  const FILES = path.join(OUT, `storage-test-private-${stamp}`);
  const started = Date.now();
  console.log(`source ${SOURCE}, copy ${COPY}, output ${OUT}`);

  let dumpBytes = 0;
  await step("1 database backup (pg_dump, checksum, readable)", async () => {
    let r = cp.spawnSync(tool("pg_dump"), ["--format=custom", ...conn, "--dbname", SOURCE, "--file", DUMP], { env: pgEnv, encoding: "utf8" });
    if (r.status !== 0) stop("pg_dump failed: " + (r.stderr || "").slice(0, 300));
    r = cp.spawnSync(tool("pg_restore"), ["--list", DUMP], { encoding: "utf8", maxBuffer: 1 << 27 });
    if (r.status !== 0) stop("pg_restore --list failed: the backup is not readable");
    const entries = r.stdout.split("\n").filter((l) => / TABLE DATA /.test(l)).length;
    if (!entries) stop("the backup lists no table data");
    fs.writeFileSync(DUMP + ".sha256", sha(DUMP) + "  " + path.basename(DUMP) + "\n");
    dumpBytes = fs.statSync(DUMP).size;
    return `${dumpBytes} bytes, ${entries} table-data entries`;
  });

  let manifest = [];
  await step("2 file backup (copy and manifest)", async () => {
    if (!fs.existsSync(STORE)) return "no test file store (storage/test-private); skipped";
    for (const rel of walk(STORE).sort()) {
      const to = path.join(FILES, "private", rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(STORE, rel), to, fs.constants.COPYFILE_EXCL);
      manifest.push({ path: rel, bytes: fs.statSync(to).size, sha256: sha(to) });
    }
    fs.writeFileSync(path.join(FILES, "manifest.json"), JSON.stringify({ createdAt: new Date().toISOString(), source: STORE, files: manifest }, null, 2));
    return `${manifest.length} files, ${manifest.reduce((a, m) => a + m.bytes, 0)} bytes`;
  });

  await step("3 restore into a new database", async () => {
    await admin.query(`CREATE DATABASE ${ident(COPY)} OWNER ${ident(OWNER)}`);
    copyMade = true;
    await admin.query(`COMMENT ON DATABASE ${ident(COPY)} IS ${literal(MARK)}`);
    const r = cp.spawnSync(tool("pg_restore"), [...conn, "--dbname", COPY, "--exit-on-error", DUMP], { env: pgEnv, encoding: "utf8" });
    if (r.status !== 0) stop("pg_restore failed: " + (r.stderr || "").slice(0, 500));
    return `created ${COPY}`;
  });

  // A dump of one database does not carry the rights on the database itself. Without this step the restored copy
  // lets every account create temporary tables again, which 20261116010000_security_hardening took away.
  // --skip-database-rights leaves the step out, to show what a plain restore gives.
  if (!has("--skip-database-rights")) {
    await step("3b put back the rights on the database itself", async () => {
      const { rows } = await admin.query(
        `SELECT x.grantee::int AS grantee, x.privilege_type, x.is_grantable FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) x WHERE d.datname = $1`, [SOURCE]);
      const names = Object.fromEntries((await admin.query("SELECT oid::int AS oid, rolname FROM pg_roles")).rows.map((x) => [x.oid, x.rolname]));
      await admin.query(`REVOKE ALL ON DATABASE ${ident(COPY)} FROM PUBLIC`);
      for (const g of rows) {
        if (!/^[A-Z ]+$/.test(g.privilege_type)) stop("unexpected privilege name");
        await admin.query(`GRANT ${g.privilege_type} ON DATABASE ${ident(COPY)} TO ${g.grantee === 0 ? "PUBLIC" : ident(names[g.grantee])}${g.is_grantable ? " WITH GRANT OPTION" : ""}`);
      }
      return `${rows.length} grants copied from ${SOURCE}`;
    });
  }

  // A restored database has no planner statistics until ANALYZE runs; without them queries can be very slow.
  if (!has("--skip-analyze")) {
    await step("3c refresh the planner statistics (ANALYZE)", async () => {
      const c = new Client({ connectionString: urlFor(ownerUrl, COPY), application_name: "restore-drill" });
      await c.connect();
      await c.query("ANALYZE");
      await c.end();
      return "done";
    });
  }

  const src = new Client({ connectionString: ownerUrl, application_name: "restore-drill", options: "-c default_transaction_read_only=on" });
  const dst = new Client({ connectionString: urlFor(ownerUrl, COPY), application_name: "restore-drill" });
  await src.connect();
  await dst.connect();

  let tableCount = 0, rowCount = 0;
  await step("4a every table: row count and content", async () => {
    const [a, b] = [await tables(src), await tables(dst)];
    const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const n of names) {
      if (!a[n] || !b[n]) differ(`table ${n} is missing on one side`);
      else if (a[n].rows !== b[n].rows) differ(`table ${n}: ${a[n].rows} rows in the source, ${b[n].rows} in the copy`);
      else if (a[n].hash !== b[n].hash) differ(`table ${n}: same row count, different content`);
    }
    tableCount = names.length;
    rowCount = Object.values(a).reduce((s, t) => s + t.rows, 0);
    return `${tableCount} tables, ${rowCount} rows`;
  });

  let catalogSummary = {};
  await step("4b structure and rights", async () => {
    const [a, b] = [await catalog(src), await catalog(dst)];
    for (const key of Object.keys(CATALOG)) {
      if (a[key].count === b[key].count && a[key].hash === b[key].hash) continue;
      differ(`${key}: ${a[key].count} in the source, ${b[key].count} in the copy`);
      const [inA, inB] = [new Set(a[key].lines), new Set(b[key].lines)];
      for (const l of a[key].lines.filter((x) => !inB.has(x)).slice(0, 5)) console.log("      only in the source: " + l.slice(0, 400));
      for (const l of b[key].lines.filter((x) => !inA.has(x)).slice(0, 5)) console.log("      only in the copy:   " + l.slice(0, 400));
    }
    catalogSummary = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.count]));
    return Object.entries(catalogSummary).map(([k, v]) => `${v} ${k}`).join(", ");
  });

  let pointed = 0, missing = 0;
  await step("5 files: copy against manifest and originals; files the copy database points to", async () => {
    for (const m of manifest) {
      const c = path.join(FILES, "private", m.path);
      if (!fs.existsSync(c) || fs.statSync(c).size !== m.bytes || sha(c) !== m.sha256) differ(`file copy ${m.path}`);
      else if (sha(path.join(STORE, m.path)) !== m.sha256) differ(`original changed: ${m.path}`);
    }
    const have = new Set(manifest.map((m) => m.path));
    const cols = await dst.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'storage_key' ORDER BY 1`);
    for (const { table_name } of cols.rows) {
      const { rows } = await dst.query(`SELECT "storage_key" AS k FROM ${ident(table_name)} WHERE "storage_key" IS NOT NULL`);
      pointed += rows.length;
      missing += rows.filter((r) => !have.has(r.k)).length;
    }
    if (missing && has("--strict-files")) differ(`${missing} file(s) the database points to are not in the file copy`);
    return `${manifest.length} files checked; the database points to ${pointed} files, ${missing} of them not in the copy`;
  });
  await src.end();
  await dst.end();

  let migrateStatus = "", tests = "not run";
  await step("6a prisma migrate status on the copy", async () => {
    const r = cp.spawnSync("npx", ["prisma", "migrate", "status"], { env: { ...process.env, MIGRATION_DATABASE_URL: urlFor(ownerUrl, COPY) }, encoding: "utf8", shell: true });
    const text = scrub(r.stdout + r.stderr);
    migrateStatus = (text.match(/Database schema is up to date!|\d+ migrations? found[^\n]*/g) || []).join("; ");
    if (r.status !== 0 || !/up to date/.test(text)) { differ("migrate status: " + text.split("\n").filter(Boolean).slice(-4).join(" / ")); }
    return migrateStatus;
  });
  if (has("--tests")) {
    await step("6b database test suite on the copy", async () => {
      const env = { ...process.env, TEST_OWNER_URL: urlFor(ownerUrl, COPY) };
      // Every test address comes from .env.test and is pointed at the copy. One set only in the shell is removed,
      // so that no test can reach the source by accident.
      for (const k of Object.keys(env)) if (/^TEST_\w*URL$/.test(k) && k !== "TEST_OWNER_URL" && !testEnv[k]) delete env[k];
      for (const [k, v] of Object.entries(testEnv)) {
        if (!/^TEST_\w*URL$/.test(k) || k === "TEST_OWNER_URL") continue;
        let name = "";
        try { name = decodeURIComponent(new URL(v).pathname.slice(1)); } catch { /* not an address */ }
        if (name === SOURCE) env[k] = urlFor(v, COPY); else delete env[k];
      }
      const r = cp.spawnSync("npx", ["vitest", "run", "tests/db", "--reporter=dot"], { env, encoding: "utf8", shell: true, maxBuffer: 1 << 27 });
      const text = scrub(r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, "");
      tests = (text.match(/^\s*(Test Files|Tests)\s+.*$/gm) || []).map((l) => l.trim().replace(/\s+/g, " ")).join("; ");
      if (r.status !== 0) { failures++; console.log("FAIL  database tests on the copy: " + tests); fs.writeFileSync(path.join(OUT, "tests-on-copy.txt"), text); }
      return tests;
    });
  }

  if (has("--keep") || failures > 0) console.log(`KEPT  ${COPY}${failures > 0 ? " because something differed, so it can be examined" : ""} (remove it with --drop-only)`);
  else await step("7 remove the copy", async () => { await admin.query(`DROP DATABASE ${ident(COPY)} WITH (FORCE)`); copyMade = false; return `dropped ${COPY}`; });
  await admin.end();

  const total = (Date.now() - started) / 1000;
  fs.writeFileSync(path.join(OUT, "drill-result.json"), JSON.stringify({
    ranAt: new Date(started).toISOString(), source: SOURCE, copy: COPY, ok: failures === 0, totalSeconds: total, dumpBytes,
    tables: tableCount, rows: rowCount, catalog: catalogSummary, files: manifest.length, filesPointedTo: pointed, filesPointedToMissing: missing,
    migrateStatus, tests, steps,
  }, null, 2));
  console.log(`${failures === 0 ? "DRILL PASSED" : `DRILL FAILED (${failures})`} in ${total.toFixed(1)} s. Result: ${path.join(OUT, "drill-result.json")}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => stop(e && e.message ? e.message : e));
