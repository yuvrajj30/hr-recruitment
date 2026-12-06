// Milestone 7 WP1, small fixes (migration 20261207050000_wp1_small_fixes): five functions were replaced by copies of
// their latest definitions with one marked block each. This checks that nothing else in them changed. What the
// fixes do is tested next to the feature (attendance, vouchers-sign-off, internal-forms and form-builder tests).
// Reads the DISPOSABLE test database only, through the owner account.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ownerUrl = process.env.TEST_OWNER_URL;
const enabled = Boolean(ownerUrl && /_test\b/.test(new URL(ownerUrl).pathname));

describe.skipIf(!enabled)("WP1 small fixes (test database)", () => {
  let raw: Client;
  beforeAll(async () => {
    raw = new Client({ connectionString: ownerUrl });
    await raw.connect();
  });
  afterAll(async () => {
    await raw?.end();
  });

  it("each replaced function is its earlier body plus only the marked block", async () => {
    // The function body between its dollar quotes ($$ in the migrations, $function$ from pg_get_functiondef).
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const block = /[ \t]*-- BEGIN small-fixes change[\s\S]*?-- END small-fixes change[^\n]*\n/;
    const source = (dir: string) => readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", dir, "migration.sql"), "utf8");
    const dateWhere = ` WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;\n`;
    // [signature, migration with the earlier definition, how that definition starts, what the marked block replaced]
    const cases: [string, string, string, string][] = [
      ["att_apply_correction(attendance_records, employees, text, timestamptz, timestamptz, uuid, boolean, integer, text, uuid, boolean)",
        "20261122000300_attendance_fixes", `CREATE OR REPLACE FUNCTION "att_apply_correction"(`, ""],
      ["app_iform_submit(uuid, integer)", "20261203000000_voucher_sign_off", `CREATE OR REPLACE FUNCTION "app_iform_submit"(`,
        `SELECT NULLIF(v_s."draft_answers" ->> (f->>'key'), '')::date INTO v_day FROM jsonb_array_elements(v_fields) f${dateWhere}`],
      ["check_voucher_revision()", "20261203000000_voucher_sign_off", `CREATE OR REPLACE FUNCTION "check_voucher_revision"(`,
        `SELECT NULLIF(NEW."answers" ->> (f->>'key'), '') INTO v_day FROM jsonb_array_elements(v_fields) f${dateWhere}`],
      ["app_iform_remove_file(uuid)", "20261129000300_internal_forms_functions", `CREATE FUNCTION "app_iform_remove_file"(`, ""],
      [`form_check_settings("FormPurpose", text, text, text)`, "20261205010100_evaluation_builder", "CREATE OR REPLACE FUNCTION public.form_check_settings(", ""],
    ];
    for (const [sig, dir, head, replaced] of cases) {
      const live = (await raw.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [sig])).rows[0].d as string;
      expect(live, sig).toMatch(block);
      const sql = source(dir);
      expect(sql.lastIndexOf(head), sig).toBeGreaterThan(-1);
      expect(norm(body(live.replace(block, () => replaced))), sig).toBe(norm(body(sql.slice(sql.lastIndexOf(head)))));
    }
  });
});
