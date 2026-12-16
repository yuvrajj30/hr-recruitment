// Are the backups fresh? Exits 1 (and says so) when the newest VERIFIED database backup (a .dump with its .sha256)
// or the newest VERIFIED file backup (a storage-private-* folder with manifest.json.sha256) is older than
// MAX_AGE_HOURS, missing, or no longer matches its checksum (for a file backup: its list of files). Run after the daily backup and at sign-in, so stopped or failing backups are noticed.
//   node scripts/ops/backup-status.cjs        (npm run backup:status)
"use strict";
const path = require("path");
const { backupFolder, checksumMatches, newestVerified } = require("./backup-folder.cjs");
const MAX_AGE_HOURS = 26;
const dir = backupFolder();
const { dump, files } = newestVerified(dir);
let stale = 0;
for (const [what, b, checked] of [["database backup", dump, dump?.name], ["file backup", files, files && path.join(files.name, "manifest.json")]]) {
  if (!b) { stale++; console.log(`STALE  no verified ${what} in ${dir}`); continue; }
  const hours = (Date.now() - b.time) / 3_600_000;
  const ok = hours <= MAX_AGE_HOURS;
  if (!ok) stale++;
  console.log(`${ok ? "OK   " : "STALE"}  newest ${what}: ${b.name} (${hours.toFixed(1)} hours old)`);
  if (!checksumMatches(path.join(dir, checked))) { stale++; console.log(`DAMAGED  the newest ${what} does not match its checksum: make a new backup now.`); }
  // Decided 21 Nov 2026: if backups stop, the last verified pair is kept past the 30-day promise; say so plainly.
  if (hours > 30 * 24) console.log(`PRIVACY  this ${what} is older than the 30 days promised in the privacy notice and is kept only because no newer backup exists. Fix the backups now.`);
}
process.exit(stale ? 1 : 0);
