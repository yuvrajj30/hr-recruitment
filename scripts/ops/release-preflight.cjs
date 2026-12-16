// READ-ONLY pre-flight of the REAL database (hr_recruitment) before a release. What the release contains is in
// release-plan.cjs.
//   node scripts/ops/release-preflight.cjs
// Everything runs inside BEGIN READ ONLY ... ROLLBACK as the owner account from .env: nothing can be changed.
// It reports:
//   - the migration history: every applied migration still matches its file byte for byte (Prisma checksum),
//     none failed, and exactly the expected migrations are pending;
//   - that nothing of the release is there yet, and that no data would stop one of its migrations (release-plan.cjs);
//   - the scheduled job's account: hr_maintenance is still a plain restricted login and .env.maintenance is ready (the
//     account name only, never the password);
//   - whether the app is connected right now (it must be stopped while migrating);
//   - the newest backup.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const req = (m) => require(require.resolve(m, { paths: [process.cwd()] }));
const { Client } = req("pg");
const stop = (m) => { console.error("STOPPED: " + m); process.exit(2); };

const { EXPECTED_PENDING, preChecks } = require("./release-plan.cjs");

if (process.env.MIGRATION_DATABASE_URL) stop("MIGRATION_DATABASE_URL is set in this shell; open a new terminal");
req("dotenv").config({ path: ".env", quiet: true });
const url = process.env.MIGRATION_DATABASE_URL;
const u = new URL(url);
if (u.pathname !== "/hr_recruitment" || decodeURIComponent(u.username) !== "hr_app") stop("expected hr_app on hr_recruitment");

let bad = 0;
const line = (ok, text) => { if (!ok) bad++; console.log((ok ? "PASS  " : "FAIL  ") + text); };
const info = (text) => console.log("INFO  " + text);

(async () => {
  const c = new Client({ connectionString: url, options: "-c TimeZone=UTC" });
  await c.connect();
  const q = async (sql, p = []) => (await c.query(sql, p)).rows;
  try {
    await c.query("BEGIN READ ONLY");
    line((await q("SELECT current_database() d"))[0].d === "hr_recruitment", "connected to hr_recruitment as hr_app, read-only transaction");

    // ---- migration history ----
    const dir = path.join(process.cwd(), "prisma", "migrations");
    const local = fs.readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort();
    const rows = await q(`SELECT migration_name, checksum, finished_at IS NOT NULL AS done, rolled_back_at IS NOT NULL AS rolled_back FROM _prisma_migrations ORDER BY started_at`);
    const applied = rows.filter((r) => r.done && !r.rolled_back);
    const failed = rows.filter((r) => !r.done && !r.rolled_back);
    line(failed.length === 0, `no failed migration in the history${failed.length ? ": " + failed.map((r) => r.migration_name).join(", ") : ""}`);
    let mismatched = 0;
    for (const r of applied) {
      const f = path.join(dir, r.migration_name, "migration.sql");
      if (!fs.existsSync(f)) { mismatched++; console.log(`FAIL  applied migration has no file here: ${r.migration_name}`); continue; }
      const sum = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      if (sum !== r.checksum) { mismatched++; console.log(`FAIL  file differs from what was applied: ${r.migration_name}`); }
    }
    line(mismatched === 0, `${applied.length} applied migration(s) match their files byte for byte`);
    info(`last applied: ${applied.length ? applied[applied.length - 1].migration_name : "none"}`);
    const pending = local.filter((m) => !applied.some((r) => r.migration_name === m));
    line(JSON.stringify(pending) === JSON.stringify(EXPECTED_PENDING), `pending migrations are exactly the ${EXPECTED_PENDING.length} expected ones${JSON.stringify(pending) === JSON.stringify(EXPECTED_PENDING) ? "" : ": " + pending.join(", ")}`);
    for (const m of EXPECTED_PENDING) {
      const f = path.join(dir, m, "migration.sql");
      if (fs.existsSync(f)) info(`${m}  sha256 ${crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 16)}...`);
    }

    // ---- nothing of the release is there yet, and nothing would stop it ----
    for (const r of await preChecks(q)) { if (r.ok === null) info(r.text); else line(r.ok, r.text); }

    // ---- the scheduled job's account ----
    const [role] = await q(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolcanlogin,
        (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of,
        has_database_privilege(r.oid, 'hr_recruitment', 'CONNECT') AS can_connect
      FROM pg_roles r WHERE r.rolname = 'hr_maintenance'`);
    line(Boolean(role), "the hr_maintenance account exists (the release grants it two more housekeeping functions)");
    if (role) {
      const plain = role.rolcanlogin && !role.rolsuper && !role.rolbypassrls && !role.rolcreaterole && !role.rolcreatedb && !role.rolreplication && !role.rolinherit && role.member_of === 0;
      line(plain, "hr_maintenance is a plain restricted login (no superuser, no RLS bypass, no create role/database, no replication, NOINHERIT, member of no other role)");
      line(role.can_connect, "hr_maintenance may connect to hr_recruitment");
    }
    // ---- the job's settings ----
    const read = (f) => (fs.existsSync(f) ? req("dotenv").parse(fs.readFileSync(f)) : null);
    const shared = read(path.join(process.cwd(), ".env")) || {};
    line(shared.MAINTENANCE_DATABASE_URL === undefined, ".env does not hold MAINTENANCE_DATABASE_URL (the web app reads .env)");
    const own = read(path.join(process.cwd(), ".env.maintenance"));
    let jobUrl = null;
    try { jobUrl = own && own.MAINTENANCE_DATABASE_URL ? new URL(own.MAINTENANCE_DATABASE_URL) : null; } catch { jobUrl = null; }
    line(Boolean(jobUrl) && decodeURIComponent(jobUrl.username) === "hr_maintenance" && jobUrl.pathname === "/hr_recruitment",
      `.env.maintenance sets MAINTENANCE_DATABASE_URL for hr_maintenance on hr_recruitment${own ? "" : " (file missing)"}`);

    // ---- is the app connected? ----
    const conns = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'hr_recruitment' AND usename = 'hr_runtime'`);
    info(`app connections (hr_runtime) right now: ${conns[0].n}${conns[0].n ? " - stop the app before migrating" : ""}`);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }

  // ---- newest backup ----
  const bdir = process.env.HR_BACKUP_DIR || path.join(os.homedir(), "hr-recruitment-backups");
  const dumps = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter((f) => f.endsWith(".dump")).map((f) => ({ f, t: fs.statSync(path.join(bdir, f)).mtime })).sort((a, b) => b.t - a.t) : [];
  info(`newest backup: ${dumps.length ? `${dumps[0].f} (${dumps[0].t.toISOString()})` : "none"}`);

  console.log(bad ? `\n${bad} CHECK(S) FAILED - do not migrate` : "\nAll checks passed. Nothing was changed.");
  process.exitCode = bad ? 1 : 0;
})().catch((e) => { console.error("FAILED: " + String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "<url>")); process.exit(1); });
