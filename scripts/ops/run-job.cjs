// CafeOS housekeeping on a Linux server (the Windows PC uses run-scheduled-job.ps1). Run from the project folder:
//   node scripts/ops/run-job.cjs daily     what the systemd timer runs
//   node scripts/ops/run-job.cjs check     only the backup freshness check
// daily runs, one after the other (a failed step does not stop the next):
//   1. npm run privacy:retention          people due for removal are removed before the backup is taken
//   2. npm run backup:daily               database and file backup, each verified
//   3. npm run backup:expiry -- --apply   local backups older than 30 days
//   4. npm run backup:status              the newest verified backups are fresh
//   5. npm run health:check               the app answers, and the disks have room
//   6. restic backup + restic forget      TODAY's backup only is copied off the server, and off-server copies older
//                                         than 29 days are removed. Runs only when step 4 passed.
// A missing off-server destination counts as a failure, and so does a missing FILE_STORAGE_DIR (retention is skipped).
// Only today's pair is uploaded, never the whole backup folder: otherwise an off-server snapshot would still hold a
// removed candidate for up to 60 days, longer than the privacy notice promises.
// The off-server copies are expired as ONE group, so those of a replaced server expire too.
// Settings (environment):
//   FILE_STORAGE_DIR      the app's file folder (required)
//   HR_HEALTH_URL         the app's own health address (the service file sets it to this machine's, not the public one)
//   HR_BACKUP_DIR         local backup folder (default ~/hr-recruitment-backups)
//   HR_LOG_DIR            logs and STATUS-*.txt (default ~/hr-recruitment-logs)
//   HR_RESTIC_REPOSITORY  off-server destination; restic also needs RESTIC_PASSWORD_FILE and the provider's keys
//   HR_ALERT_PING_URL     optional monitor address, called after the daily job (".../fail" appended on failure).
//                         A monitor that expects a daily call also notices a job that never ran. Nothing is sent.
// Logs hold only counts and backup file names; connection addresses are removed.
"use strict";
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { backupFolder, newestVerified } = require("./backup-folder.cjs");

const JOBS = ["daily", "check"];
const NPM_STEPS = {
  retention: ["run", "privacy:retention"],
  backup: ["run", "backup:daily"],
  "backup-expiry": ["run", "backup:expiry", "--", "--apply"],
  check: ["run", "backup:status"],
  health: ["run", "health:check"],
};

const redact = (text) => String(text).replace(/postgres(ql)?:\/\/\S+/g, "<url>");

// The newest verified database dump and file backup, chosen as backup-status.cjs chooses them.
function newestPair(dir) {
  const { dump, files } = newestVerified(dir);
  return dump && files ? [path.join(dir, dump.name), path.join(dir, dump.name + ".sha256"), path.join(dir, files.name)] : null;
}

function runCommand(cmd, args, env) {
  const r = cp.spawnSync(cmd, args, { env, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.error) return { status: 1, output: `the step could not be started: ${r.error.code || r.error.name}` };
  return { status: r.status ?? 1, output: (r.stdout || "") + (r.stderr || "") };
}

async function pingMonitor(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`status ${res.status}`);
}

async function runJob(job, deps = {}) {
  if (!JOBS.includes(job)) throw new Error(`unknown job "${job}" (use ${JOBS.join(" or ")})`);
  const env = { ...(deps.env ?? process.env) };
  // db-backup.cjs refuses to run with this already set: the job must use the value in .env.
  delete env.MIGRATION_DATABASE_URL;
  const now = deps.now ?? new Date();
  const run = deps.run ?? runCommand;
  const ping = deps.ping ?? pingMonitor;
  const logDir = deps.logDir ?? (env.HR_LOG_DIR?.trim() || path.join(os.homedir(), "hr-recruitment-logs"));
  const backupDir = backupFolder(env);
  // The backup scripts also read settings files and the expiry and status checks do not: give every step the same one.
  env.HR_BACKUP_DIR = backupDir;
  // A full or read-only disk must not stop the job, nor the report of it: what cannot be written is a failure that the
  // exit code and the monitor still carry.
  let unwritable = false;
  const write = (fn) => { try { fn(); } catch { unwritable = true; } };
  write(() => fs.mkdirSync(logDir, { recursive: true }));
  const when = now.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const results = [];

  const log = (name, code, output) => {
    const lines = redact(output).split(/\r?\n/).filter((l) => l && !/^\s*>/.test(l));
    write(() => fs.appendFileSync(path.join(logDir, `${name}-${now.toISOString().slice(0, 7)}.log`), `[${when}] ${name} exit=${code}\n` + lines.map((l) => `    ${l}\n`).join("")));
  };
  const step = (name, cmd, args) => {
    const { status, output } = run(cmd, args, env);
    log(name, status, output);
    results.push({ name, code: status });
    return status === 0;
  };

  const fail = (name, why) => {
    results.push({ name, code: 1, why });
    log(name, 1, why);
  };
  if (job === "daily") {
    // Removing people deletes their files. Without the folder stated, the job could look in a different one from the
    // app and record files as removed that are still there.
    if (env.FILE_STORAGE_DIR?.trim()) step("retention", "npm", NPM_STEPS.retention);
    else fail("retention", "FILE_STORAGE_DIR not set");
    for (const name of ["backup", "backup-expiry"]) step(name, "npm", NPM_STEPS[name]);
    const fresh = step("check", "npm", NPM_STEPS.check);
    step("health", "npm", NPM_STEPS.health);
    const repo = env.HR_RESTIC_REPOSITORY?.trim();
    if (!repo) fail("off-server copy", "not set up");
    else if (!fresh) fail("off-server copy", "skipped: backups are not fresh");
    else {
      const pair = newestPair(backupDir);
      if (!pair) {
        fail("off-server copy", "no verified backup pair found");
      } else if (step("offsite", "restic", ["backup", "--repo", repo, "--tag", "cafeos", ...pair])) {
        step("offsite-expiry", "restic", ["forget", "--repo", repo, "--group-by", "", "--tag", "cafeos", "--keep-within", "29d", "--prune"]);
      }
    }
  } else {
    step("check", "npm", NPM_STEPS.check);
    // A failed daily run stays reported until a daily run succeeds.
    const last = path.join(logDir, "STATUS-daily.txt");
    if (fs.existsSync(last) && fs.readFileSync(last, "utf8").startsWith("FAILED")) results.push({ name: "last daily run", code: 1 });
  }

  if (unwritable) results.push({ name: "log folder", code: 1, why: "cannot be written" });
  let failed = results.filter((r) => r.code !== 0);
  let ok = failed.length === 0;
  const line = () => (ok ? `OK ${when} (${job}): ${results.map((r) => r.name).join(", ")}` : `FAILED ${when} (${job}): ${failed.map((r) => `${r.name} (${r.why ?? `exit ${r.code}`})`).join(", ")}`);
  write(() => fs.writeFileSync(path.join(logDir, `STATUS-${job}.txt`), line() + "\n"));
  if (unwritable && ok) {
    failed = [{ name: "log folder", code: 1, why: "cannot be written" }];
    ok = false;
  }
  const status = line();

  const monitor = env.HR_ALERT_PING_URL?.trim();
  if (job === "daily" && monitor) {
    try {
      await ping(ok ? monitor : monitor.replace(/\/$/, "") + "/fail");
    } catch (error) {
      log("monitor", 1, `could not reach the monitor (${error?.name || "error"})`);
    }
  }
  return { ok, status };
}

module.exports = { runJob, newestPair };

if (require.main === module) {
  runJob(process.argv[2]).then(
    (r) => {
      console.log(r.status);
      process.exit(r.ok ? 0 : 1);
    },
    (error) => {
      console.error("STOPPED: " + redact(error.message));
      process.exit(2);
    },
  );
}
