// Form Builder, step 2: outlet audits, supervision checks and general forms (internal family), against the DISPOSABLE
// test database only. Plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md; design §6-§9.
// As the app's restricted account through real session tokens (row-level security and function rights apply), plus
// maintenance mode for the daily job.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "@/lib/db";
import { realRoleIds } from "./roles-helper";
import { pgSessionToken, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const maintenanceUrl = process.env.TEST_MAINTENANCE_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl) && isTestDb(maintenanceUrl);
const rnd = () => randomBytes(4).toString("hex");
type K = "a" | "b";
type Who = "sa" | "hr" | "emp" | "emp2";
type Emp = Who | "nologin";
type Result = { rows: Record<string, unknown>[]; error?: string };
const TABLES = ["internal_form_assignments", "internal_form_submissions", "internal_form_revisions", "internal_form_files", "internal_form_events"];

describe.skipIf(!enabled)("internal forms (test database)", { timeout: 120_000 }, () => {
  let owner: Db;
  let raw: Client;
  let rt: Client;
  let rt2: Client;
  let mt: Client;
  const orgIds: string[] = [];
  const userIds: string[] = [];
  const w = {} as Record<K, {
    org: string; user: Record<Who, string>; member: Record<Who, string>; outlet: string; outlet2: string; e: Record<Emp, string>;
    audit: string; check: string; general: string;
  }>;

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 2 });
    raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    rt = new Client({ connectionString: runtimeUrl, options: "-c TimeZone=UTC" });
    rt2 = new Client({ connectionString: runtimeUrl, options: "-c TimeZone=UTC" });
    mt = new Client({ connectionString: maintenanceUrl, options: "-c TimeZone=UTC" });
    await Promise.all([raw.connect(), rt.connect(), rt2.connect(), mt.connect()]);
    const role = await realRoleIds(owner);
    const keyOf: Record<Who, "SUPER_ADMIN" | "HR_MANAGER" | "EMPLOYEE"> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE", emp2: "EMPLOYEE" };
    for (const k of ["a", "b"] as const) {
      const user = {} as Record<Who, string>;
      for (const who of ["sa", "hr", "emp", "emp2"] as const) {
        user[who] = (await owner.user.create({ data: { email: `${who}-${k}-${rnd()}@iforms.example.test`, name: `${who.toUpperCase()} ${k}` } })).id;
        userIds.push(user[who]);
      }
      const org = await owner.organization.create({ data: { slug: `iforms-${k}-${rnd()}${rnd()}`, name: `Forms ${k}`, ownerUserId: user.sa, timezone: "Asia/Kolkata" } });
      orgIds.push(org.id);
      const member = {} as Record<Who, string>;
      for (const who of ["sa", "hr", "emp", "emp2"] as const) {
        member[who] = (await owner.organizationMember.create({ data: { organizationId: org.id, userId: user[who], status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role[keyOf[who]] }] } } })).id;
      }
      const outlet = (await raw.query(`INSERT INTO outlets (organization_id, name, updated_at) VALUES ($1, 'Main', now()) RETURNING id`, [org.id])).rows[0].id;
      const outlet2 = (await raw.query(`INSERT INTO outlets (organization_id, name, updated_at) VALUES ($1, 'Second', now()) RETURNING id`, [org.id])).rows[0].id;
      const e = {} as Record<Emp, string>;
      for (const who of ["sa", "hr", "emp", "emp2", "nologin"] as const) {
        e[who] = (await raw.query(`INSERT INTO employees (organization_id, employee_code, full_name, joined_on, outlet_id, member_id, updated_at)
          VALUES ($1, $2, $3, '2026-01-01', $4, $5, now()) RETURNING id`, [org.id, `IF-${who}-${rnd()}`.toUpperCase(), `Person ${who} ${k}`, outlet, who === "nologin" ? null : member[who]])).rows[0].id;
      }
      w[k] = { org: org.id, user, member, outlet, outlet2, e, audit: "", check: "", general: "" };
      w[k].audit = await template(k, "Opening checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
      w[k].check = await template(k, "Floor check", "SUPERVISION_CHECK", "HR_ASSIGNS", "OUTLET_AND_EMPLOYEE", "HR_REVIEW");
      w[k].general = await template(k, "Suggestion", "GENERAL", "STAFF_STARTS", "NONE", "NONE");
    }
  }, 120_000);

  afterAll(async () => {
    if (raw && orgIds.length) {
      await raw.query(`DELETE FROM notifications WHERE organization_id = ANY($1)`, [orgIds]).catch(() => undefined);
      // Deleting the templates removes their versions, assignments, submissions, revisions, files and events by cascade.
      await raw.query(`DELETE FROM form_templates WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM form_counters WHERE organization_id = ANY($1)`, [orgIds]).catch(() => undefined);
      await raw.query(`DELETE FROM employees WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM outlets WHERE organization_id = ANY($1)`, [orgIds]);
      await owner.session.deleteMany({ where: { userId: { in: userIds } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await purgeTestAuditRows(owner, orgIds);
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await owner?.$disconnect();
    await Promise.all([raw?.end(), rt?.end(), rt2?.end(), mt?.end()]);
  });

  async function run(c: Client, k: K, who: Who | "maintenance", sql: string, params: unknown[] = []): Promise<Result> {
    if (who === "maintenance") c = mt;
    await c.query("BEGIN");
    try {
      if (who === "maintenance") await c.query(`SELECT set_config('app.mode', 'maintenance', true)`);
      else await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [await pgSessionToken(raw, w[k].user[who], w[k].org)]);
      const r = await c.query(sql, params);
      await c.query("COMMIT");
      return { rows: r.rows };
    } catch (e) {
      await c.query("ROLLBACK");
      return { rows: [], error: (e as Error).message };
    }
  }
  const as = (k: K, who: Who | "maintenance", sql: string, params: unknown[] = []) => run(rt, k, who, sql, params);
  const ok = async (k: K, who: Who | "maintenance", sql: string, params: unknown[] = []) => {
    const r = await as(k, who, sql, params);
    expect(r.error, sql).toBeUndefined();
    return r.rows;
  };
  const rawError = (sql: string, params: unknown[] = []) => raw.query(sql, params).then(() => undefined, (e: Error) => e.message);
  const count = async (k: K, who: Who, table: string) => Number((await ok(k, who, `SELECT count(*)::int AS n FROM ${table}`))[0]!.n);

  // A published template (version 1) made through the builder's own functions.
  async function template(k: K, title: string, purpose: string, starter: string, subject: string, review: string): Promise<string> {
    const id = (await ok(k, "hr", `SELECT app_form_create_template($1, NULL, 'INTERNAL', $2::"FormPurpose", $3, $4, $5)::text AS id`, [title, purpose, starter, subject, review]))[0]!.id as string;
    await ok(k, "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [id, JSON.stringify([
      { key: "clean", label: "Is it clean?", type: "YES_NO", required: true },
      { key: "notes", label: "Notes", type: "LONG_TEXT", config: { maxLength: 500 } },
      { key: "count", label: "How many?", type: "NUMBER" },
      { key: "photo", label: "Photo", type: "FILE_UPLOAD", config: { maxFiles: 2, kinds: ["photo"] } },
    ])]);
    await ok(k, "hr", `SELECT app_form_publish($1::uuid)`, [id]);
    return id;
  }
  const versionOf = async (templateId: string) => (await raw.query(`SELECT current_version_id AS v FROM form_templates WHERE id = $1`, [templateId])).rows[0].v as string;

  // Rows written straight by the owner account, for the table and policy tests (the functions come in later tasks).
  async function rawRecord(k: K, templateId: string, filler: Emp, subjectEmployee: string | null) {
    const v = await versionOf(templateId);
    const a = (await raw.query(`INSERT INTO internal_form_assignments (organization_id, template_id, version_id, filler_employee_id, subject_outlet_id,
        subject_employee_id, subject_label, assigned_by_user_id) VALUES ($1, $2, $3, $4, $5, $6, 'Main', $7) RETURNING id`,
      [w[k].org, templateId, v, w[k].e[filler], w[k].outlet, subjectEmployee, w[k].user.hr])).rows[0].id as string;
    const s = (await raw.query(`INSERT INTO internal_form_submissions (organization_id, template_id, version_id, purpose, assignment_id, raised_by_user_id,
        requester_employee_id, requester_user_id, subject_outlet_id, subject_employee_id, subject_label)
      SELECT $1, $2, $3, t.purpose, $4, $5, $6, $5, $7, $8, 'Main' FROM form_templates t WHERE t.id = $2 RETURNING id`,
      [w[k].org, templateId, v, a, w[k].user[filler as Who], w[k].e[filler], w[k].outlet, subjectEmployee])).rows[0].id as string;
    await raw.query(`INSERT INTO internal_form_revisions (organization_id, submission_id, revision, answers, submitted_by_user_id) VALUES ($1, $2, 1, '{}', $3)`,
      [w[k].org, s, w[k].user[filler as Who]]);
    await raw.query(`INSERT INTO internal_form_events (organization_id, submission_id, assignment_id, kind, actor_user_id) VALUES ($1, $2, $3, 'SUBMITTED', $4)`,
      [w[k].org, s, a, w[k].user[filler as Who]]);
    await raw.query(`INSERT INTO internal_form_files (organization_id, submission_id, field_key, storage_key, original_name, mime_type, size_bytes, sha256,
        uploaded_by_user_id) VALUES ($1, $2, 'photo', $3, 'a.jpg', 'image/jpeg', 10, $4, $5)`,
      [w[k].org, s, `forms/2026/${crypto.randomUUID()}`, "a".repeat(64), w[k].user[filler as Who]]);
    return { a, s };
  }

  it("knows the internal form enums and permissions", async () => {
    const labels = async (t: string) => (await raw.query(`SELECT unnest(enum_range(NULL::"${t}"))::text AS v`)).rows.map((r) => r.v);
    expect(await labels("NotificationType")).toEqual(expect.arrayContaining(["IFORM_ASSIGNED", "IFORM_SUBMITTED", "IFORM_CHANGES_REQUESTED", "IFORM_REVIEWED"]));
    expect(await labels("InternalAssignmentStatus")).toEqual(["OPEN", "SUBMITTED", "CANCELLED", "FILLER_UNAVAILABLE"]);
    // Step 3 (vouchers) adds four more of each after these.
    expect((await labels("InternalSubmissionStatus")).slice(0, 5)).toEqual(["DRAFT", "SUBMITTED", "CHANGES_REQUESTED", "REVIEWED", "CANCELLED"]);
    expect((await labels("InternalEventKind")).slice(0, 7)).toEqual(["ASSIGNED", "SUBMITTED", "CHANGES_REQUESTED", "REVIEWED", "CANCELLED", "REASSIGNED", "FILLER_UNAVAILABLE"]);
    const holders = async (key: string) => (await raw.query(`SELECT DISTINCT r.key FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id WHERE p.key = $1 ORDER BY r.key`, [key])).rows.map((r) => r.key);
    expect(await holders("form:review")).toEqual(["HR_MANAGER", "SUPER_ADMIN"]);
    expect(await holders("self:form")).toEqual(["EMPLOYEE", "HR_MANAGER", "SUPER_ADMIN"]);
  });

  // ---------------------------------------------------------------------------
  // Task 2: tables, policies and grants
  // ---------------------------------------------------------------------------
  it("gives the app account SELECT only on every internal form table, and nothing on the counters", async () => {
    const all = [...TABLES, "form_counters", "form_templates", "form_fields", "form_template_versions", "form_assignments", "form_submissions", "form_answers"];
    const r = await raw.query(`SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p FROM information_schema.table_privileges
      WHERE grantee = 'hr_runtime' AND table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name`, [all]);
    const got = Object.fromEntries(r.rows.map((x) => [x.table_name, x.p]));
    for (const t of all) expect(got[t], t).toBe(t === "form_counters" ? undefined : "SELECT");
  });

  it("keeps revisions and events append-only, even for the owner account", async () => {
    const { s } = await rawRecord("a", w.a.audit, "emp", null);
    expect(await rawError(`UPDATE internal_form_revisions SET answers = '{"x":1}' WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`DELETE FROM internal_form_revisions WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`UPDATE internal_form_events SET note = 'x' WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`DELETE FROM internal_form_events WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`UPDATE internal_form_files SET original_name = 'b.jpg' WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`TRUNCATE internal_form_revisions`)).toBeTruthy();
    // A file's first revision is set once.
    expect(await rawError(`UPDATE internal_form_files SET first_revision = 1 WHERE submission_id = $1`, [s])).toBeUndefined();
    expect(await rawError(`UPDATE internal_form_files SET first_revision = 2 WHERE submission_id = $1`, [s])).toMatch(/append-only/);
  });

  it("shows a filler only their own assignments and submissions, HR everything, and other organisations nothing", async () => {
    const before = Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count("a", "hr", t)])));
    const mine = Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count("a", "emp", t)])));
    await rawRecord("a", w.a.audit, "emp", null);
    for (const t of TABLES) {
      expect(await count("a", "hr", t), `hr ${t}`).toBe(before[t] + 1);
      expect(await count("a", "sa", t), `sa ${t}`).toBe(before[t] + 1);
      expect(await count("a", "emp", t), `emp ${t}`).toBe(mine[t] + 1);
      expect(await count("b", "hr", t), `other org ${t}`).toBe(0);
    }
  });

  it("does not show a supervision check to its subject employee, or an audit to the outlet's staff", async () => {
    const seen = Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count("a", "emp2", t)])));
    await rawRecord("a", w.a.check, "emp", w.a.e.emp2); // emp2 is checked, and works at the audited outlet
    await rawRecord("a", w.a.audit, "emp", null);
    for (const t of TABLES) expect(await count("a", "emp2", t), t).toBe(seen[t]);
  });

  // ---------------------------------------------------------------------------
  // Task 4: assign, start, save draft, upload and submit
  // ---------------------------------------------------------------------------
  const sha = "b".repeat(64);
  const newKey = () => `forms/2026/${crypto.randomUUID()}`;
  const assign = async (k: K, templateId: string, filler: Emp, outlet: string | null, subject: string | null) =>
    (await ok(k, "hr", `SELECT app_iform_assign($1, $2, $3, $4, NULL)::text AS id`, [templateId, w[k].e[filler], outlet, subject]))[0]!.id as string;
  const start = async (k: K, who: Who, assignment: string) => (await ok(k, who, `SELECT app_iform_start($1)::text AS id`, [assignment]))[0]!.id as string;
  const saveDraft = (k: K, who: Who, sub: string, answers: unknown) => as(k, who, `SELECT app_iform_save_draft($1, $2::jsonb)::text`, [sub, JSON.stringify(answers)]);
  const addFile = async (k: K, who: Who, sub: string, field = "photo", mime = "image/jpeg") =>
    (await ok(k, who, `SELECT app_iform_add_file($1, $2, $3, 'p.jpg', $4, 100, $5)::text AS id`, [sub, field, newKey(), mime, sha]))[0]!.id as string;
  const submit = (k: K, who: Who, sub: string, rev: number) => as(k, who, `SELECT app_iform_submit($1, $2) AS n`, [sub, rev]);
  const sub = async (id: string) => (await raw.query(`SELECT * FROM internal_form_submissions WHERE id = $1`, [id])).rows[0];
  const yearNow = async () => (await raw.query(`SELECT extract(year FROM clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::int AS y`)).rows[0].y as number;

  it("HR assigns an audit; the filler fills it in, attaches a photo and submits it as AUD-YYYY-0001", async () => {
    const a = await assign("b", w.b.audit, "emp", w.b.outlet, null);
    const asg = (await raw.query(`SELECT * FROM internal_form_assignments WHERE id = $1`, [a])).rows[0];
    expect(asg).toMatchObject({ status: "OPEN", subject_label: "Main", filler_employee_id: w.b.e.emp, version_id: await versionOf(w.b.audit) });
    expect((await raw.query(`SELECT count(*)::int AS n FROM notifications WHERE recipient_user_id = $1 AND type = 'IFORM_ASSIGNED'`, [w.b.user.emp])).rows[0].n).toBe(1);
    const s = await start("b", "emp", a);
    expect(await start("b", "emp", a)).toBe(s); // starting again opens the same draft
    expect(await sub(s)).toMatchObject({ status: "DRAFT", number: null, current_revision: 0, raised_by_user_id: w.b.user.emp, requester_employee_id: w.b.e.emp });
    const file = await addFile("b", "emp", s);
    expect((await saveDraft("b", "emp", s, { clean: true, notes: "All fine", photo: [file] })).error).toBeUndefined();
    const r = await submit("b", "emp", s, 0);
    expect(r.error).toBeUndefined();
    expect(r.rows[0]!.n).toBe(`AUD-${await yearNow()}-0001`);
    expect(await sub(s)).toMatchObject({ status: "SUBMITTED", number: `AUD-${await yearNow()}-0001`, current_revision: 1 });
    const rev = (await raw.query(`SELECT answers FROM internal_form_revisions WHERE submission_id = $1`, [s])).rows;
    expect(rev).toEqual([{ answers: { clean: true, notes: "All fine", photo: [file] } }]);
    expect((await raw.query(`SELECT first_revision FROM internal_form_files WHERE id = $1`, [file])).rows[0].first_revision).toBe(1);
    expect((await raw.query(`SELECT status FROM internal_form_assignments WHERE id = $1`, [a])).rows[0].status).toBe("SUBMITTED");
    const told = (await raw.query(`SELECT recipient_user_id AS u FROM notifications WHERE internal_submission_id = $1 AND type = 'IFORM_SUBMITTED'`, [s])).rows.map((x) => x.u).sort();
    expect(told).toEqual([w.b.user.hr, w.b.user.sa].sort());
    expect((await raw.query(`SELECT kind::text FROM internal_form_events WHERE submission_id = $1`, [s])).rows.map((x) => x.kind)).toEqual(["SUBMITTED"]);
  });

  it("numbers stay gap-free: drafts have none, and two submits at the same moment get the next two numbers", async () => {
    const s1 = (await ok("a", "emp", `SELECT app_iform_start_own($1, NULL, NULL)::text AS id`, [w.a.general]))[0]!.id as string;
    const s2 = (await ok("a", "emp2", `SELECT app_iform_start_own($1, NULL, NULL)::text AS id`, [w.a.general]))[0]!.id as string;
    const draft = (await ok("a", "emp", `SELECT app_iform_start_own($1, NULL, NULL)::text AS id`, [w.a.general]))[0]!.id as string;
    expect((await sub(s1)).subject_label).toBe("Suggestion");
    for (const [who, s] of [["emp", s1], ["emp2", s2]] as const) expect((await saveDraft("a", who, s, { clean: false })).error).toBeUndefined();
    const [r1, r2] = await Promise.all([run(rt, "a", "emp", `SELECT app_iform_submit($1, 0) AS n`, [s1]), run(rt2, "a", "emp2", `SELECT app_iform_submit($1, 0) AS n`, [s2])]);
    const y = await yearNow();
    expect([r1.rows[0]?.n, r2.rows[0]?.n].sort()).toEqual([`FRM-${y}-0001`, `FRM-${y}-0002`]);
    expect((await sub(draft)).number).toBeNull();
    // No review: final at once.
    expect((await sub(s1)).status).toBe("SUBMITTED");
    expect((await submit("a", "emp", s1, 1)).error).toMatch(/form_bad_transition/);
  });

  it("refuses a voucher template, an archived or recruitment template, a subject that does not fit, and a filler without a login", async () => {
    const voucher = (await ok("a", "hr", `SELECT app_form_create_template('Petty cash', NULL, 'INTERNAL', 'VOUCHER', 'STAFF_STARTS', 'OUTLET', 'APPROVAL')::text AS id`))[0]!.id as string;
    await ok("a", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [voucher, JSON.stringify([
      { key: "amount", label: "Amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } },
      { key: "spent_on", label: "Date spent", type: "DATE", required: true, config: { role: "voucher_date" } },
      { key: "what", label: "What for", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } },
      { key: "category", label: "Category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } },
      { key: "receipt", label: "Receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } },
    ])]);
    await ok("a", "hr", `SELECT app_form_publish($1::uuid)`, [voucher]);
    // Step 3 opened vouchers to staff (tests/db/vouchers.test.ts); they are still never assigned: staff start them.
    expect((await as("a", "emp", `SELECT app_iform_start_own($1, $2, NULL)::text`, [voucher, w.a.outlet])).error).toBeUndefined();
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [voucher, w.a.e.emp, w.a.outlet])).error).toMatch(/form_not_assignable/);
    const draftOnly = (await ok("a", "hr", `SELECT app_form_create_template('Not yet', NULL, 'INTERNAL', 'OUTLET_AUDIT', 'HR_ASSIGNS', 'OUTLET', 'HR_REVIEW')::text AS id`))[0]!.id as string;
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [draftOnly, w.a.e.emp, w.a.outlet])).error).toMatch(/form_not_published/);
    const recruitment = (await raw.query(`INSERT INTO form_templates (id, organization_id, title, purpose, family, status, created_by_id, updated_at)
      VALUES (gen_random_uuid(), $1, 'Screening', 'HR_SCREENING', 'RECRUITMENT', 'DRAFT', $2, now()) RETURNING id`, [w.a.org, w.a.user.hr])).rows[0].id;
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [recruitment, w.a.e.emp, w.a.outlet])).error).toMatch(/form_family_not_available/);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, NULL, $3, NULL)::text`, [w.a.audit, w.a.e.emp, w.a.e.emp2])).error).toMatch(/form_bad_subject/);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [w.a.check, w.a.e.emp, w.a.outlet])).error).toMatch(/form_bad_subject/);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [w.a.audit, w.a.e.nologin, w.a.outlet])).error).toMatch(/employee_no_login/);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, NULL, NULL, NULL)::text`, [w.a.general, w.a.e.emp])).error).toMatch(/form_not_assignable/);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [w.b.audit, w.a.e.emp, w.a.outlet])).error).toMatch(/not_found/);
    expect((await as("a", "emp", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [w.a.audit, w.a.e.emp2, w.a.outlet])).error).toMatch(/not allowed/);
    // A check's label carries the employee's name and code, and the outlet.
    const c = await assign("a", w.a.check, "emp", w.a.outlet2, w.a.e.emp2);
    expect((await raw.query(`SELECT subject_label FROM internal_form_assignments WHERE id = $1`, [c])).rows[0].subject_label).toMatch(/^Second · Person emp2 a \(IF-EMP2-/);
  });

  it("answers are checked against the version pinned at assignment, even after the template is republished", async () => {
    const tpl = await template("a", "Pinned checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW"); // own template: it is republished
    const a = await assign("a", tpl, "emp", w.a.outlet, null);
    const s = await start("a", "emp", a);
    await ok("a", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [tpl, JSON.stringify([
      { key: "clean", label: "Is it clean?", type: "YES_NO", required: true },
      { key: "extra", label: "New required question", type: "SHORT_TEXT", required: true },
    ])]);
    await ok("a", "hr", `SELECT app_form_publish($1::uuid)`, [tpl]);
    expect((await sub(s)).version_id).not.toBe(await versionOf(tpl));
    expect((await saveDraft("a", "emp", s, { clean: true, extra: "x" })).error).toBeUndefined();
    expect((await submit("a", "emp", s, 0)).error).toMatch(/form_answer_invalid/); // "extra" is not in the pinned version
    expect((await saveDraft("a", "emp", s, { clean: true })).error).toBeUndefined();
    expect((await submit("a", "emp", s, 0)).error).toBeUndefined();
  });

  it("the database refuses answers the app would refuse", async () => {
    const a = await assign("b", w.b.audit, "emp2", w.b.outlet, null);
    const s = await start("b", "emp2", a);
    const other = await start("b", "emp", await assign("b", w.b.audit, "emp", w.b.outlet, null));
    const foreign = await addFile("b", "emp", other);
    const [f1, f2] = [await addFile("b", "emp2", s), await addFile("b", "emp2", s)];
    const f3 = await addFile("b", "emp2", s);
    for (const answers of [
      { clean: true, unknown: 1 }, { notes: "x" }, { clean: "yes" }, { clean: true, notes: "x".repeat(501) }, { clean: true, count: 1e16 },
      { clean: true, count: "4" }, { clean: true, photo: [foreign] }, { clean: true, photo: [f1, f2, f3] }, { clean: true, photo: [f1, f1] },
      { clean: true, photo: "x" },
    ]) {
      expect((await saveDraft("b", "emp2", s, answers)).error, JSON.stringify(answers)).toBeUndefined();
      expect((await submit("b", "emp2", s, 0)).error, JSON.stringify(answers)).toMatch(/form_answer_invalid/);
    }
    expect((await saveDraft("b", "emp2", s, { clean: true, count: 3, photo: [f1, f2] })).error).toBeUndefined();
    expect((await submit("b", "emp2", s, 1)).error).toMatch(/stale_revision/);
    expect((await submit("b", "emp2", s, 0)).error).toBeUndefined();
    // Files: only photos on a photo field; at most twice maxFiles unattached per field; nothing once submitted.
    expect((await as("b", "emp2", `SELECT app_iform_add_file($1, 'photo', $2, 'a.pdf', 'application/pdf', 100, $3)::text`, [other, newKey(), sha])).error).toMatch(/not_found|form_not_yours/);
    const s3 = await start("b", "emp", await assign("b", w.b.audit, "emp", w.b.outlet, null));
    expect((await as("b", "emp", `SELECT app_iform_add_file($1, 'photo', $2, 'a.pdf', 'application/pdf', 100, $3)::text`, [s3, newKey(), sha])).error).toMatch(/form_file_not_allowed/);
    expect((await as("b", "emp", `SELECT app_iform_add_file($1, 'notes', $2, 'a.jpg', 'image/jpeg', 100, $3)::text`, [s3, newKey(), sha])).error).toMatch(/form_file_not_allowed/);
    for (let i = 0; i < 4; i++) await addFile("b", "emp", s3);
    expect((await as("b", "emp", `SELECT app_iform_add_file($1, 'photo', $2, 'a.jpg', 'image/jpeg', 100, $3)::text`, [s3, newKey(), sha])).error).toMatch(/form_files_too_many/);
    expect((await as("b", "emp2", `SELECT app_iform_add_file($1, 'photo', $2, 'a.jpg', 'image/jpeg', 100, $3)::text`, [s, newKey(), sha])).error).toMatch(/form_not_editable/);
    // WP1 F3: removing a file asks who is calling before it looks the file up (no session: refused as such, for any id).
    const noSession = (id: string) => rt.query(`SELECT app_iform_remove_file($1)`, [id]).then(() => "allowed", (e: Error) => e.message);
    expect(await noSession(crypto.randomUUID())).toMatch(/not allowed/);
    expect(await noSession(f1)).toMatch(/not allowed/);
    expect((await as("b", "emp2", `SELECT app_iform_remove_file($1)`, [crypto.randomUUID()])).error).toMatch(/not_found/); // signed in: as before
  });

  it("a filler who left cannot submit, and HR still sees the draft", async () => {
    const a = await assign("a", w.a.audit, "emp2", w.a.outlet, null);
    const s = await start("a", "emp2", a);
    expect((await saveDraft("a", "emp2", s, { clean: true })).error).toBeUndefined();
    await raw.query(`UPDATE employees SET member_id = NULL WHERE id = $1`, [w.a.e.emp2]);
    try {
      expect((await submit("a", "emp2", s, 0)).error).toMatch(/filler_unavailable/);
      expect((await ok("a", "hr", `SELECT status::text FROM internal_form_submissions WHERE id = $1`, [s]))[0]!.status).toBe("DRAFT");
    } finally {
      await raw.query(`UPDATE employees SET member_id = $2 WHERE id = $1`, [w.a.e.emp2, w.a.member.emp2]);
    }
  });

  it("nobody but the raiser can save, upload or submit", async () => {
    const s = await start("a", "emp", await assign("a", w.a.audit, "emp", w.a.outlet, null));
    expect((await saveDraft("a", "emp2", s, { clean: true })).error).toMatch(/not_found/);
    expect((await saveDraft("a", "hr", s, { clean: true })).error).toMatch(/form_not_yours/);
    expect((await submit("a", "hr", s, 0)).error).toMatch(/form_not_yours/);
    expect((await as("a", "emp2", `SELECT app_iform_start((SELECT assignment_id FROM internal_form_submissions WHERE id = $1))::text`, [s])).error).toMatch(/not_found/);
    expect((await saveDraft("b", "emp", s, { clean: true })).error).toMatch(/not_found/);
  });

  it("an assignment made before the template was archived can still be started and submitted; a new one cannot be made", async () => {
    const tpl = await template("a", "Closing checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
    const a = await assign("a", tpl, "emp", w.a.outlet, null);
    await ok("a", "hr", `SELECT app_form_archive($1::uuid)::text`, [tpl]);
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, NULL, NULL)::text`, [tpl, w.a.e.emp, w.a.outlet])).error).toMatch(/form_not_published/);
    const s = await start("a", "emp", a);
    expect((await saveDraft("a", "emp", s, { clean: false })).error).toBeUndefined();
    expect((await submit("a", "emp", s, 0)).error).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Task 5: review, request changes, cancel, reassign and housekeeping
  // ---------------------------------------------------------------------------
  const submitted = async (k: K, templateId: string, filler: Who, outlet: string, subject: string | null = null) => {
    const a = await assign(k, templateId, filler, outlet, subject);
    const s = await start(k, filler, a);
    expect((await saveDraft(k, filler, s, { clean: true })).error).toBeUndefined();
    expect((await submit(k, filler, s, 0)).error).toBeUndefined();
    return { a, s };
  };
  const review = (k: K, who: Who, s: string, rev: number) => as(k, who, `SELECT app_iform_review($1, $2)::text`, [s, rev]);
  const askChanges = (k: K, who: Who, s: string, rev: number, note: string | null) => as(k, who, `SELECT app_iform_request_changes($1, $2, $3)::text`, [s, rev, note]);

  it("HR reviews a submitted audit; a stale revision is refused", async () => {
    const { s } = await submitted("a", w.a.audit, "emp", w.a.outlet);
    expect((await review("a", "hr", s, 0)).error).toMatch(/stale_revision/);
    expect((await review("a", "emp", s, 1)).error).toMatch(/not allowed/);
    expect((await review("a", "hr", s, 1)).error).toBeUndefined();
    expect(await sub(s)).toMatchObject({ status: "REVIEWED", reviewed_by_user_id: w.a.user.hr });
    expect((await review("a", "sa", s, 1)).error).toMatch(/form_bad_transition/);
    expect((await raw.query(`SELECT count(*)::int AS n FROM notifications WHERE internal_submission_id = $1 AND type = 'IFORM_REVIEWED' AND recipient_user_id = $2`, [s, w.a.user.emp])).rows[0].n).toBe(1);
  });

  it("request changes, resubmit as revision 2, review", async () => {
    const { s } = await submitted("a", w.a.audit, "emp", w.a.outlet);
    expect((await askChanges("a", "hr", s, 1, "  ")).error).toMatch(/reason_required/);
    expect((await askChanges("a", "hr", s, 1, "Please add the count.")).error).toBeUndefined();
    expect((await sub(s)).status).toBe("CHANGES_REQUESTED");
    expect((await saveDraft("a", "emp", s, { clean: true, count: 3 })).error).toBeUndefined();
    expect((await submit("a", "emp", s, 1)).error).toBeUndefined();
    expect(await sub(s)).toMatchObject({ status: "SUBMITTED", current_revision: 2, number: expect.stringMatching(/^AUD-/) });
    expect((await raw.query(`SELECT revision, answers FROM internal_form_revisions WHERE submission_id = $1 ORDER BY revision`, [s])).rows)
      .toEqual([{ revision: 1, answers: { clean: true } }, { revision: 2, answers: { clean: true, count: 3 } }]);
    expect((await review("a", "hr", s, 2)).error).toBeUndefined();
    const events = (await ok("a", "emp", `SELECT kind::text, note FROM internal_form_events WHERE submission_id = $1 ORDER BY created_at`, [s]));
    expect(events.map((e) => e.kind)).toEqual(["SUBMITTED", "CHANGES_REQUESTED", "SUBMITTED", "REVIEWED"]);
    expect(events[1]!.note).toBe("Please add the count.");
  });

  it("two reviewers at the same moment: one wins, the other gets stale_revision or a bad transition", async () => {
    const { s } = await submitted("b", w.b.audit, "emp", w.b.outlet);
    const [r1, r2] = await Promise.all([
      run(rt, "b", "hr", `SELECT app_iform_review($1, 1)::text`, [s]),
      run(rt2, "b", "sa", `SELECT app_iform_request_changes($1, 1, 'Redo it')::text`, [s]),
    ]);
    expect([r1.error, r2.error].filter(Boolean)).toHaveLength(1);
    expect([r1.error, r2.error].find(Boolean)).toMatch(/form_bad_transition|stale_revision/);
  });

  it("the submitter and the check's subject cannot review it; with no other reviewer it stays SUBMITTED", async () => {
    // HR fills in a check about the Super Admin: neither of them may review it, and nobody else holds form:review in
    // this organisation, so it waits.
    const a = (await ok("b", "hr", `SELECT app_iform_assign($1, $2, $3, $4, NULL)::text AS id`, [w.b.check, w.b.e.hr, w.b.outlet, w.b.e.sa]))[0]!.id as string;
    const s = await start("b", "hr", a);
    expect((await saveDraft("b", "hr", s, { clean: true })).error).toBeUndefined();
    expect((await submit("b", "hr", s, 0)).error).toBeUndefined();
    expect((await raw.query(`SELECT count(*)::int AS n FROM notifications WHERE internal_submission_id = $1 AND type = 'IFORM_SUBMITTED'`, [s])).rows[0].n).toBe(0);
    expect((await review("b", "hr", s, 1)).error).toMatch(/own_form/);
    expect((await review("b", "sa", s, 1)).error).toMatch(/own_form/);
    expect((await askChanges("b", "sa", s, 1, "x")).error).toMatch(/own_form/);
    expect((await sub(s)).status).toBe("SUBMITTED");
  });

  it("the filler cancels a draft; HR cancels a submitted check with a reason; nobody cancels a reviewed one", async () => {
    const s1 = await start("a", "emp", await assign("a", w.a.audit, "emp", w.a.outlet, null));
    expect((await as("a", "emp", `SELECT app_iform_cancel($1, NULL)::text`, [s1])).error).toBeUndefined();
    expect((await sub(s1)).status).toBe("CANCELLED");
    expect((await raw.query(`SELECT status::text FROM internal_form_assignments WHERE id = (SELECT assignment_id FROM internal_form_submissions WHERE id = $1)`, [s1])).rows[0].status).toBe("CANCELLED");
    const { s: s2 } = await submitted("a", w.a.check, "emp", w.a.outlet, w.a.e.emp2);
    expect((await as("a", "emp", `SELECT app_iform_cancel($1, 'No')::text`, [s2])).error).toMatch(/form_bad_transition/);
    expect((await as("a", "hr", `SELECT app_iform_cancel($1, NULL)::text`, [s2])).error).toMatch(/reason_required/);
    expect((await as("a", "hr", `SELECT app_iform_cancel($1, 'Wrong outlet')::text`, [s2])).error).toBeUndefined();
    const { s: s3 } = await submitted("a", w.a.audit, "emp", w.a.outlet);
    expect((await review("a", "hr", s3, 1)).error).toBeUndefined();
    expect((await as("a", "hr", `SELECT app_iform_cancel($1, 'Late')::text`, [s3])).error).toMatch(/form_bad_transition/);
    const a4 = await assign("a", w.a.audit, "emp", w.a.outlet, null);
    expect((await as("a", "emp", `SELECT app_iform_cancel_assignment($1, 'x')::text`, [a4])).error).toMatch(/not allowed/);
    expect((await as("a", "hr", `SELECT app_iform_cancel_assignment($1, 'Not needed')::text`, [a4])).error).toBeUndefined();
    expect((await raw.query(`SELECT status::text FROM internal_form_assignments WHERE id = $1`, [a4])).rows[0].status).toBe("CANCELLED");
  });

  it("housekeeping marks a departed filler's open assignment unavailable; HR reassigns it and the old draft is cancelled", async () => {
    const a = await assign("b", w.b.audit, "emp2", w.b.outlet, null);
    const old = await start("b", "emp2", a);
    expect((await saveDraft("b", "emp2", old, { clean: true })).error).toBeUndefined();
    expect((await as("b", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.b.e.emp])).error).toMatch(/form_bad_transition/); // still OPEN
    await raw.query(`UPDATE employees SET member_id = NULL WHERE id = $1`, [w.b.e.emp2]);
    try {
      expect((await as("b", "hr", `SELECT * FROM app_iform_housekeeping()`)).error).toMatch(/not allowed|permission denied/);
      await ok("b", "maintenance", `SELECT * FROM app_iform_housekeeping()`);
      expect((await raw.query(`SELECT status::text FROM internal_form_assignments WHERE id = $1`, [a])).rows[0].status).toBe("FILLER_UNAVAILABLE");
      expect((await as("b", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.b.e.nologin])).error).toMatch(/employee_no_login/);
      expect((await as("b", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.b.e.emp])).error).toBeUndefined();
      expect((await raw.query(`SELECT status::text, filler_employee_id FROM internal_form_assignments WHERE id = $1`, [a])).rows[0])
        .toEqual({ status: "OPEN", filler_employee_id: w.b.e.emp });
      expect((await sub(old)).status).toBe("CANCELLED");
      const fresh = await start("b", "emp", a);
      expect(fresh).not.toBe(old);
      expect((await raw.query(`SELECT kind::text FROM internal_form_events WHERE assignment_id = $1 ORDER BY created_at`, [a])).rows.map((x) => x.kind))
        .toEqual(["ASSIGNED", "FILLER_UNAVAILABLE", "CANCELLED", "REASSIGNED"]);
    } finally {
      await raw.query(`UPDATE employees SET member_id = $2 WHERE id = $1`, [w.b.e.emp2, w.b.member.emp2]);
    }
  });

  it("housekeeping removes only unreferenced files older than 24 hours", async () => {
    const s = await start("a", "emp", await assign("a", w.a.audit, "emp", w.a.outlet, null));
    const [kept, inDraft, fresh] = [await addFile("a", "emp", s), await addFile("a", "emp", s), await addFile("a", "emp", s)];
    const submittedFile = await (async () => {
      const x = await submitted("a", w.a.audit, "emp", w.a.outlet);
      return x.s;
    })();
    expect((await saveDraft("a", "emp", s, { clean: true, photo: [inDraft] })).error).toBeUndefined();
    await raw.query(`ALTER TABLE internal_form_files DISABLE TRIGGER internal_form_files_append_only`);
    try {
      await raw.query(`UPDATE internal_form_files SET created_at = now() - interval '25 hours' WHERE id = ANY($1)`, [[kept, inDraft]]);
    } finally {
      await raw.query(`ALTER TABLE internal_form_files ENABLE TRIGGER internal_form_files_append_only`);
    }
    const keys = (await ok("a", "maintenance", `SELECT * FROM app_iform_housekeeping()`)).map((r) => r.storage_key);
    const left = (await raw.query(`SELECT id FROM internal_form_files WHERE id = ANY($1)`, [[kept, inDraft, fresh]])).rows.map((r) => r.id).sort();
    expect(left).toEqual([inDraft, fresh].sort()); // the old unreferenced one went; the one in the draft and the new one stay
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(submittedFile).toBeTruthy();
  });

  it("notifications carry the number and title only, never answer text", async () => {
    const a = await assign("b", w.b.audit, "emp", w.b.outlet, null);
    const s = await start("b", "emp", a);
    expect((await saveDraft("b", "emp", s, { clean: true, notes: "SECRET-NOTE-TEXT" })).error).toBeUndefined();
    expect((await submit("b", "emp", s, 0)).error).toBeUndefined();
    expect((await askChanges("b", "hr", s, 1, "SECRET-REQUEST-NOTE")).error).toBeUndefined();
    const all = JSON.stringify((await raw.query(`SELECT subject, body FROM notifications WHERE internal_submission_id = $1`, [s])).rows);
    expect(all).not.toMatch(/SECRET/);
    const audits = JSON.stringify((await raw.query(`SELECT metadata FROM audit_logs WHERE organization_id = $1`, [w.b.org])).rows);
    expect(audits).not.toMatch(/SECRET/);
  });

  // ---------------------------------------------------------------------------
  // Task 6: what a filler may read of the form definitions (migration 20261129000500_internal_forms_filler_reads)
  // ---------------------------------------------------------------------------
  it("lets a filler read the forms they work on and the ones they may start, and nothing else of the builder", async () => {
    const hidden = await template("b", "HR only checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
    const mine = await template("b", "My checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
    await assign("b", mine, "emp2", w.b.outlet, null);
    const seesTemplate = async (id: string) => (await ok("b", "emp2", `SELECT count(*)::int AS n FROM form_templates WHERE id = $1`, [id]))[0]!.n;
    const seesVersion = async (id: string) => (await ok("b", "emp2", `SELECT count(*)::int AS n FROM form_template_versions WHERE template_id = $1`, [id]))[0]!.n;
    expect(await seesTemplate(w.b.general)).toBe(1); // staff may start it
    expect(await seesVersion(w.b.general)).toBe(1);
    expect(await seesTemplate(mine)).toBe(1); // assigned to them
    expect(await seesVersion(mine)).toBe(1);
    expect(await seesTemplate(hidden)).toBe(0);
    expect(await seesVersion(hidden)).toBe(0);
    expect((await ok("b", "emp2", `SELECT count(*)::int AS n FROM form_fields`))[0]!.n).toBe(0); // the working copy stays HR's
    expect((await ok("a", "emp2", `SELECT count(*)::int AS n FROM form_templates WHERE organization_id = $1`, [w.b.org]))[0]!.n).toBe(0);
    // Republishing adds a version the filler does not need: they still see only the one pinned to their work.
    await ok("b", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [mine, JSON.stringify([{ key: "clean", label: "Clean?", type: "YES_NO" }])]);
    await ok("b", "hr", `SELECT app_form_publish($1::uuid)`, [mine]);
    expect(await seesVersion(mine)).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // Final review fixes (migration 20261129000600_internal_forms_review_fixes)
  // ---------------------------------------------------------------------------
  it("HR cannot change whether a form is reviewed once work exists on it (final review, Important 1)", async () => {
    const tpl = await template("b", "Locked review", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
    const upd = (review: string) => as("b", "hr", `SELECT app_form_update_template($1, 'Locked review 2', NULL, 'HR_ASSIGNS', 'OUTLET', $2)::text`, [tpl, review]);
    expect((await upd("NONE")).error).toBeUndefined(); // no work yet: still free
    expect((await upd("HR_REVIEW")).error).toBeUndefined();
    await assign("b", tpl, "emp", w.b.outlet, null);
    expect((await upd("NONE")).error).toMatch(/form_review_locked/);
    expect((await upd("HR_REVIEW")).error).toBeUndefined(); // other details can still change
    expect((await raw.query(`SELECT title, review FROM form_templates WHERE id = $1`, [tpl])).rows[0]).toEqual({ title: "Locked review 2", review: "HR_REVIEW" });
  });

  it("the subject of a check, or HR who raised a form, cannot cancel it or its assignment (final review, Important 2)", async () => {
    const aboutSa = await assign("a", w.a.check, "emp", w.a.outlet, w.a.e.sa);
    expect((await as("a", "sa", `SELECT app_iform_cancel_assignment($1, 'Not needed')::text`, [aboutSa])).error).toMatch(/own_form/);
    const s = await start("a", "emp", aboutSa);
    expect((await saveDraft("a", "emp", s, { clean: true })).error).toBeUndefined();
    expect((await submit("a", "emp", s, 0)).error).toBeUndefined();
    expect((await as("a", "sa", `SELECT app_iform_cancel($1, 'Remove it')::text`, [s])).error).toMatch(/own_form/);
    expect((await sub(s)).status).toBe("SUBMITTED");
    expect((await as("a", "hr", `SELECT app_iform_cancel($1, 'Wrong person')::text`, [s])).error).toBeUndefined();
    // HR who filled in an audit themselves cannot cancel it after submitting; another HR person can.
    const own = await submitted("a", w.a.audit, "hr", w.a.outlet);
    expect((await as("a", "hr", `SELECT app_iform_cancel($1, 'Mine')::text`, [own.s])).error).toMatch(/own_form/);
    expect((await as("a", "sa", `SELECT app_iform_cancel($1, 'Duplicate')::text`, [own.s])).error).toBeUndefined();
  });

  it("does not show a reviewer a check about themselves; other reviewers still see it (WP1 F2)", async () => {
    const counts = async (who: Who) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count("a", who, t)])));
    const [hrBefore, saBefore] = [await counts("hr"), await counts("sa")];
    const about = await rawRecord("a", w.a.check, "emp", w.a.e.hr); // the HR Manager is the person checked
    const [hrAfter, saAfter] = [await counts("hr"), await counts("sa")];
    for (const t of TABLES) {
      expect(hrAfter[t], t).toBe(hrBefore[t]);
      expect(saAfter[t], t).toBe(saBefore[t] + 1);
    }
    expect((await ok("a", "emp", `SELECT id FROM internal_form_submissions WHERE id = $1`, [about.s])).length).toBe(1); // the filler keeps it
    // A voucher names its requester as the employee: that never hides it from an HR requester's fellow reviewers or from them.
    const v = (await raw.query(`SELECT count(*)::int AS n FROM internal_form_submissions WHERE organization_id = $1 AND purpose = 'VOUCHER' AND subject_employee_id = $2`, [w.a.org, w.a.e.hr])).rows[0].n as number;
    expect(Number((await ok("a", "hr", `SELECT count(*)::int AS n FROM internal_form_submissions WHERE purpose = 'VOUCHER' AND subject_employee_id = $1`, [w.a.e.hr]))[0]!.n)).toBe(v);
  });

  it("a supervision check is never filled in by the person it is about (WP1 F5)", async () => {
    expect((await as("a", "hr", `SELECT app_iform_assign($1, $2, $3, $2, NULL)::text`, [w.a.check, w.a.e.emp, w.a.outlet])).error).toMatch(/form_filler_is_subject/);
    // Reassigning cannot hand it to that person either.
    const a = await assign("a", w.a.check, "emp2", w.a.outlet, w.a.e.emp);
    await raw.query(`UPDATE employees SET member_id = NULL WHERE id = $1`, [w.a.e.emp2]);
    try {
      expect((await as("a", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.a.e.emp])).error).toMatch(/form_filler_is_subject/);
      expect((await as("a", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.a.e.sa])).error).toBeUndefined();
    } finally {
      await raw.query(`UPDATE employees SET member_id = $2 WHERE id = $1`, [w.a.e.emp2, w.a.member.emp2]);
    }
    // Nor can staff start one about themselves; about a colleague is fine, and so is a general form about oneself.
    const selfCheck = await template("a", "Peer check", "SUPERVISION_CHECK", "STAFF_STARTS", "EMPLOYEE", "HR_REVIEW");
    expect((await as("a", "emp", `SELECT app_iform_start_own($1, NULL, $2)::text`, [selfCheck, w.a.e.emp])).error).toMatch(/form_filler_is_subject/);
    expect((await as("a", "emp", `SELECT app_iform_start_own($1, NULL, $2)::text`, [selfCheck, w.a.e.emp2])).error).toBeUndefined();
    const declaration = await template("a", "Declaration", "GENERAL", "STAFF_STARTS", "EMPLOYEE", "NONE");
    expect((await as("a", "emp", `SELECT app_iform_start_own($1, NULL, $2)::text`, [declaration, w.a.e.emp])).error).toBeUndefined();
  });

  it("assign, reassign and start-own are their earlier bodies plus only the marked check-subject line", async () => {
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const block = /[ \t]*-- BEGIN check-subject change[\s\S]*?-- END check-subject change[^\n]*\n/;
    const cases: [string, string, string][] = [
      ["app_iform_assign(uuid, uuid, uuid, uuid, date)", "20261129000300_internal_forms_functions", `CREATE FUNCTION "app_iform_assign"(`],
      ["app_iform_reassign(uuid, uuid)", "20261129000600_internal_forms_review_fixes", `CREATE OR REPLACE FUNCTION "app_iform_reassign"(`],
      ["app_iform_start_own(uuid, uuid, uuid)", "20261130000300_vouchers_functions", `CREATE OR REPLACE FUNCTION "app_iform_start_own"(`],
    ];
    for (const [sig, dir, head] of cases) {
      const live = (await raw.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [sig])).rows[0].d as string;
      expect(live, sig).toMatch(block);
      const sql = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", dir, "migration.sql"), "utf8");
      expect(sql.lastIndexOf(head), sig).toBeGreaterThan(-1);
      expect(norm(body(live.replace(block, ""))), sig).toBe(norm(body(sql.slice(sql.lastIndexOf(head)))));
    }
  });

  it("HR can reassign at once when the filler has left, without waiting for the daily job (final review, Important 3)", async () => {
    const a = await assign("a", w.a.audit, "emp2", w.a.outlet, null);
    expect((await as("a", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.a.e.emp])).error).toMatch(/form_bad_transition/); // still here
    await raw.query(`UPDATE employees SET member_id = NULL WHERE id = $1`, [w.a.e.emp2]);
    try {
      expect((await as("a", "hr", `SELECT app_iform_reassign($1, $2)::text`, [a, w.a.e.emp])).error).toBeUndefined();
      expect((await raw.query(`SELECT status::text, filler_employee_id FROM internal_form_assignments WHERE id = $1`, [a])).rows[0])
        .toEqual({ status: "OPEN", filler_employee_id: w.a.e.emp });
      expect((await raw.query(`SELECT kind::text FROM internal_form_events WHERE assignment_id = $1 ORDER BY created_at`, [a])).rows.map((x) => x.kind))
        .toEqual(["ASSIGNED", "FILLER_UNAVAILABLE", "REASSIGNED"]);
    } finally {
      await raw.query(`UPDATE employees SET member_id = $2 WHERE id = $1`, [w.a.e.emp2, w.a.member.emp2]);
    }
  });
});
