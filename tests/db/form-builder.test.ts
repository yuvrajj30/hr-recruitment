// Form Builder, step 1: shared form definitions (migrations 20261128000000_form_builder_enums and
// 20261128000100_form_builder_definitions), against the DISPOSABLE test database. Everything is called as the app's
// restricted account (hr_runtime) with real sessions, so row-level security and the grants apply.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md §4; plan: docs/superpowers/plans/2026-11-28-form-builder-step1.md.
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "@/lib/auth/context";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { FORM_LIMITS, parseFieldDefs } from "@/lib/forms/fields";
import { realRoleIds } from "./roles-helper";
import { giveSession, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const rnd = () => randomBytes(4).toString("hex");
type Who = "sa" | "hr" | "emp" | "hrB";

describe.skipIf(!enabled)("form builder definitions (test database)", { timeout: 90_000 }, () => {
  let owner: Db;
  let db: Db;
  let raw: Client;
  const orgs: string[] = [];
  const userIds: string[] = [];
  const ctx = {} as Record<Who, AuthContext>;

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 2 });
    db = createDb(runtimeUrl!, { max: 4 });
    raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    await raw.connect();
    const role = await realRoleIds(owner);
    const keyOf: Record<Who, RoleKey> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE", hrB: "HR_MANAGER" };
    const users = {} as Record<Who, { id: string; email: string; name: string }>;
    for (const who of Object.keys(keyOf) as Who[]) {
      users[who] = await owner.user.create({ data: { email: `${who}-${rnd()}@forms.example.test`, name: `${who} person` } });
      userIds.push(users[who].id);
    }
    const a = await owner.organization.create({ data: { slug: `forms-a-${rnd()}${rnd()}`, name: "Forms A", ownerUserId: users.sa.id, timezone: "Asia/Kolkata" } });
    const b = await owner.organization.create({ data: { slug: `forms-b-${rnd()}${rnd()}`, name: "Forms B", ownerUserId: users.hrB.id, timezone: "Asia/Kolkata" } });
    orgs.push(a.id, b.id);
    for (const who of Object.keys(keyOf) as Who[]) {
      const o = who === "hrB" ? b : a;
      const m = await owner.organizationMember.create({ data: { organizationId: o.id, userId: users[who].id, status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role[keyOf[who]] }] } } });
      ctx[who] = await giveSession(owner, {
        sessionId: "00000000-0000-0000-0000-000000000000", user: { ...users[who], isPlatformAdmin: false },
        organization: { id: o.id, name: o.name, slug: o.slug }, memberId: m.id, expiresAt: new Date(), absoluteExpiresAt: new Date(),
        roleKeys: [keyOf[who]], permissions: new Set(ROLE_PERMISSIONS[keyOf[who]]),
      });
    }
  }, 90_000);

  afterAll(async () => {
    if (raw && orgs.length) {
      await raw.query(`UPDATE job_openings SET application_form_id = NULL WHERE organization_id = ANY($1)`, [orgs]).catch(() => undefined);
      await raw.query(`DELETE FROM job_openings WHERE organization_id = ANY($1)`, [orgs]).catch(() => undefined);
      // Versions are frozen: deleting the templates removes their fields and versions by cascade.
      await raw.query(`DELETE FROM form_templates WHERE organization_id = ANY($1)`, [orgs]);
      await owner.session.deleteMany({ where: { userId: { in: userIds } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgs } } });
      await purgeTestAuditRows(owner, orgs);
      await owner.organization.deleteMany({ where: { id: { in: orgs } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner?.$disconnect();
    await db?.$disconnect();
    await raw?.end();
  });

  // Calls as the app's account with a real session; PostgreSQL's own message comes back on refusal.
  const call = <T = Record<string, unknown>>(who: Who, sql: string, ...params: unknown[]) =>
    staffDb(db, ctx[who]).$queryRawUnsafe<T[]>(sql, ...params);
  const refusal = (p: Promise<unknown>) => p.then(() => "allowed", (e: Error) => e.message);
  const AUDIT = ["Opening checklist", null, "INTERNAL", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW"] as const;
  const create = async (who: Who = "hr", args: readonly (string | null)[] = AUDIT) =>
    (await call<{ id: string }>(who, `SELECT app_form_create_template($1, $2, $3, $4::"FormPurpose", $5, $6, $7)::text AS id`, ...args))[0]!.id;
  const save = (id: string, fields: unknown[], who: Who = "hr") => call(who, `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, id, JSON.stringify(fields));
  const publish = async (id: string, who: Who = "hr") => (await call<{ n: number }>(who, `SELECT app_form_publish($1::uuid) AS n`, id))[0]!.n;
  const tpl = async (id: string) => (await raw.query(`SELECT * FROM form_templates WHERE id = $1`, [id])).rows[0];
  const versionFields = async (id: string, n: number) =>
    (await raw.query(`SELECT fields FROM form_template_versions WHERE template_id = $1 AND number = $2`, [id, n])).rows[0]?.fields;
  const FIELDS = [
    { key: "intro", label: "Before you start", type: "SECTION" },
    { key: "floor_clean", label: "Is the floor clean?", type: "YES_NO", required: true },
    { key: "q", label: "Notes", type: "SHORT_TEXT" },
  ];
  const VOUCHER_FIELDS = [
    { key: "amount", label: "Amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } },
    { key: "spent_on", label: "Date spent", type: "DATE", required: true, config: { role: "voucher_date" } },
    { key: "what", label: "What for", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } },
    { key: "category", label: "Category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } },
    { key: "receipt", label: "Receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } },
  ];

  it("knows the internal purposes and the new field types", async () => {
    const labels = async (t: string) => (await raw.query(`SELECT unnest(enum_range(NULL::"${t}"))::text AS v`)).rows.map((r) => r.v);
    expect(await labels("FormPurpose")).toEqual(expect.arrayContaining(["OUTLET_AUDIT", "SUPERVISION_CHECK", "VOUCHER", "GENERAL"]));
    expect(await labels("FieldType")).toEqual(expect.arrayContaining(["AMOUNT", "SECTION"]));
  });

  it("creates, saves and publishes a form: version 1 is a frozen copy of the fields", async () => {
    const id = await create();
    expect(await tpl(id)).toMatchObject({ family: "INTERNAL", purpose: "OUTLET_AUDIT", status: "DRAFT", has_unpublished_changes: false, current_version_id: null });
    await save(id, FIELDS);
    expect((await tpl(id)).has_unpublished_changes).toBe(false); // nothing published yet
    expect(await publish(id)).toBe(1);
    const t = await tpl(id);
    expect(t).toMatchObject({ status: "PUBLISHED", has_unpublished_changes: false });
    expect(await versionFields(id, 1)).toEqual([
      { key: "intro", label: "Before you start", description: null, type: "SECTION", required: false, options: null, config: {} },
      { key: "floor_clean", label: "Is the floor clean?", description: null, type: "YES_NO", required: true, options: null, config: {} },
      { key: "q", label: "Notes", description: null, type: "SHORT_TEXT", required: false, options: null, config: {} },
    ]);
    expect((await raw.query(`SELECT id FROM form_template_versions WHERE template_id = $1 AND number = 1`, [id])).rows[0].id).toBe(t.current_version_id);
  });

  it("editing after publishing leaves the published version untouched (Review Focus 2)", async () => {
    const id = await create();
    await save(id, FIELDS);
    await publish(id);
    const before = await versionFields(id, 1);
    await save(id, [{ ...FIELDS[1], label: "Floor swept and mopped?" }, FIELDS[2]]);
    expect(await versionFields(id, 1)).toEqual(before);
    expect((await tpl(id)).has_unpublished_changes).toBe(true);
    expect(await publish(id)).toBe(2);
    expect((await versionFields(id, 2)).map((f: { key: string }) => f.key)).toEqual(["floor_clean", "q"]);
  });

  it("two publishes at the same moment queue up as the next two versions (Review Focus 1)", async () => {
    const id = await create();
    await save(id, FIELDS);
    expect(await publish(id)).toBe(1);
    const both = await Promise.all([publish(id), publish(id)]);
    expect(both.sort()).toEqual([2, 3]);
  });

  it("a key keeps the type it had in any earlier version (Review Focus 3)", async () => {
    const id = await create();
    await save(id, FIELDS);
    await publish(id);
    await save(id, [FIELDS[1], { key: "q", label: "Notes", type: "NUMBER" }]);
    expect(await refusal(publish(id))).toMatch(/form_key_type_changed/);
    // Even after the key was dropped in between.
    await save(id, [FIELDS[1]]);
    expect(await publish(id)).toBe(2);
    await save(id, [FIELDS[1], { key: "q", label: "Notes", type: "NUMBER" }]);
    expect(await refusal(publish(id))).toMatch(/form_key_type_changed/);
  });

  it("an archived form cannot change; restoring it keeps the working copy and the numbering (Review Focus 4)", async () => {
    const id = await create();
    await save(id, FIELDS);
    await publish(id);
    await save(id, [FIELDS[1]]);
    await call("hr", `SELECT app_form_archive($1::uuid)::text`, id);
    expect((await tpl(id)).status).toBe("ARCHIVED");
    expect(await refusal(save(id, FIELDS))).toMatch(/form_archived/);
    expect(await refusal(publish(id))).toMatch(/form_archived/);
    expect(await refusal(call("hr", `SELECT app_form_update_template($1::uuid, 'X', NULL, 'HR_ASSIGNS', 'OUTLET', 'HR_REVIEW')::text`, id))).toMatch(/form_archived/);
    await call("hr", `SELECT app_form_restore($1::uuid)::text`, id);
    expect(await tpl(id)).toMatchObject({ status: "PUBLISHED", has_unpublished_changes: true });
    expect((await raw.query(`SELECT key FROM form_fields WHERE template_id = $1`, [id])).rows.map((r) => r.key)).toEqual(["floor_clean"]);
    expect(await publish(id)).toBe(2);
    expect(await refusal(call("hr", `SELECT app_form_restore($1::uuid)::text`, id))).toMatch(/form_not_archived/);
    // A draft that was never published goes back to DRAFT.
    const draft = await create();
    await call("hr", `SELECT app_form_archive($1::uuid)::text`, draft);
    await call("hr", `SELECT app_form_restore($1::uuid)::text`, draft);
    expect((await tpl(draft)).status).toBe("DRAFT");
  });

  it("deletes only a form that was never published, with its fields", async () => {
    const id = await create();
    await save(id, FIELDS);
    await call("hr", `SELECT app_form_delete_template($1::uuid)::text`, id);
    expect(await tpl(id)).toBeUndefined();
    expect((await raw.query(`SELECT count(*)::int AS n FROM form_fields WHERE template_id = $1`, [id])).rows[0].n).toBe(0);
    const published = await create();
    await save(published, FIELDS);
    await publish(published);
    expect(await refusal(call("hr", `SELECT app_form_delete_template($1::uuid)::text`, published))).toMatch(/form_published_cannot_delete/);
  });

  it("checks titles, settings, fields and the voucher roles", async () => {
    // Step 4 opened the screening purposes (tests/db/screening-forms.test.ts); the other recruitment purposes stay closed.
    // Step 5 builds interview evaluation templates (tests/db/evaluation-forms.test.ts); initial-application ones still wait (D15).
    expect(await refusal(create("hr", ["Application", null, "RECRUITMENT", "INITIAL_APPLICATION", null, null, null]))).toMatch(/form_family_not_available/);
    expect(await refusal(create("hr", ["  ", null, "INTERNAL", "GENERAL", "HR_ASSIGNS", "NONE", "NONE"]))).toMatch(/form_title_invalid/);
    expect(await refusal(create("hr", ["Petty cash", null, "INTERNAL", "VOUCHER", "STAFF_STARTS", "OUTLET", "HR_REVIEW"]))).toMatch(/form_bad_settings/);
    expect(await refusal(create("hr", ["Petty cash", null, "INTERNAL", "VOUCHER", "HR_ASSIGNS", "OUTLET", "APPROVAL"]))).toMatch(/form_bad_settings/);
    expect(await refusal(create("hr", ["Audit", null, "INTERNAL", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "APPROVAL"]))).toMatch(/form_bad_settings/);
    expect(await refusal(create("hr", ["Audit", null, "INTERNAL", "HR_SCREENING", "HR_ASSIGNS", "OUTLET", "NONE"]))).toMatch(/form_bad_settings/);
    // WP1 F7: an outlet audit is about an outlet and a supervision check about an employee, or it could never be started.
    for (const subject of ["EMPLOYEE", "OUTLET_AND_EMPLOYEE", "NONE"]) {
      expect(await refusal(create("hr", ["Audit", null, "INTERNAL", "OUTLET_AUDIT", "HR_ASSIGNS", subject, "HR_REVIEW"])), subject).toMatch(/form_bad_settings/);
    }
    for (const subject of ["OUTLET", "NONE"]) {
      expect(await refusal(create("hr", ["Check", null, "INTERNAL", "SUPERVISION_CHECK", "HR_ASSIGNS", subject, "HR_REVIEW"])), subject).toMatch(/form_bad_settings/);
    }
    for (const subject of ["EMPLOYEE", "OUTLET_AND_EMPLOYEE"]) {
      expect(await refusal(create("hr", ["Check", null, "INTERNAL", "SUPERVISION_CHECK", "HR_ASSIGNS", subject, "HR_REVIEW"])), subject).toBe("allowed");
    }
    const audit = await create();
    expect(await refusal(call("hr", `SELECT app_form_update_template($1::uuid, 'Opening checklist', NULL, 'HR_ASSIGNS', 'EMPLOYEE', 'HR_REVIEW')`, audit))).toMatch(/form_bad_settings/);
    expect(await refusal(save(audit, [{ key: "Bad Key", label: "X", type: "YES_NO" }]))).toMatch(/form_bad_field/);
    expect(await refusal(save(audit, [{ key: "a", label: "A", type: "YES_NO" }, { key: "a", label: "B", type: "DATE" }]))).toMatch(/form_duplicate_key/);
    expect(await refusal(save(audit, [{ key: "c", label: "C", type: "DROPDOWN" }]))).toMatch(/form_bad_option/);
    expect(await refusal(save(audit, Array.from({ length: 61 }, (_, i) => ({ key: `q${i}`, label: "Q", type: "YES_NO" }))))).toMatch(/form_too_many_fields/);
    expect(await refusal(save(audit, [{ key: "a", label: "A", type: "SIGNATURE" }]))).toMatch(/form_bad_field/);
    await save(audit, [FIELDS[0]]);
    expect(await refusal(publish(audit))).toMatch(/form_no_fields/);
    await save(audit, [{ key: "cv", label: "CV", type: "RESUME_UPLOAD" }]);
    expect(await refusal(publish(audit))).toMatch(/form_field_not_allowed/);
    await save(audit, Array.from({ length: 6 }, (_, i) => ({ key: `p${i}`, label: "Photo", type: "FILE_UPLOAD" })));
    expect(await refusal(publish(audit))).toMatch(/form_too_many_file_fields/);
    await save(audit, [VOUCHER_FIELDS[0]]);
    expect(await refusal(publish(audit))).toMatch(/form_bad_field/); // voucher roles only in voucher forms
    const voucher = await create("hr", ["Petty cash", null, "INTERNAL", "VOUCHER", "STAFF_STARTS", "OUTLET", "APPROVAL"]);
    await save(voucher, VOUCHER_FIELDS.slice(1));
    expect(await refusal(publish(voucher))).toMatch(/form_voucher_fields_missing/);
    await save(voucher, VOUCHER_FIELDS.map((f) => (f.key === "receipt" ? { ...f, required: false } : f)));
    expect(await refusal(publish(voucher))).toMatch(/form_voucher_fields_missing/);
    await save(voucher, VOUCHER_FIELDS);
    expect(await publish(voucher)).toBe(1);
  });

  it("keeps each organisation to its own forms, and Employees out of the builder (Review Focus 5)", async () => {
    const id = await create();
    await save(id, FIELDS);
    await publish(id);
    for (const sql of [`SELECT app_form_save_fields($1::uuid, '[]'::jsonb)::text`, `SELECT app_form_publish($1::uuid)`, `SELECT app_form_archive($1::uuid)::text`,
      `SELECT app_form_restore($1::uuid)::text`, `SELECT app_form_delete_template($1::uuid)::text`,
      `SELECT app_form_update_template($1::uuid, 'X', NULL, 'HR_ASSIGNS', 'OUTLET', 'HR_REVIEW')::text`]) {
      expect(await refusal(call("hrB", sql, id)), sql).toMatch(/not_found/);
      expect(await refusal(call("emp", sql, id)), sql).toMatch(/not allowed/);
    }
    expect(await refusal(create("emp"))).toMatch(/not allowed/);
    // An Employee reads none of the builder: no working copy, and of the forms only the published ones staff start
    // themselves (and their current version), so they can start one (steps 2 and 3: fillers_read). The other
    // organisation's HR does not see this form; the Super Admin of the same one does.
    expect((await call<{ n: number }>("emp", `SELECT count(*)::int AS n FROM form_fields`))[0]!.n).toBe(0);
    expect((await call<{ n: number }>("emp", `SELECT count(*)::int AS n FROM form_templates WHERE id = $1::uuid`, id))[0]!.n).toBe(0); // HR assigns it
    expect((await call<{ n: number }>("emp", `SELECT count(*)::int AS n FROM form_templates WHERE NOT (status = 'PUBLISHED' AND starter = 'STAFF_STARTS')`))[0]!.n).toBe(0);
    expect((await call<{ n: number }>("emp", `SELECT count(*)::int AS n FROM form_template_versions v
      WHERE NOT EXISTS (SELECT 1 FROM form_templates t WHERE t.current_version_id = v.id)`))[0]!.n).toBe(0);
    expect((await call<{ n: number }>("hrB", `SELECT count(*)::int AS n FROM form_templates WHERE id = $1::uuid`, id))[0]!.n).toBe(0);
    expect((await call<{ n: number }>("hrB", `SELECT count(*)::int AS n FROM form_template_versions WHERE template_id = $1::uuid`, id))[0]!.n).toBe(0);
    expect((await call<{ n: number }>("sa", `SELECT count(*)::int AS n FROM form_template_versions WHERE template_id = $1::uuid`, id))[0]!.n).toBe(1);
    expect(await refusal(call("hr", `INSERT INTO form_templates (id, organization_id, title, purpose, family, starter, subject, review, created_by_id, updated_at)
      VALUES (gen_random_uuid(), $1::uuid, 'X', 'GENERAL', 'INTERNAL', 'HR_ASSIGNS', 'NONE', 'NONE', $2::uuid, now())`, orgs[0], ctx.hr.user.id))).toMatch(/permission denied/);
  });

  it("gives the app account no right to change any form table directly, and freezes versions even for the owner", async () => {
    const dml = (await raw.query(`SELECT table_name, privilege_type FROM information_schema.table_privileges
      WHERE grantee = 'hr_runtime' AND table_name LIKE 'form\\_%' AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')`)).rows;
    expect(dml).toEqual([]);
    const reads = (await raw.query(`SELECT DISTINCT table_name FROM information_schema.table_privileges
      WHERE grantee = 'hr_runtime' AND table_name LIKE 'form\\_%' AND privilege_type = 'SELECT' ORDER BY 1`)).rows.map((r) => r.table_name);
    expect(reads).toEqual(["form_answers", "form_assignments", "form_fields", "form_submissions", "form_template_versions", "form_templates"]);
    const id = await create();
    await save(id, FIELDS);
    await publish(id);
    const err = (sql: string) => raw.query(sql, [id]).then(() => "allowed", (e: Error) => e.message);
    expect(await err(`UPDATE form_template_versions SET fields = '[]' WHERE template_id = $1`)).toMatch(/form_version_frozen/);
    expect(await err(`DELETE FROM form_template_versions WHERE template_id = $1`)).toMatch(/form_version_frozen/);
    expect(await err(`UPDATE form_templates SET family = 'RECRUITMENT' WHERE id = $1`)).toMatch(/form_fixed_fields/);
  });

  it("lets a job opening use only a recruitment form", async () => {
    const id = await create();
    const insert = `INSERT INTO job_openings (id, organization_id, slug, title, description, employment_type, work_mode, status, created_by_id, application_form_id, updated_at)
      VALUES (gen_random_uuid(), $1, $2, 'Barista', 'Job', 'FULL_TIME', 'ON_SITE', 'DRAFT', $3, $4, now())`;
    expect(await raw.query(insert, [orgs[0], `fb-${rnd()}`, ctx.sa.user.id, id]).then(() => "allowed", (e: Error) => e.message)).toMatch(/job_form_not_recruitment/);
    expect(await raw.query(insert, [orgs[0], `fb-${rnd()}`, ctx.sa.user.id, null]).then(() => "allowed", (e: Error) => e.message)).toBe("allowed");
  });

  it("cannot change, publish, archive, restore or delete a recruitment template that is not a screening form (review fix)", async () => {
    // A recruitment template as the first migration allowed them (written by the owner account). Step 4 opened the
    // screening purposes only; an initial application form (D15) stays closed.
    const id = (await raw.query(`INSERT INTO form_templates (id, organization_id, title, purpose, family, status, created_by_id, updated_at)
      VALUES (gen_random_uuid(), $1, 'Application', 'INITIAL_APPLICATION', 'RECRUITMENT', 'DRAFT', $2, now()) RETURNING id`, [orgs[0], ctx.hr.user.id])).rows[0].id;
    await raw.query(`INSERT INTO form_fields (id, organization_id, template_id, key, label, type, position, updated_at)
      VALUES (gen_random_uuid(), $1, $2, 'q', 'Why us?', 'LONG_TEXT', 0, now())`, [orgs[0], id]);
    for (const sql of [`SELECT app_form_save_fields($1::uuid, '[]'::jsonb)::text`, `SELECT app_form_publish($1::uuid)`, `SELECT app_form_archive($1::uuid)::text`,
      `SELECT app_form_restore($1::uuid)::text`, `SELECT app_form_delete_template($1::uuid)::text`,
      `SELECT app_form_update_template($1::uuid, 'X', NULL, 'HR_ASSIGNS', 'NONE', 'NONE')::text`]) {
      expect(await refusal(call("hr", sql, id)), sql).toMatch(/form_family_not_available/);
    }
    expect((await raw.query(`SELECT count(*)::int AS n FROM form_fields WHERE template_id = $1`, [id])).rows[0].n).toBe(1);
    expect((await tpl(id)).status).toBe("DRAFT");
  });

  // ---------------------------------------------------------------------------
  // Submit gate (step 2, migration 20261128000300_form_submit_gate; design §4.2): the database checks field settings
  // itself, and one size limit holds for the app and the database.
  // ---------------------------------------------------------------------------
  const opts2 = [{ key: "a", label: "A" }, { key: "b", label: "B" }];
  const one = (type: string, config: unknown, extra: Record<string, unknown> = {}) =>
    [{ key: "f", label: "F", type, ...(["DROPDOWN", "RADIO", "CHECKBOXES"].includes(type) ? { options: opts2 } : {}), config, ...extra }];

  it("refuses field settings that do not fit the field type, as the app's rules do (submit gate)", async () => {
    const id = await create();
    const bad: [string, unknown][] = [
      ["SHORT_TEXT", { maxLength: 0 }], ["SHORT_TEXT", { maxLength: 201 }], ["SHORT_TEXT", { maxLength: 1.5 }], ["SHORT_TEXT", { maxLength: "10" }],
      ["LONG_TEXT", { maxLength: 4001 }],
      ["NUMBER", { min: "1" }], ["NUMBER", { min: 5, max: 1 }], ["NUMBER", { integer: "yes" }],
      ["DATE", { minDate: "2026-02-30" }], ["DATE", { minDate: "26-01-01" }], ["DATE", { maxDate: 5 }], ["DATE", { minDate: "2026-03-02", maxDate: "2026-03-01" }],
      ["CHECKBOXES", { minChoices: 3 }], ["CHECKBOXES", { maxChoices: -1 }], ["CHECKBOXES", { minChoices: 1.5 }], ["CHECKBOXES", { minChoices: 2, maxChoices: 1 }],
      ["RATING", { scale: 2 }], ["RATING", { scale: 11 }], ["RATING", { scale: 5.5 }],
      ["FILE_UPLOAD", { maxFiles: 0 }], ["FILE_UPLOAD", { maxFiles: 4 }], ["FILE_UPLOAD", { kinds: [] }], ["FILE_UPLOAD", { kinds: ["exe"] }],
      ["FILE_UPLOAD", { kinds: ["photo", "photo"] }], ["FILE_UPLOAD", { kinds: "photo" }],
      ["YES_NO", { role: "boss" }], ["YES_NO", { role: 5 }],
      ["YES_NO", { maxLength: 5 }], ["SHORT_TEXT", { foo: 1 }], ["DROPDOWN", { minChoices: 1 }], ["AMOUNT", { min: 1 }], ["SECTION", { scale: 5 }],
    ];
    for (const [type, config] of bad) {
      // The app's parser refuses these or drops the unknown keys; the database refuses them as sent.
      expect(await refusal(save(id, one(type, config))), `${type} ${JSON.stringify(config)}`).toMatch(/form_bad_config/);
    }
    // Every config the app's parser produces is accepted as it is.
    const good: [string, unknown][] = [
      ["SHORT_TEXT", { maxLength: 200 }], ["LONG_TEXT", { maxLength: 1 }], ["NUMBER", { min: -1.5, max: 1e9, integer: true }], ["NUMBER", { min: 3, max: 3 }],
      ["DATE", { minDate: "2024-02-29", maxDate: "2024-02-29" }], ["CHECKBOXES", { minChoices: 0, maxChoices: 2 }], ["RATING", { scale: 3 }], ["RATING", { scale: 10 }],
      ["FILE_UPLOAD", { maxFiles: 3, kinds: ["pdf"] }], ["FILE_UPLOAD", {}], ["RATING", {}], ["YES_NO", { role: "voucher_description" }], ["YES_NO", {}], ["YES_NO", null],
    ];
    for (const [type, config] of good) {
      const parsed = parseFieldDefs(one(type, config));
      expect(parsed.ok, `${type} ${JSON.stringify(config)}`).toBe(true);
      if (parsed.ok) expect(await refusal(save(id, parsed.value)), `${type} ${JSON.stringify(config)}`).toBe("allowed");
      expect(await refusal(save(id, one(type, config))), `raw ${type} ${JSON.stringify(config)}`).toBe("allowed");
    }
    // Field and choice objects carry only the known properties.
    expect(await refusal(save(id, one("YES_NO", {}, { junk: "x" })))).toMatch(/form_bad_field/);
    expect(await refusal(save(id, [{ key: "f", label: "F", type: "DROPDOWN", options: [{ key: "a", label: "A", colour: "red" }] }]))).toMatch(/form_bad_option/);
  });

  it("takes the largest legal form and refuses anything bigger, even when the app check is bypassed (submit gate)", async () => {
    expect((await raw.query(`SELECT form_json_max() AS n`)).rows[0].n).toBe(FORM_LIMITS.jsonMaxBytes);
    // The worst case: 60 choice fields at every text limit, written in characters JSON escapes to 6 bytes each.
    const W = "\u0001";
    const k = (i: number, p: string) => `${p}${String(i).padStart(3, "0")}`.padEnd(40, "x");
    const biggest = Array.from({ length: FORM_LIMITS.fieldsMax }, (_, i) => ({
      key: k(i, "f"), label: W.repeat(FORM_LIMITS.labelMax), description: W.repeat(FORM_LIMITS.fieldDescriptionMax), type: "CHECKBOXES", required: true,
      options: Array.from({ length: FORM_LIMITS.optionsMax }, (_, j) => ({ key: k(j, "o"), label: W.repeat(FORM_LIMITS.optionLabelMax) })),
      // No voucher role: roles publish only in voucher forms, and never on a choice field.
      config: { minChoices: FORM_LIMITS.optionsMax, maxChoices: FORM_LIMITS.optionsMax },
    }));
    const parsed = parseFieldDefs(biggest);
    expect(parsed.ok).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(parsed.ok ? parsed.value : [])).length).toBeLessThanOrEqual(FORM_LIMITS.jsonMaxBytes);
    const id = await create();
    expect(await refusal(save(id, parsed.ok ? parsed.value : []))).toBe("allowed");
    expect(await refusal(publish(id))).toBe("allowed");
    // A label whose trimmed text is legal, padded past the limit with spaces, is refused for its size alone.
    const padded = [{ key: "f", label: `F${" ".repeat(FORM_LIMITS.jsonMaxBytes)}`, type: "YES_NO" }];
    expect(await refusal(save(id, padded))).toMatch(/form_too_large/);
    // Answers: the worst legal set fits, one byte more does not.
    const answers = Object.fromEntries(Array.from({ length: FORM_LIMITS.fieldsMax }, (_, i) => [k(i, "f"), W.repeat(FORM_LIMITS.longTextMax)]));
    const size = async (v: unknown) => refusal(raw.query(`SELECT form_check_answers_size($1::jsonb)::text`, [JSON.stringify(v)]));
    expect(await size(answers)).toBe("allowed");
    const bytes = (await raw.query(`SELECT octet_length($1::jsonb::text) AS n`, [JSON.stringify({ a: "" })])).rows[0].n as number;
    expect(await size({ a: "x".repeat(FORM_LIMITS.jsonMaxBytes - bytes) })).toBe("allowed");
    expect(await size({ a: "x".repeat(FORM_LIMITS.jsonMaxBytes - bytes + 1) })).toMatch(/form_answers_too_large/);
    expect(await refusal(raw.query(`SELECT form_check_answers_size('[]'::jsonb)::text`))).toMatch(/form_bad_answers/);
  });

  it("refuses NUMBER limits outside the app's range, such as 1e309, and keeps ordinary ones (regression)", async () => {
    // Sent as raw JSON text: JSON.stringify would turn Infinity into null, so a JS object cannot carry 1e309.
    const saveRaw = (id: string, json: string) => call("hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, id, json);
    const numberField = (config: string) => `[{"key":"n","label":"N","type":"NUMBER","config":${config}}]`;
    const id = await create();
    for (const config of ['{"min":1e309}', '{"max":1e309}', '{"min":-1e309}', '{"max":1e16}', '{"min":-1e16}', '{"min":1000000000000001}']) {
      expect(parseFieldDefs(JSON.parse(numberField(config))).ok, `app ${config}`).toBe(false);
      expect(await refusal(saveRaw(id, numberField(config))), `database ${config}`).toMatch(/form_bad_config/);
    }
    for (const config of ['{"min":-5.5,"max":100}', '{"min":-1e15,"max":1e15}', '{"min":0}']) {
      expect(parseFieldDefs(JSON.parse(numberField(config))).ok, `app ${config}`).toBe(true);
      expect(await refusal(saveRaw(id, numberField(config))), `database ${config}`).toBe("allowed");
    }
    expect((await raw.query(`SELECT form_number_abs_max()::text AS n`)).rows[0].n).toBe(String(FORM_LIMITS.numberAbsMax));
    const kept = (await raw.query(`SELECT config FROM form_fields WHERE template_id = $1 AND key = 'n'`, [id])).rows[0].config;
    expect(kept).toEqual({ min: 0 });
  });

  it("the size and settings checks cannot be called by the app account on their own", async () => {
    const r = await raw.query(`SELECT p.proname, has_function_privilege('hr_runtime', p.oid, 'EXECUTE') AS runtime,
      has_function_privilege('public', p.oid, 'EXECUTE') AS everyone FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('form_json_max', 'form_is_day', 'form_check_answers_size', 'form_check_fields',
        'form_number_abs_max', 'form_number_in_range') ORDER BY p.proname`);
    expect(r.rows).toEqual(["form_check_answers_size", "form_check_fields", "form_is_day", "form_json_max", "form_number_abs_max", "form_number_in_range"].map((proname) => ({ proname, runtime: false, everyone: false })));
  });
});
