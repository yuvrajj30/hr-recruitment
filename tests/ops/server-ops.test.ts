// The server's operations scripts: finding the PostgreSQL tools on either system, file backups that do not store an
// unchanged file twice, and the daily housekeeping runner used on Linux. No database is touched.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "cafeos-ops-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("findPgTool", () => {
  const { findPgTool } = require("../../scripts/ops/pg-tools.cjs");
  const present = (...files: string[]) => (f: string) => files.includes(f);

  it("takes the newest version on Linux", () => {
    const found = findPgTool("pg_dump", {
      platform: "linux",
      env: {},
      list: () => ["9", "17", "16"],
      exists: present("/usr/lib/postgresql/16/bin/pg_dump", "/usr/lib/postgresql/17/bin/pg_dump"),
    });
    expect(found).toBe("/usr/lib/postgresql/17/bin/pg_dump");
  });

  it("keeps the Windows location and .exe", () => {
    const exe = "C:\\Program Files\\PostgreSQL\\17\\bin\\pg_restore.exe";
    expect(findPgTool("pg_restore", { platform: "win32", env: {}, list: () => ["17"], exists: present(exe) })).toBe(exe);
  });

  it("obeys PG_BIN_DIR", () => {
    const found = findPgTool("pg_dump", { platform: "linux", env: { PG_BIN_DIR: "/opt/pg/bin" }, list: () => [], exists: present("/opt/pg/bin/pg_dump") });
    expect(found).toBe("/opt/pg/bin/pg_dump");
  });

  it("says where it looked when the tool is missing", () => {
    expect(() => findPgTool("pg_dump", { platform: "linux", env: {}, list: () => [], exists: () => false })).toThrow("/usr/lib/postgresql");
  });
});

describe("storage-backup.cjs", () => {
  const script = path.resolve("scripts/ops/storage-backup.cjs");
  const run = (source: string, backups: string) =>
    spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, FILE_STORAGE_DIR: source, HR_BACKUP_DIR: backups } });
  const folders = (backups: string) => readdirSync(backups).filter((n) => n.startsWith("storage-private-")).sort();
  // Folder names have one-second resolution.
  const nextSecond = () => new Promise((r) => setTimeout(r, 1100));

  it("links an unchanged file to the previous backup and copies a changed one", async () => {
    const source = path.join(tmp, "private");
    const backups = path.join(tmp, "backups");
    mkdirSync(path.join(source, "resumes"), { recursive: true });
    writeFileSync(path.join(source, "resumes", "same.pdf"), "unchanged");
    writeFileSync(path.join(source, "resumes", "changed.pdf"), "first");

    expect(run(source, backups).status).toBe(0);
    await nextSecond();
    writeFileSync(path.join(source, "resumes", "changed.pdf"), "second");
    const second = run(source, backups);
    expect(second.stdout).toContain("VERIFIED");
    expect(second.status).toBe(0);

    const [a, b] = folders(backups);
    const file = (folder: string, name: string) => path.join(backups, folder, "private", "resumes", name);
    expect(statSync(file(b, "same.pdf")).ino).toBe(statSync(file(a, "same.pdf")).ino);
    expect(statSync(file(b, "changed.pdf")).ino).not.toBe(statSync(file(a, "changed.pdf")).ino);
    expect(readFileSync(file(a, "changed.pdf"), "utf8")).toBe("first");
    expect(readFileSync(file(b, "changed.pdf"), "utf8")).toBe("second");

    // Expiring the older backup leaves the newer one whole.
    rmSync(path.join(backups, a), { recursive: true });
    expect(readFileSync(file(b, "same.pdf"), "utf8")).toBe("unchanged");
  });

  it("copies afresh when the previous copy was damaged", async () => {
    const source = path.join(tmp, "private");
    const backups = path.join(tmp, "backups");
    mkdirSync(path.join(source, "resumes"), { recursive: true });
    writeFileSync(path.join(source, "resumes", "cv.pdf"), "good");
    expect(run(source, backups).status).toBe(0);
    const [a] = folders(backups);
    writeFileSync(path.join(backups, a, "private", "resumes", "cv.pdf"), "rot!");
    await nextSecond();

    expect(run(source, backups).status).toBe(0);
    const b = folders(backups)[1];
    expect(readFileSync(path.join(backups, b, "private", "resumes", "cv.pdf"), "utf8")).toBe("good");
  });
});

describe("run-job.cjs", () => {
  const { runJob } = require("../../scripts/ops/run-job.cjs");
  type Call = { cmd: string; args: string[]; env: Record<string, string | undefined> };
  const now = new Date("2026-12-08T04:30:00Z");

  function harness(options: { fail?: string[]; env?: Record<string, string>; output?: string } = {}) {
    const calls: Call[] = [];
    const pings: string[] = [];
    const logDir = path.join(tmp, "logs");
    const backupDir = path.join(tmp, "backups");
    mkdirSync(path.join(backupDir, "storage-private-20261208T043000"), { recursive: true });
    writeFileSync(path.join(backupDir, "storage-private-20261208T043000", "manifest.json.sha256"), "x");
    writeFileSync(path.join(backupDir, "hr_recruitment-daily-20261208T043000.dump"), "x");
    writeFileSync(path.join(backupDir, "hr_recruitment-daily-20261208T043000.dump.sha256"), "x");
    const nameOf = (c: Call) => (c.cmd === "npm" ? c.args[1] : `${c.cmd} ${c.args[0]}`);
    const deps = {
      env: { HR_BACKUP_DIR: backupDir, FILE_STORAGE_DIR: path.join(tmp, "private"), ...options.env },
      logDir,
      now,
      run: (cmd: string, args: string[], env: Call["env"]) => {
        const call = { cmd, args, env };
        calls.push(call);
        return { status: options.fail?.includes(nameOf(call)) ? 1 : 0, output: options.output ?? "done" };
      },
      ping: async (url: string) => {
        pings.push(url);
      },
    };
    return { deps, calls, pings, logDir, backupDir, ran: () => calls.map(nameOf) };
  }

  const offsite = { HR_RESTIC_REPOSITORY: "s3:example/cafeos" };

  it("runs the daily steps in order, then copies today's backup off the server", async () => {
    const h = harness({ env: offsite });
    const result = await runJob("daily", h.deps);
    expect(result.ok).toBe(true);
    expect(h.ran()).toEqual(["privacy:retention", "backup:daily", "backup:expiry", "backup:status", "health:check", "restic backup", "restic forget"]);
    const upload = h.calls[5].args;
    expect(upload).toContain(path.join(h.backupDir, "hr_recruitment-daily-20261208T043000.dump"));
    expect(upload).toContain(path.join(h.backupDir, "storage-private-20261208T043000"));
    expect(upload).not.toContain(h.backupDir);
    expect(h.calls[6].args).toEqual(expect.arrayContaining(["--group-by", "", "--tag", "cafeos", "--keep-within", "29d", "--prune"]));
  });

  it("hands a Google Drive destination to restic unchanged, with the rclone settings", async () => {
    const drive = {
      HR_RESTIC_REPOSITORY: "rclone:cafeosdrive:cafeos-backups",
      RCLONE_CONFIG_CAFEOSDRIVE_TYPE: "drive",
      RCLONE_CONFIG_CAFEOSDRIVE_USE_TRASH: "false",
    };
    const h = harness({ env: drive });
    expect((await runJob("daily", h.deps)).ok).toBe(true);
    for (const call of h.calls.slice(5)) {
      expect(call.args).toEqual(expect.arrayContaining(["--repo", "rclone:cafeosdrive:cafeos-backups"]));
      expect(call.env).toMatchObject({ RCLONE_CONFIG_CAFEOSDRIVE_TYPE: "drive", RCLONE_CONFIG_CAFEOSDRIVE_USE_TRASH: "false" });
    }
  });

  it("runs the later steps when an earlier one fails, and reports the failure", async () => {
    const h = harness({ fail: ["privacy:retention"], env: offsite });
    const result = await runJob("daily", h.deps);
    expect(result.ok).toBe(false);
    expect(h.ran()).toContain("backup:status");
    expect(h.ran()).toContain("restic backup");
    expect(readFileSync(path.join(h.logDir, "STATUS-daily.txt"), "utf8")).toMatch(/^FAILED .*retention \(exit 1\)/);
  });

  it("does not copy off the server when the backups are not fresh", async () => {
    const h = harness({ fail: ["backup:status"], env: offsite });
    await runJob("daily", h.deps);
    expect(h.ran()).not.toContain("restic backup");
  });

  it("does not expire off-server copies when today's upload failed", async () => {
    const h = harness({ fail: ["restic backup"], env: offsite });
    expect((await runJob("daily", h.deps)).ok).toBe(false);
    expect(h.ran()).not.toContain("restic forget");
  });

  it("counts a missing off-server copy as a failure", async () => {
    const h = harness();
    expect((await runJob("daily", h.deps)).ok).toBe(false);
    expect(h.ran()).not.toContain("restic backup");
    expect(readFileSync(path.join(h.logDir, "STATUS-daily.txt"), "utf8")).toContain("off-server copy (not set up)");
  });

  it("gives every step the same backup folder, also when none was set", async () => {
    const h = harness({ env: offsite });
    await runJob("daily", { ...h.deps, env: { ...offsite, FILE_STORAGE_DIR: "x" } });
    const folders = new Set(h.calls.map((c) => c.env.HR_BACKUP_DIR));
    expect([...folders]).toEqual([path.join(os.homedir(), "hr-recruitment-backups")]);
  });

  it("does not remove anyone when the file folder is not stated", async () => {
    const h = harness({ env: { ...offsite, FILE_STORAGE_DIR: "" } });
    expect((await runJob("daily", h.deps)).ok).toBe(false);
    expect(h.ran()).not.toContain("privacy:retention");
    expect(h.ran()).toContain("backup:daily");
    expect(readFileSync(path.join(h.logDir, "STATUS-daily.txt"), "utf8")).toContain("retention (FILE_STORAGE_DIR not set)");
  });

  it("never logs a connection address and never passes the owner connection down", async () => {
    const h = harness({ output: "could not reach postgresql://hr_app:secret@localhost/hr_recruitment", env: { MIGRATION_DATABASE_URL: "postgresql://x" } });
    await runJob("daily", h.deps);
    const log = readFileSync(path.join(h.logDir, "retention-2026-12.log"), "utf8");
    expect(log).toContain("<url>");
    expect(log).not.toContain("secret");
    expect(h.calls.every((c) => c.env.MIGRATION_DATABASE_URL === undefined)).toBe(true);
  });

  it("keeps reporting a failed daily run until one succeeds", async () => {
    const h = harness({ fail: ["backup:daily"] });
    await runJob("daily", h.deps);
    const check = harness();
    expect((await runJob("check", check.deps)).ok).toBe(false); // the backups are fine now, the daily run was not
    expect(check.ran()).toEqual(["backup:status"]);
  });

  it("pings the monitor only for the daily job, with /fail on failure", async () => {
    const env = { ...offsite, HR_ALERT_PING_URL: "https://monitor.example/abc" };
    const good = harness({ env });
    await runJob("daily", good.deps);
    expect(good.pings).toEqual(["https://monitor.example/abc"]);
    const check = harness({ env });
    await runJob("check", check.deps);
    expect(check.pings).toEqual([]);
    const bad = harness({ env, fail: ["backup:daily"] });
    await runJob("daily", bad.deps);
    expect(bad.pings).toEqual(["https://monitor.example/abc/fail"]);
  });

  it("fails, and still tells the monitor, when the app does not answer", async () => {
    const h = harness({ fail: ["health:check"], env: { ...offsite, HR_ALERT_PING_URL: "https://monitor.example/abc" } });
    expect((await runJob("daily", h.deps)).status).toContain("health (exit 1)");
    expect(h.ran()).toContain("restic backup"); // the backups are fine: they are still copied
    expect(h.pings).toEqual(["https://monitor.example/abc/fail"]);
  });

  it("still runs every step and reports when the log folder cannot be written (a full disk)", async () => {
    const h = harness({ env: { ...offsite, HR_ALERT_PING_URL: "https://monitor.example/abc" } });
    writeFileSync(path.join(tmp, "logs"), "a file where the folder should be");
    const r = await runJob("daily", h.deps);
    expect(r.ok).toBe(false);
    expect(r.status).toContain("log folder (cannot be written)");
    expect(h.ran()).toContain("restic backup");
    expect(h.pings).toEqual(["https://monitor.example/abc/fail"]);
  });

  it("refuses an unknown job", async () => {
    await expect(runJob("wipe", harness().deps)).rejects.toThrow("unknown job");
    expect(existsSync(path.join(tmp, "logs", "STATUS-wipe.txt"))).toBe(false);
  });
});

describe("the backup folder", () => {
  const { MARKER, backupTime, newestVerified, prepareBackupFolder } = require("../../scripts/ops/backup-folder.cjs");
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  // A verified pair. `content` other than "data" makes a dump that no longer matches its checksum.
  const pair = (stamp: string, content = "data") => {
    writeFileSync(path.join(tmp, `hr_recruitment-daily-${stamp}.dump`), content);
    writeFileSync(path.join(tmp, `hr_recruitment-daily-${stamp}.dump.sha256`), `${sha("data")}  x\n`);
    const dir = path.join(tmp, `storage-private-${stamp}`);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "manifest.json"), "{}");
    writeFileSync(path.join(dir, "manifest.json.sha256"), `${sha("{}")}  manifest.json\n`);
  };
  const node = (...args: string[]) => spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, HR_BACKUP_DIR: tmp } });
  const status = () => node(path.resolve("scripts/ops/backup-status.cjs"));
  const expire = () => node(path.resolve("node_modules/tsx/dist/cli.mjs"), path.resolve("scripts/backup-expiry.ts"), "--apply");

  it("takes a backup's age from its name, and from the file only without one", () => {
    const at = Date.parse("2026-12-08T04:30:00Z");
    for (const name of ["hr_recruitment-daily-20261208T043000.dump", "hr_recruitment-daily-20261208T043000.dump.sha256", "storage-private-20261208T043000"]) {
      expect(backupTime(name, 5), name).toBe(at);
    }
    expect(backupTime("hr-before-m2.dump", 5)).toBe(5);
    expect(backupTime("storage-private-20261399T996099", 5)).toBe(5);
  });

  it("does not take an old backup copied here today for a fresh one", () => {
    const old = hoursAgo(50);
    pair(old); // the files themselves are new
    const r = status();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/STALE {2}newest database backup/);
    expect(newestVerified(tmp).dump.name).toContain(old);
  });

  it("reports a damaged backup", () => {
    pair(hoursAgo(2));
    expect(status().status).toBe(0);
    pair(hoursAgo(1), "rotten");
    const r = status();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/DAMAGED {2}the newest database backup/);
  });

  it("expires by the time in the name, and only in a folder that carries the marker", () => {
    const fresh = hoursAgo(2);
    pair(hoursAgo(24 * 40));
    pair(fresh);
    expect(expire().status).toBe(2);
    expect(readdirSync(tmp)).toHaveLength(6);
    prepareBackupFolder(tmp);
    expect(expire().status).toBe(0);
    const left = readdirSync(tmp).filter((n) => n !== MARKER);
    expect(left).toHaveLength(3);
    expect(left.every((n) => n.includes(fresh))).toBe(true);
  });

  it("is never another program's folder", () => {
    writeFileSync(path.join(tmp, "somebody-else.dump"), "x");
    expect(() => prepareBackupFolder(tmp)).toThrow("folder of its own");
    expect(existsSync(path.join(tmp, MARKER))).toBe(false);
  });
});

describe("the server's files", () => {
  const text = (name: string) => readFileSync(path.resolve("deploy/linux", name), "utf8");

  it("keep link tokens out of the web server's log", () => {
    const [, pattern, replacement] = /request>uri regexp (\S+) (\S+)/.exec(text("Caddyfile"))!;
    const logged = (uri: string) => uri.replace(new RegExp(pattern, "g"), replacement);
    for (const uri of ["/f/SECRET", "/f/SECRET?x=1", "/invite/SECRET", "/login?next=%2Finvite%2FSECRET&a=b", "/login?next=/invite/SECRET"]) {
      expect(logged(uri), uri).not.toContain("SECRET");
    }
    expect(logged("/forms/123")).toBe("/forms/123");
  });

  it("report a cut-off job to the monitor, also when its address ends in a slash", () => {
    const command = /^ExecStart=.*$/m.exec(text("cafeos-alert.service"))![0];
    expect(command).toContain('"$${HR_ALERT_PING_URL%%/}/fail"');
    expect(text("cafeos-housekeeping.service")).toContain("OnFailure=cafeos-alert.service");
  });

  it("give the app and the daily job the same file folder", () => {
    const folder = (name: string) => /^Environment=FILE_STORAGE_DIR=(.+)$/m.exec(text(name))?.[1];
    expect(folder("cafeos.service")).toBe("/srv/cafeos/storage/private");
    expect(folder("cafeos-housekeeping.service")).toBe(folder("cafeos.service"));
  });
});
