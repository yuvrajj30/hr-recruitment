// What the backup scripts agree on about the backup folder (HR_BACKUP_DIR, or ~/hr-recruitment-backups).
//   - The age of a backup is the UTC time in its name (hr_recruitment-daily-20261208T043000.dump), not the time of the
//     file, which changes when backups are copied to another machine. Names without a time fall back to the file's.
//   - A verified backup is a .dump with its .sha256, or a storage-private-* folder with manifest.json.sha256.
//   - Backups are deleted only from a folder that carries the marker file, so a wrong HR_BACKUP_DIR can never make the
//     expiry job delete another program's files.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const MARKER = ".cafeos-backups";
const OURS = /^(hr_recruitment-.*\.dump(\..*)?|storage-private-.*)$/;

const backupFolder = (env = process.env) => env.HR_BACKUP_DIR?.trim() || path.join(os.homedir(), "hr-recruitment-backups");

// Milliseconds since 1970 of the time in the name, or the given file time.
function backupTime(name, mtimeMs) {
  const m = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?=\.|$)/.exec(name);
  const t = m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN;
  return Number.isNaN(t) ? mtimeMs : t;
}

const hasMarker = (dir) => fs.existsSync(path.join(dir, MARKER));

// Makes the folder and marks it as ours. Refuses a folder that holds only other things.
function prepareBackupFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (hasMarker(dir)) return;
  const names = fs.readdirSync(dir);
  if (names.length && !names.some((n) => OURS.test(n))) throw new Error(`${dir} holds other files and no CafeOS backup: give HR_BACKUP_DIR a folder of its own`);
  fs.writeFileSync(path.join(dir, MARKER), "CafeOS backups. Old backups in this folder are deleted automatically.\n");
}

// The newest verified dump and file backup: { name, time } or null.
function newestVerified(dir) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const newest = (list) => list.map((name) => ({ name, time: backupTime(name, fs.statSync(path.join(dir, name)).mtimeMs) }))
    .sort((a, b) => b.time - a.time || b.name.localeCompare(a.name))[0] ?? null;
  return {
    dump: newest(names.filter((n) => n.endsWith(".dump") && names.includes(n + ".sha256"))),
    files: newest(names.filter((n) => /^storage-private-[0-9A-Za-z]+$/.test(n) && fs.existsSync(path.join(dir, n, "manifest.json.sha256")))),
  };
}

// Does the file still match the checksum written next to it? Read in pieces: a dump may be large.
function checksumMatches(file) {
  try {
    const wanted = fs.readFileSync(file + ".sha256", "utf8").trim().split(/\s+/)[0].toLowerCase();
    const hash = crypto.createHash("sha256");
    const fd = fs.openSync(file, "r");
    try {
      const piece = Buffer.alloc(1 << 20);
      for (let n; (n = fs.readSync(fd, piece, 0, piece.length, null)) > 0; ) hash.update(piece.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex") === wanted;
  } catch {
    return false;
  }
}

module.exports = { MARKER, backupFolder, backupTime, hasMarker, prepareBackupFolder, newestVerified, checksumMatches };
