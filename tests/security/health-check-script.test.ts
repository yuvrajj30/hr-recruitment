// scripts/ops/health-check.cjs (WP5): the scheduled job's check of the running app and of free disk space.
// Runs the script for real against a small local server; no database, no real settings (every setting is passed in).
import { spawn } from "child_process";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = path.resolve("scripts/ops/health-check.cjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cafeos-health-check-"));

let answer: { status: number; body: string } = { status: 200, body: '{"status":"ok"}' };
const server = http.createServer((req, res) => {
  if (req.url !== "/api/health") { res.writeHead(404); res.end(); return; }
  res.writeHead(answer.status, { "content-type": "application/json" });
  res.end(answer.body);
});
let base = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const childEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", FILE_STORAGE_DIR: dir, HR_BACKUP_DIR: dir, ...env };
    const child = spawn(process.execPath, [script, ...args], {
      cwd: dir, // no .env here, so only what is passed counts
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", (code: number | null) => resolve({ code, out }));
  });
}

describe("health-check.cjs", () => {
  it("passes when the app answers ok and the disks have room", async () => {
    answer = { status: 200, body: '{"status":"ok"}' };
    const r = await run([], { HR_HEALTH_URL: `${base}/api/health`, HR_DISK_MIN_FREE_PERCENT: "0", HR_DISK_MIN_FREE_MB: "0" });
    expect(r.out).toMatch(/^OK +app/m);
    expect(r.out).toMatch(/^OK +disk/m);
    expect(r.code).toBe(0);
  });

  it("fails when the app says it is unavailable", async () => {
    answer = { status: 503, body: '{"status":"unavailable"}' };
    const r = await run(["--only", "app"], { HR_HEALTH_URL: `${base}/api/health` });
    expect(r.out).toMatch(/^FAILED +app: HTTP 503/m);
    expect(r.code).toBe(1);
  });

  it("fails when the app answers 200 without saying ok", async () => {
    answer = { status: 200, body: "<html>sign in</html>" };
    const r = await run(["--only", "app"], { HR_HEALTH_URL: `${base}/api/health` });
    expect(r.out).toMatch(/^FAILED +app/m);
    expect(r.code).toBe(1);
  });

  it("fails when nothing answers, and never prints a password from the address", async () => {
    const r = await run(["--only", "app"], { HR_HEALTH_URL: "http://watcher:Secret-Pw-1@127.0.0.1:9/api/health" });
    expect(r.out).toMatch(/^FAILED +app: no answer/m);
    expect(r.out).not.toContain("Secret-Pw-1");
    expect(r.code).toBe(1);
  });

  it("fails when a disk has less free space than required", async () => {
    const r = await run(["--only", "disk"], { HR_DISK_MIN_FREE_PERCENT: "101" });
    expect(r.out).toMatch(/^FAILED +disk/m);
    expect(r.out).not.toMatch(/^OK +app|^FAILED +app/m); // --only disk does not ask the app
    expect(r.code).toBe(1);
  });

  it("refuses unknown options", async () => {
    const r = await run(["--only", "everything"]);
    expect(r.code).toBe(2);
  });
});
