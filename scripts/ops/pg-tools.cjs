// Where pg_dump and pg_restore are: PG_BIN_DIR if set, otherwise the newest installed version in the usual place
// (Windows: C:\Program Files\PostgreSQL\<version>\bin; Debian/Ubuntu: /usr/lib/postgresql/<version>/bin).
"use strict";
const fs = require("fs");
const path = require("path");

function findPgTool(name, { platform = process.platform, env = process.env, exists = fs.existsSync, list = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []) } = {}) {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const exe = win ? name + ".exe" : name;
  const given = env.PG_BIN_DIR?.trim();
  if (given) {
    const file = p.join(given, exe);
    if (exists(file)) return file;
    throw new Error(`${exe} not found in PG_BIN_DIR (${given})`);
  }
  const root = win ? "C:\\Program Files\\PostgreSQL" : "/usr/lib/postgresql";
  const versions = list(root).filter((d) => /^\d+$/.test(d)).sort((a, b) => b - a);
  for (const v of versions) {
    const file = p.join(root, v, "bin", exe);
    if (exists(file)) return file;
  }
  throw new Error(`${exe} not found under ${root} (set PG_BIN_DIR if PostgreSQL is installed elsewhere)`);
}

module.exports = { findPgTool };
