// /api/health's database check against the TEST database, as the restricted runtime account in the public context
// (the least the app has): it must answer, report the session time zone, and change nothing.
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "@/lib/db";
import { publicApplyDb } from "@/lib/db-context";
import { runHealthChecks, sessionTimeZoneOf } from "@/lib/ops/health";

const runtimeUrl = process.env.TEST_RUNTIME_URL;
const enabled = Boolean(runtimeUrl && /_test\b/.test(new URL(runtimeUrl).pathname));

describe.skipIf(!enabled)("health check on the test database", () => {
  const utc = createDb(runtimeUrl!, { max: 1 });
  const legacy = createDb(runtimeUrl!, { max: 1, sessionTimeZone: null });
  afterAll(async () => {
    await utc.$disconnect();
    await legacy.$disconnect();
  });

  it("answers as hr_runtime in the public context and reads the session time zone", async () => {
    expect(await sessionTimeZoneOf(publicApplyDb(utc))).toBe("UTC");
    const r = await runHealthChecks({ sessionTimeZone: () => sessionTimeZoneOf(publicApplyDb(utc)), checkFileStore: async () => {}, requireUtc: true });
    expect(r).toMatchObject({ ok: true, problems: [] });
  });

  it("notices a connection that is not in UTC when UTC is required", async () => {
    const zone = await sessionTimeZoneOf(publicApplyDb(legacy));
    const r = await runHealthChecks({ sessionTimeZone: async () => zone, checkFileStore: async () => {}, requireUtc: true });
    if (zone === "UTC") expect(r.ok).toBe(true); // a server set to UTC cannot show the difference
    else expect(r).toMatchObject({ ok: false, problems: ["time_zone"] });
  });
});
