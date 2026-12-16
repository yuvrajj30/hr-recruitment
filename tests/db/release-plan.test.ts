// The release scripts are never run by tests (they accept only the real database). What they rely on is tested here: the
// list of migrations is complete, and the checks that follow a release pass on a database that has them all.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Check = { ok: boolean | null; text: string };
type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
const plan = createRequire(import.meta.url)("../../scripts/ops/release-plan.cjs") as {
  LAST_RELEASED: string;
  EXPECTED_PENDING: string[];
  preChecks: (q: Q) => Promise<Check[]>;
  postChecks: (q: Q) => Promise<Check[]>;
};
const root = path.join(__dirname, "..", "..");

describe("release plan", () => {
  it("lists every migration after the last release, in order", () => {
    const all = readdirSync(path.join(root, "prisma", "migrations")).filter((d) => /^\d{14}_/.test(d)).sort();
    expect(all).toContain(plan.LAST_RELEASED);
    expect(plan.EXPECTED_PENDING).toEqual(all.slice(all.indexOf(plan.LAST_RELEASED) + 1));
  });

  it("both release scripts take the list from the plan and still accept only the real database's owner", () => {
    for (const name of ["release-preflight.cjs", "release-migrate.cjs"]) {
      const text = readFileSync(path.join(root, "scripts", "ops", name), "utf8");
      expect(text, name).toContain(`require("./release-plan.cjs")`);
      expect(text, name).not.toMatch(/"\d{14}_/);
      expect(text, name).toContain(`u.pathname !== "/hr_recruitment"`);
    }
  });
});

const ownerUrl = process.env.TEST_OWNER_URL;
const enabled = Boolean(ownerUrl && /_test$/.test(new URL(ownerUrl).pathname));

describe.skipIf(!enabled)("release checks (test database)", () => {
  let c: Client;
  const q: Q = async (sql, params = []) => (await c.query(sql, params)).rows;
  beforeAll(async () => {
    c = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    await c.connect();
  });
  afterAll(async () => {
    await c?.end();
  });
  const readOnly = async (checks: (q: Q) => Promise<Check[]>) => {
    await c.query("BEGIN READ ONLY");
    try {
      return await checks(q);
    } finally {
      await c.query("ROLLBACK");
    }
  };

  it("every check after the release passes once all migrations are applied, without writing", async () => {
    const rows = await readOnly(plan.postChecks);
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.filter((r) => r.ok !== true)).toEqual([]);
  });

  it("the checks before the release notice a database that already has it, and write nothing", async () => {
    const rows = await readOnly(plan.preChecks);
    expect(rows.find((r) => /new tables exists yet/.test(r.text))?.ok).toBe(false);
    expect(rows.find((r) => /employee:read and employee:manage/.test(r.text))?.ok).toBe(true);
    expect(rows.find((r) => /two PAID payments/.test(r.text))?.ok).toBe(true);
    expect(rows.find((r) => /open invitation/.test(r.text))?.ok).toBeNull(); // information, not a pass or fail
  });
});
