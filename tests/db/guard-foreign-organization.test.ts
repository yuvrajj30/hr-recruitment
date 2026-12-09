// Milestone 7 WP1: guard triggers must not answer questions about another organisation.
// A BEFORE trigger runs before the row-level-security check, so a guard that trusts the row's organization_id can
// tell a signed-in person of organisation A facts about organisation B through its error text.
// Against the DISPOSABLE test database only, as the app's restricted account through real session tokens.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "@/lib/db";
import { realRoleIds } from "./roles-helper";
import { pgSessionToken, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const rnd = () => randomBytes(4).toString("hex");
type K = "a" | "b";

describe.skipIf(!enabled)("guard triggers and a foreign organisation (test database)", { timeout: 60_000 }, () => {
  let owner: Db;
  let raw: Client;
  let rt: Client;
  const orgIds: string[] = [];
  const userIds: string[] = [];
  const w = {} as Record<K, { org: string; hr: string; outlet: string; closed: string; active: string; exited: string }>;

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 2 });
    raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    rt = new Client({ connectionString: runtimeUrl, options: "-c TimeZone=UTC" });
    await raw.connect();
    await rt.connect();
    const role = await realRoleIds(owner);
    for (const k of ["a", "b"] as const) {
      const hr = (await owner.user.create({ data: { email: `hr-${k}-${rnd()}@guard.example.test`, name: `hr ${k}` } })).id;
      userIds.push(hr);
      const org = await owner.organization.create({ data: { slug: `guard-${k}-${rnd()}${rnd()}`, name: `Guard ${k}`, ownerUserId: hr, timezone: "Asia/Kolkata" } });
      orgIds.push(org.id);
      await owner.organizationMember.create({ data: { organizationId: org.id, userId: hr, status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role.HR_MANAGER }] } } });
      const outlet = (await raw.query(`INSERT INTO outlets (organization_id, name, updated_at) VALUES ($1, 'Open outlet', now()) RETURNING id`, [org.id])).rows[0].id;
      const closed = (await raw.query(`INSERT INTO outlets (organization_id, name, is_active, updated_at) VALUES ($1, 'Closed outlet', false, now()) RETURNING id`, [org.id])).rows[0].id;
      const emp = async (name: string) => (await raw.query(`INSERT INTO employees (organization_id, employee_code, full_name, joined_on, outlet_id, updated_at)
        VALUES ($1, $2, $3, '2026-01-01', $4, now()) RETURNING id`, [org.id, `GD-${rnd()}`.toUpperCase(), name, outlet])).rows[0].id as string;
      const active = await emp("Active");
      const exited = await emp("Exited");
      await raw.query(`UPDATE employees SET status = 'EXITED', exited_on = '2026-06-30' WHERE id = $1`, [exited]);
      w[k] = { org: org.id, hr, outlet, closed, active, exited };
    }
  }, 60_000);

  afterAll(async () => {
    if (raw && orgIds.length) {
      await raw.query(`DELETE FROM shifts WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM employee_shift_patterns WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM employee_assignments WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM employees WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM outlets WHERE organization_id = ANY($1)`, [orgIds]);
      await owner.session.deleteMany({ where: { userId: { in: userIds } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await purgeTestAuditRows(owner, orgIds);
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner?.$disconnect();
    await raw?.end();
    await rt?.end();
  });

  // Runs one statement as organisation A's HR Manager and returns the error text (or "ok").
  async function asHrA(sql: string, params: unknown[]) {
    await rt.query("BEGIN");
    try {
      await rt.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [await pgSessionToken(raw, w.a.hr, w.a.org)]);
      await rt.query(sql, params);
      return "ok";
    } catch (e) {
      return (e as Error).message;
    } finally {
      await rt.query("ROLLBACK");
    }
  }
  const shift = (org: string, employee: string, outlet: string) =>
    asHrA(`INSERT INTO shifts (id, organization_id, employee_id, outlet_id, starts_at, ends_at, break_minutes, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '2 days', now() + interval '2 days 8 hours', 0, now())`, [org, employee, outlet]);
  const employee = (org: string, outlet: string, manager: string) =>
    asHrA(`INSERT INTO employees (organization_id, employee_code, full_name, joined_on, outlet_id, manager_id, updated_at)
           VALUES ($1, $2, 'Probe', '2026-01-01', $3, $4, now())`, [org, `GP-${rnd()}`.toUpperCase(), outlet, manager]);

  it("the same statements work inside the caller's own organisation", async () => {
    expect(await shift(w.a.org, w.a.active, w.a.outlet)).toBe("ok");
    expect(await shift(w.a.org, w.a.exited, w.a.outlet)).toMatch(/employee_not_active/);
    expect(await employee(w.a.org, w.a.outlet, w.a.active)).toBe("ok");
    expect(await employee(w.a.org, w.a.outlet, w.a.exited)).toMatch(/manager_not_active/);
  });

  it("a shift for another organisation is refused the same way whatever is true there", async () => {
    const b = w.b;
    const answers = [
      await shift(b.org, randomUUID(), b.outlet), // no such employee
      await shift(b.org, b.exited, b.outlet), // an employee who has left
      await shift(b.org, b.active, b.closed), // an outlet that is closed
      await shift(b.org, b.active, b.outlet), // everything valid
    ];
    expect(answers, answers.join(" | ")).toEqual(["not_found", "not_found", "not_found", "not_found"]);
  });

  it("an employee for another organisation is refused the same way whoever the manager is", async () => {
    const b = w.b;
    const answers = [
      await employee(b.org, b.outlet, randomUUID()), // no such manager
      await employee(b.org, b.outlet, b.exited), // a manager who has left
      await employee(b.org, b.outlet, b.active), // a valid manager
    ];
    expect(answers, answers.join(" | ")).toEqual(["not_found", "not_found", "not_found"]);
  });

  it("without a staff session, or in the careers mode, the app's account gets the same refusal", async () => {
    const b = w.b;
    const run = async (setup: [string, unknown[]] | null, sql: string, params: unknown[]) => {
      await rt.query("BEGIN");
      try {
        if (setup) await rt.query(setup[0], setup[1]);
        await rt.query(sql, params);
        return "ok";
      } catch (e) {
        return (e as Error).message;
      } finally {
        await rt.query("ROLLBACK");
      }
    };
    const insert = `INSERT INTO shifts (id, organization_id, employee_id, outlet_id, starts_at, ends_at, break_minutes, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '2 days', now() + interval '2 days 8 hours', 0, now())`;
    const careers: [string, unknown[]] = [`SELECT set_config('app.mode', 'public_apply', true), set_config('app.org_id', $1, true)`, [b.org]];
    for (const setup of [null, careers]) {
      expect(await run(setup, insert, [b.org, b.exited, b.outlet])).toBe("not_found");
      expect(await run(setup, insert, [b.org, b.active, b.outlet])).toBe("not_found");
    }
  });

  it("an employee cannot be moved to another organisation, and the refusal says nothing about it", async () => {
    const move = (org: string) => asHrA(`UPDATE employees SET organization_id = $1, status = 'EXITED', exited_on = '2026-12-01' WHERE id = $2`, [org, w.a.active]);
    expect(await move(w.b.org)).toBe("not_found");
    expect(await move(randomUUID())).toBe("not_found");
  });

  it("the owner account still passes the guards (the maintenance job is covered by the standard-shift tests)", async () => {
    await raw.query("BEGIN");
    try {
      await raw.query(`INSERT INTO shifts (id, organization_id, employee_id, outlet_id, starts_at, ends_at, break_minutes, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '3 days', now() + interval '3 days 8 hours', 0, now())`, [w.b.org, w.b.active, w.b.outlet]);
    } finally {
      await raw.query("ROLLBACK");
    }
  });

  it("the three guards are word for word their earlier definitions; the check is a separate trigger that fires first", async () => {
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const sources: [string, string][] = [
      ["guard_shift", "20261122000500_standard_shifts_fixes"],
      ["guard_employee_manager", "20261121010000_employee_management_fixes"],
      ["guard_employee_status", "20261123000100_leave_functions"],
    ];
    for (const [name, dir] of sources) {
      let live = (await raw.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [`${name}()`])).rows[0].d as string;
      if (name === "guard_employee_status") {
        // 20261209000300_leave_batch_b changed one marked line (restored days of a closed year go to the current year) and
        // 20261209000500_exit_leave_lock added a marked lock; put them back as they were. tests/db/leftovers-catalog.test.ts
        // checks those blocks.
        const lock = /[ \t]*-- BEGIN exit leave lock change[\s\S]*?-- END exit leave lock change[^\n]*\n/;
        const re = /[ \t]*-- BEGIN closed-year change[\s\S]*?-- END closed-year change[^\n]*\n/;
        expect(live, "exit leave lock block").toMatch(lock);
        expect(live, "closed-year block").toMatch(re);
        live = live.replace(/\r\n/g, "\n").replace(lock, "").replace(re, () =>
          `    SELECT q."organization_id", q."employee_id", q."leave_type_id", extract(year FROM q."start_day")::INTEGER, 'RESTORED', q."days", q."id",\n`);
      }
      const sql = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", dir, "migration.sql"), "utf8");
      const fn = sql.slice(sql.lastIndexOf(`FUNCTION "${name}"() RETURNS trigger AS $$`));
      expect(norm(body(live)), name).toBe(norm(body(fn)));
    }
    // Triggers on a table fire in name order: the own-organisation check must be the first BEFORE trigger, and it
    // must run as the caller (not security definer), or it could not tell the app's statements from the system's.
    for (const table of ["shifts", "employees"]) {
      const first = (await raw.query(`SELECT t.tgname, p.proname, p.prosecdef FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = $1::regclass AND NOT t.tgisinternal AND (t.tgtype & 2) = 2 ORDER BY t.tgname LIMIT 1`, [table])).rows[0];
      expect(first, table).toEqual({ tgname: `${table}_a_own_organization`, proname: "guard_own_organization", prosecdef: false });
    }
  });

  it("the system's own work still passes: HR applies the standard rota and shifts are created with no person", async () => {
    const a = w.a;
    await raw.query(`UPDATE outlets SET opening_time = '08:00', changeover_time = '15:00', closing_time = '22:00', shift_break_minutes = 30 WHERE id = $1`, [a.outlet]);
    await raw.query(`INSERT INTO employee_shift_patterns (organization_id, employee_id, standard_shift, work_days) VALUES ($1, $2, 'MORNING', '{1,2,3,4,5,6,7}')`, [a.org, a.active]);
    await rt.query("BEGIN");
    try {
      await rt.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [await pgSessionToken(raw, a.hr, a.org)]);
      expect(Number((await rt.query(`SELECT app_apply_standard_shifts() AS n`)).rows[0].n)).toBeGreaterThanOrEqual(13);
      await rt.query("COMMIT");
    } catch (e) {
      await rt.query("ROLLBACK");
      throw e;
    }
    const made = (await raw.query(`SELECT count(*)::int AS n, count(created_by_id)::int AS by_person FROM shifts WHERE employee_id = $1 AND source = 'STANDARD'`, [a.active])).rows[0];
    expect(made.n).toBeGreaterThanOrEqual(13);
    expect(made.by_person).toBe(0);
  });

  // Migration 20261207040000_own_organization_more_tables: the same check on five more tables whose SECURITY DEFINER
  // guards read by the row's organisation (or, for applications, by no organisation at all).
  it("rows for another organisation are refused the same way on the recruitment and invitation tables", async () => {
    const b = w.b.org;
    const probes: [string, string, unknown[]][] = [
      ["interviews", `INSERT INTO interviews (organization_id, application_id) VALUES ($1, $2)`, [b, randomUUID()]],
      ["interview_participants", `INSERT INTO interview_participants (organization_id, interview_id, interviewer_id) VALUES ($1, $2, $3)`, [b, randomUUID(), w.b.hr]],
      ["hiring_decisions", `INSERT INTO hiring_decisions (organization_id, application_id) VALUES ($1, $2)`, [b, randomUUID()]],
      ["applications", `INSERT INTO applications (organization_id, organization_candidate_id, job_id) VALUES ($1, $2, $3)`, [b, randomUUID(), randomUUID()]],
      ["staff_invitations", `INSERT INTO staff_invitations (organization_id, email) VALUES ($1, $2)`, [b, `probe-${rnd()}@guard.example.test`]],
    ];
    for (const [table, sql, params] of probes) expect(await asHrA(sql, params), table).toBe("not_found");
  });

  it("the check is the first BEFORE trigger on every covered table, runs as the caller, and has a fixed search path", async () => {
    for (const table of ["shifts", "employees", "interviews", "interview_participants", "hiring_decisions", "applications", "staff_invitations"]) {
      const first = (await raw.query(`SELECT t.tgname, p.proname, p.prosecdef FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = $1::regclass AND NOT t.tgisinternal AND (t.tgtype & 2) = 2 ORDER BY t.tgname LIMIT 1`, [table])).rows[0];
      expect(first, table).toEqual({ tgname: `${table}_a_own_organization`, proname: "guard_own_organization", prosecdef: false });
    }
    const fn = (await raw.query(`SELECT proconfig, has_function_privilege('public', oid, 'EXECUTE') AS public_may FROM pg_proc WHERE proname = 'guard_own_organization'`)).rows[0];
    expect(fn).toEqual({ proconfig: ["search_path=pg_catalog, public, pg_temp"], public_may: false });
  });
});
