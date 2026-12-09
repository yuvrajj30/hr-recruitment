// Release-readiness leftovers, batch B (migrations 20261209000000 to 20261209000400): what the database catalogue must
// show, on the TEST database. Behaviour is tested in leave, vouchers and employees tests.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ownerUrl = process.env.TEST_OWNER_URL;
const enabled = Boolean(ownerUrl && /_test\b/.test(new URL(ownerUrl).pathname));

describe.skipIf(!enabled)("release-readiness leftovers, batch B: catalogue (test database)", () => {
  let owner: Client;
  beforeAll(async () => {
    owner = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    await owner.connect();
  });
  afterAll(async () => {
    await owner?.end();
  });

  it("A5: the history snapshots are STABLE (their text follows the session time zone)", async () => {
    const rows = (await owner.query(`SELECT proname, provolatile FROM pg_proc WHERE proname IN ('att_snapshot', 'shift_snapshot') ORDER BY proname`)).rows;
    expect(rows).toEqual([{ proname: "att_snapshot", provolatile: "s" }, { proname: "shift_snapshot", provolatile: "s" }]);
  });

  it("A8: the employee-area policies ask for permission keys, never role names", async () => {
    const rows = (await owner.query(`SELECT c.relname AS t, p.polname AS name, p.polcmd AS cmd,
        coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') AS expr
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relname IN ('employees', 'outlets', 'designations', 'employee_assignments') ORDER BY 1, 2`)).rows as { t: string; name: string; cmd: string; expr: string }[];
    expect(rows.filter((r) => /app_is_hr/.test(r.expr))).toEqual([]);
    const hr = rows.filter((r) => r.name.startsWith("hr_")).map((r) => `${r.t}:${r.name}:${r.cmd}`);
    expect(hr).toEqual([
      "designations:hr_adds:a", "designations:hr_changes:w", "designations:hr_reads:r",
      "employee_assignments:hr_reads:r",
      "employees:hr_adds:a", "employees:hr_changes:w", "employees:hr_reads:r",
      "outlets:hr_adds:a", "outlets:hr_changes:w", "outlets:hr_reads:r",
    ]);
    for (const r of rows.filter((x) => x.name.startsWith("hr_"))) {
      expect(r.expr, r.name).toMatch(r.cmd === "r" ? /app_has_permission\('employee:read'/ : /app_has_permission\('employee:manage'/);
    }
  });

  it("the new internal functions are callable by no app account", async () => {
    const fns = [
      "att_sync_standard_shifts(uuid,integer,uuid)", "att_sync_standard_shifts(uuid,integer)", "leave_refill_standard_shifts(uuid,uuid)",
      "leave_credit_year(uuid,uuid,uuid,integer)", "leave_housekeeping_run(date)", "voucher_payment_order()", "iform_guard_status()",
    ];
    for (const fn of fns) {
      for (const role of ["hr_runtime", "hr_maintenance"]) {
        const r = (await owner.query(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS x`, [role, fn])).rows[0];
        expect(r.x, `${role} ${fn}`).toBe(false);
      }
    }
    // The one-organisation refill is gone; the daily job's entry point stays for the maintenance account.
    expect((await owner.query(`SELECT to_regprocedure('leave_refill_standard_shifts(uuid)') AS x`)).rows[0].x).toBeNull();
    expect((await owner.query(`SELECT has_function_privilege('hr_maintenance', 'app_leave_housekeeping(date)', 'EXECUTE') AS x`)).rows[0].x).toBe(true);
  });

  it("each changed function is its applied body plus only the marked blocks", async () => {
    const body = (sql: string) => sql.replace(/\r\n/g, "\n").match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const source = (dir: string, start: string) => {
      const sql = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", dir, "migration.sql"), "utf8").replace(/\r\n/g, "\n");
      return sql.slice(sql.lastIndexOf(start));
    };
    const live = async (sig: string) => (await owner.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [sig])).rows[0].d.replace(/\r\n/g, "\n") as string;
    // Puts each marked block back as the text it replaced; every block must be there.
    const undo = (text: string, blocks: [string, string][]) => {
      for (const [name, original] of blocks) {
        const re = new RegExp(`[ \\t]*-- BEGIN ${name}[\\s\\S]*?-- END ${name}[^\\n]*\\n`);
        expect(text, name).toMatch(re);
        text = text.replace(re, () => original);
      }
      return text;
    };
    const same = (a: string, b: string) => expect(norm(body(a))).toBe(norm(body(b)));
    const B = "20261209000300_leave_batch_b";

    same(undo(await live("leave_approve(leave_requests, employees, boolean)"), [["type check change", ""]]),
      source("20261123000300_leave_review_fixes", `CREATE OR REPLACE FUNCTION "leave_approve"(`));
    same(undo(await live("app_cancel_leave(uuid, text)"), [
      ["closed-year change", `    VALUES (v_org, v_emp."id", v_req."leave_type_id", extract(year FROM v_req."start_day")::INTEGER, 'RESTORED', v_back, v_req."id", v_reason, "app_user_id"());\n`],
      ["one-employee refill change", `    PERFORM "leave_refill_standard_shifts"(v_org);\n`],
    ]), source("20261123000500_leave_days_off_and_shift_return", `CREATE OR REPLACE FUNCTION "app_cancel_leave"(`));
    same(undo(await live("guard_employee_status()"), [
      ["exit leave lock change", ""], // 20261209000500_exit_leave_lock
      ["closed-year change", `    SELECT q."organization_id", q."employee_id", q."leave_type_id", extract(year FROM q."start_day")::INTEGER, 'RESTORED', q."days", q."id",\n`],
    ]), source("20261207010000_own_organization_first", `CREATE OR REPLACE FUNCTION "guard_employee_status"(`));
    const adjust = (await live("app_adjust_leave(uuid, uuid, integer, numeric, text)")).replace(`  v_year INTEGER; -- closed-year change (${B})\n`, "");
    same(undo(adjust, [["closed-year change", `  IF "leave_balance"(v_emp."id", v_type."id", p_year) + p_days < 0 THEN
    RAISE EXCEPTION 'adjust_negative_balance' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason", "created_by_id")
  VALUES (v_org, v_emp."id", v_type."id", p_year, 'ADJUSTMENT', p_days, v_reason, "app_user_id"());\n`]]),
      source("20261207020000_leave_own_balance_and_year_close_lock", `CREATE OR REPLACE FUNCTION "app_adjust_leave"(`));
    same(undo(await live("leave_housekeeping_run(date)"), [["date-limit change", `  IF "app_mode"() IS DISTINCT FROM 'maintenance' OR (p_today IS NOT NULL AND p_today > (clock_timestamp() AT TIME ZONE 'UTC')::date + 1) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;\n`]]), source("20261207020000_leave_own_balance_and_year_close_lock", `CREATE OR REPLACE FUNCTION "app_leave_housekeeping"(`));

    const A = "20261209000200_standard_shifts_lock_order";
    const sync = undo(await live("att_sync_standard_shifts(uuid, integer, uuid)"), [["lock order change", ""]])
      .replace(`\n      AND (p_employee IS NULL OR s."employee_id" = p_employee) -- employee filter (${A})`, "")
      .replace(` AND (p_employee IS NULL OR p."employee_id" = p_employee) -- employee filter (${A})`, "");
    same(sync, source("20261123000100_leave_functions", `CREATE OR REPLACE FUNCTION "att_sync_standard_shifts"(`));
    const gen = undo(await live("app_generate_standard_shifts(integer)"), [["retry change", `    BEGIN
      v_total := v_total + "att_sync_standard_shifts"(v_org, p_days);
    EXCEPTION WHEN raise_exception THEN
      NULL; -- e.g. an organisation whose time zone is not set correctly: the others still run
    END;\n`]]).replace("  v_try INTEGER;\n", "");
    same(gen, source("20261122000400_standard_shifts_and_shift_history", `CREATE FUNCTION "app_generate_standard_shifts"(`));
  });

  it("F4: one PAID payment per voucher, and a guard on status steps", async () => {
    const idx = (await owner.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'voucher_payments_one_paid_per_submission'`)).rows[0];
    expect(idx?.indexdef).toMatch(/UNIQUE INDEX .* \(submission_id\) WHERE \(kind = 'PAID'/);
    const trg = (await owner.query(`SELECT tgname FROM pg_trigger WHERE tgname IN ('internal_form_submissions_guard_status', 'voucher_payments_order') ORDER BY 1`)).rows;
    expect(trg.map((t) => t.tgname)).toEqual(["internal_form_submissions_guard_status", "voucher_payments_order"]);
  });
});
