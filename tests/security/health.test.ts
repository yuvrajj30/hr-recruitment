// The checks behind /api/health (WP5): which failures they notice, and that the answer reveals nothing.
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import { busyResponse, checkFolder, healthResponse, runHealthChecks } from "@/lib/ops/health";

const okDeps = {
  sessionTimeZone: async () => "UTC",
  checkFileStore: async () => {},
  requireUtc: true,
};

describe("runHealthChecks", () => {
  it("is ok when the database answers in UTC and the file store is usable", async () => {
    const r = await runHealthChecks(okDeps);
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
    await r.done;
  });

  it("reports the database when the query fails", async () => {
    const r = await runHealthChecks({ ...okDeps, sessionTimeZone: async () => { throw new Error("ECONNREFUSED 127.0.0.1:5432"); } });
    expect(r).toMatchObject({ ok: false, problems: ["database"] });
  });

  it("reports the database when it does not answer in time, and says when the query has really finished", async () => {
    let finish!: () => void;
    const hanging = new Promise<string>((resolve) => (finish = () => resolve("UTC")));
    const started = Date.now();
    const r = await runHealthChecks({ ...okDeps, sessionTimeZone: () => hanging, timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r).toMatchObject({ ok: false, problems: ["database"] });
    let done = false;
    void r.done.then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false); // the slow query still holds its place until it ends
    finish();
    await r.done;
    expect(done).toBe(true);
  });

  it("reports the time zone when UTC is required and the session uses another one", async () => {
    const r = await runHealthChecks({ ...okDeps, sessionTimeZone: async () => "Asia/Calcutta" });
    expect(r).toMatchObject({ ok: false, problems: ["time_zone"] });
  });

  it("accepts another time zone when UTC is not required", async () => {
    const r = await runHealthChecks({ ...okDeps, requireUtc: false, sessionTimeZone: async () => "Asia/Calcutta" });
    expect(r.ok).toBe(true);
  });

  it("reports the file store, and every problem at once", async () => {
    const r = await runHealthChecks({
      ...okDeps,
      sessionTimeZone: async () => { throw new Error("down"); },
      checkFileStore: async () => { throw new Error("ENOENT"); },
    });
    expect(r.ok).toBe(false);
    expect([...r.problems].sort()).toEqual(["database", "file_store"]);
  });
});

describe("checkFolder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cafeos-health-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("accepts a folder that exists and can be written", async () => {
    await expect(checkFolder(dir)).resolves.toBeUndefined();
  });
  it("refuses a folder that does not exist", async () => {
    await expect(checkFolder(path.join(dir, "missing"))).rejects.toThrow();
  });
  it("refuses a file in place of the folder", async () => {
    const file = path.join(dir, "not-a-folder");
    fs.writeFileSync(file, "x");
    await expect(checkFolder(file)).rejects.toThrow();
  });
});

describe("health answers", () => {
  it("says only ok, with no caching", async () => {
    const res = healthResponse({ ok: true, problems: [] });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"status":"ok"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("never names the problem to the caller", async () => {
    const res = healthResponse({ ok: false, problems: ["database", "time_zone", "file_store"] });
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"unavailable"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("turns extra callers away while two checks are running", async () => {
    const res = busyResponse();
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"busy"}');
    expect(res.headers.get("retry-after")).toBe("5");
  });
});
