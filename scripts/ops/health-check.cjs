// Health check for the scheduled job (Milestone 7, WP5). It changes nothing and reads no database.
//
//   node scripts/ops/health-check.cjs [--only app|disk]        (npm run health:check)
//
// app   asks the running app's /api/health. Fails unless it answers 200 with {"status":"ok"}: the app is down, the
//       database does not answer, the time zone is wrong, or the file folder is missing (the app logs which one).
// disk  free space where the project, the file store and the backups live. Fails below HR_DISK_MIN_FREE_PERCENT
//       (default 10) per cent or HR_DISK_MIN_FREE_MB (default 2048) megabytes free.
//
// Settings, from the environment or the project's .env files: HR_HEALTH_URL (default APP_ORIGIN + /api/health,
// otherwise http://127.0.0.1:3000/api/health), FILE_STORAGE_DIR, HR_BACKUP_DIR.
// Prints one line per check, OK or FAILED, and never a password: an address is printed without its user part.
// Exit 0: all OK. Exit 1: something FAILED. Exit 2: the check itself could not run.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const fail = (m) => { console.error("STOPPED: " + m); process.exit(2); };
const args = process.argv.slice(2);
let only = null;
if (args.length) {
  if (args.length !== 2 || args[0] !== "--only" || !["app", "disk"].includes(args[1])) fail("usage: health-check.cjs [--only app|disk]");
  only = args[1];
}

try {
  require("@next/env").loadEnvConfig(process.cwd(), false, { info: () => {}, error: () => {} });
} catch {
  // Without the project's packages only the environment counts.
}
const env = process.env;
const number = (name, fallback) => {
  const v = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
  if (!Number.isFinite(v) || v < 0) fail(`${name} must be a number of at least 0`);
  return v;
};

function shown(url) {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return "<not an address>";
  }
}

let failed = 0;
const report = (ok, what, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "OK    " : "FAILED"} ${what}: ${detail}`);
};

async function checkApp() {
  const origin = (env.APP_ORIGIN || "").replace(/\/+$/, "");
  const url = env.HR_HEALTH_URL || (origin ? origin + "/api/health" : "http://127.0.0.1:3000/api/health");
  try {
    const u = new URL(url);
    // fetch refuses addresses with a user part; send it as a header instead (for a monitor behind basic auth).
    const headers = {};
    if (u.username || u.password) {
      headers.authorization = "Basic " + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
      u.username = "";
      u.password = "";
    }
    const res = await fetch(u, { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const text = (await res.text()).slice(0, 200);
    let status = "";
    try { status = JSON.parse(text).status; } catch { /* not the health answer */ }
    report(res.status === 200 && status === "ok", "app", `HTTP ${res.status}${status ? ` (${status})` : ""} from ${shown(url)}`);
  } catch (e) {
    const cause = (e && e.cause && e.cause.code) || (e && e.name) || "error";
    report(false, "app", `no answer from ${shown(url)} (${cause})`);
  }
}

function checkDisk() {
  const minPercent = number("HR_DISK_MIN_FREE_PERCENT", 10);
  const minMb = number("HR_DISK_MIN_FREE_MB", 2048);
  const places = [
    ["project folder", process.cwd()],
    ["file store", env.FILE_STORAGE_DIR && env.FILE_STORAGE_DIR.trim() ? env.FILE_STORAGE_DIR.trim() : path.join(process.cwd(), "storage", "private")],
    ["backups", env.HR_BACKUP_DIR || path.join(os.homedir(), "hr-recruitment-backups")],
  ];
  for (const [label, place] of places) {
    // A folder that does not exist yet is measured on the disk it would be made on.
    let p = path.resolve(place);
    while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
    let s;
    try {
      s = fs.statfsSync(p);
    } catch (e) {
      report(false, `disk ${label}`, `cannot measure ${p} (${(e && e.code) || "error"})`);
      continue;
    }
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const percent = total > 0 ? (free / total) * 100 : 0;
    const mb = free / (1024 * 1024);
    const ok = percent >= minPercent && mb >= minMb;
    report(ok, `disk ${label}`, `${percent.toFixed(0)}% free (${(mb / 1024).toFixed(1)} GB) at ${p}${ok ? "" : `; needs ${minPercent}% and ${minMb} MB`}`);
  }
}

(async () => {
  if (only !== "disk") await checkApp();
  if (only !== "app") checkDisk();
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => fail((e && e.name) || "error"));
