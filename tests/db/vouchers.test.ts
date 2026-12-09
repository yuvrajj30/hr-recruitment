// Form Builder, step 3: vouchers (expense claims), against the DISPOSABLE test database only.
// Plan: docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md; design §6.1-§6.5, D1-D3, D10, D12.
// As the app's restricted account through real session tokens (row-level security and function rights apply), plus
// maintenance mode for the daily job.
import { randomBytes } from "node:crypto";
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

describe.skipIf(!enabled)("vouchers (test database)", { timeout: 120_000 }, () => {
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
        user[who] = (await owner.user.create({ data: { email: `${who}-${k}-${rnd()}@vouchers.example.test`, name: `${who.toUpperCase()} ${k}` } })).id;
        userIds.push(user[who]);
      }
      const org = await owner.organization.create({ data: { slug: `vouchers-${k}-${rnd()}${rnd()}`, name: `Forms ${k}`, ownerUserId: user.sa, timezone: "Asia/Kolkata" } });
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
          VALUES ($1, $2, $3, '2026-01-01', $4, $5, now()) RETURNING id`, [org.id, `VC-${who}-${rnd()}`.toUpperCase(), `Person ${who} ${k}`, outlet, who === "nologin" ? null : member[who]])).rows[0].id;
      }
      w[k] = { org: org.id, user, member, outlet, outlet2, e, audit: "", check: "", general: "" };
      w[k].audit = await template(k, "Opening checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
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

  it("knows the voucher statuses, events, notifications and permissions", async () => {
    const labels = async (t: string) => (await raw.query(`SELECT unnest(enum_range(NULL::"${t}"))::text AS v`)).rows.map((r) => r.v);
    expect(await labels("InternalSubmissionStatus")).toEqual(expect.arrayContaining(["PENDING_APPROVAL", "APPROVED", "REJECTED", "PAID"]));
    expect(await labels("InternalEventKind")).toEqual(expect.arrayContaining(["APPROVED", "REJECTED", "PAID", "PAYMENT_CORRECTED"]));
    expect(await labels("NotificationType")).toEqual(expect.arrayContaining(["VOUCHER_SUBMITTED", "VOUCHER_APPROVED", "VOUCHER_REJECTED", "VOUCHER_CHANGES_REQUESTED", "VOUCHER_PAID"]));
    expect(await labels("VoucherPaymentKind")).toEqual(["PAID", "CORRECTION"]);
    const holders = async (key: string) => (await raw.query(`SELECT DISTINCT r.key FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id WHERE p.key = $1 ORDER BY r.key`, [key])).rows.map((r) => r.key);
    expect(await holders("voucher:approve")).toEqual(["HR_MANAGER", "SUPER_ADMIN"]);
    expect(await holders("voucher:pay")).toEqual(["HR_MANAGER", "SUPER_ADMIN"]);
  });

  // ---------------------------------------------------------------------------
  // Task 2: tables, trigger and policies (migration 20261130000200_vouchers_tables)
  // ---------------------------------------------------------------------------
  const VOUCHER_FIELDS = [
    { key: "amount", label: "Amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } },
    { key: "spent_on", label: "Date spent", type: "DATE", required: true, config: { role: "voucher_date" } },
    { key: "what", label: "What for", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } },
    { key: "category", label: "Category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } },
    { key: "receipt", label: "Receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } },
  ];
  const voucherTemplates = {} as Record<K, string>;
  async function voucherTemplate(k: K): Promise<string> {
    if (voucherTemplates[k]) return voucherTemplates[k];
    const id = (await ok(k, "hr", `SELECT app_form_create_template('Petty cash', NULL, 'INTERNAL', 'VOUCHER', 'STAFF_STARTS', 'OUTLET', 'APPROVAL')::text AS id`))[0]!.id as string;
    await ok(k, "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [id, JSON.stringify(VOUCHER_FIELDS)]);
    await ok(k, "hr", `SELECT app_form_publish($1::uuid)`, [id]);
    voucherTemplates[k] = id;
    return id;
  }
  // A voucher written straight by the owner account (the functions come in Task 4).
  async function rawVoucher(k: K, who: Who) {
    const tpl = await voucherTemplate(k);
    const v = await versionOf(tpl);
    return (await raw.query(`INSERT INTO internal_form_submissions (organization_id, template_id, version_id, purpose, raised_by_user_id,
        requester_employee_id, requester_user_id, subject_outlet_id, subject_employee_id, subject_label)
      VALUES ($1, $2, $3, 'VOUCHER', $4, $5, $4, $6, $5, 'Main') RETURNING id`, [w[k].org, tpl, v, w[k].user[who], w[k].e[who], w[k].outlet])).rows[0].id as string;
  }
  const answers = (amount: string, day: string) => JSON.stringify({ amount, spent_on: day, what: "Milk", category: "supplies", receipt: [] });

  it("gives the app account SELECT only on voucher_approvals and voucher_payments", async () => {
    const r = await raw.query(`SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p FROM information_schema.table_privileges
      WHERE grantee = 'hr_runtime' AND table_schema = 'public' AND table_name IN ('voucher_approvals', 'voucher_payments') GROUP BY table_name ORDER BY table_name`);
    expect(r.rows).toEqual([{ table_name: "voucher_approvals", p: "SELECT" }, { table_name: "voucher_payments", p: "SELECT" }]);
  });

  it("refuses a voucher revision whose amount or date differs from its answers, and a non-voucher revision with an amount", async () => {
    const s = await rawVoucher("a", "emp");
    const ins = (rev: number, amount: string | null, day: string | null, a: string) => rawError(`INSERT INTO internal_form_revisions (organization_id,
      submission_id, revision, answers, amount, spent_on) VALUES ($1, $2, $3, $4::jsonb, $5::numeric, $6::date)`, [w.a.org, s, rev, a, amount, day]);
    expect(await ins(1, "100.00", "2026-11-28", answers("120.00", "2026-11-28"))).toMatch(/voucher_amount_mismatch/);
    expect(await ins(1, "120.00", "2026-11-27", answers("120.00", "2026-11-28"))).toMatch(/voucher_amount_mismatch/);
    expect(await ins(1, null, null, answers("120.00", "2026-11-28"))).toMatch(/voucher_amount_mismatch|check/);
    expect(await ins(1, "120.00", "2026-11-28", answers("120", "2026-11-28"))).toBeUndefined();
    const audit = (await raw.query(`INSERT INTO internal_form_submissions (organization_id, template_id, version_id, purpose, raised_by_user_id,
        requester_employee_id, subject_outlet_id, subject_label) VALUES ($1, $2, $3, 'OUTLET_AUDIT', $4, $5, $6, 'Main') RETURNING id`,
      [w.a.org, w.a.audit, await versionOf(w.a.audit), w.a.user.emp, w.a.e.emp, w.a.outlet])).rows[0].id;
    expect(await rawError(`INSERT INTO internal_form_revisions (organization_id, submission_id, revision, answers, amount, spent_on)
      VALUES ($1, $2, 1, '{}', 5, '2026-11-28')`, [w.a.org, audit])).toMatch(/voucher_amount_mismatch/);
  });

  it("keeps approvals and payments append-only, even for the owner account", async () => {
    const s = await rawVoucher("a", "emp");
    await raw.query(`INSERT INTO internal_form_revisions (organization_id, submission_id, revision, answers, amount, spent_on) VALUES ($1, $2, 1, $3::jsonb, 50, '2026-11-28')`,
      [w.a.org, s, answers("50.00", "2026-11-28")]);
    await raw.query(`INSERT INTO voucher_approvals (organization_id, submission_id, revision, approver_user_id) VALUES ($1, $2, 1, $3)`, [w.a.org, s, w.a.user.hr]);
    await raw.query(`INSERT INTO voucher_payments (organization_id, submission_id, kind, paid_on, reference, recorded_by_user_id) VALUES ($1, $2, 'PAID', '2026-11-28', 'UPI 123', $3)`,
      [w.a.org, s, w.a.user.sa]);
    expect(await rawError(`UPDATE voucher_approvals SET revision = 2 WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`DELETE FROM voucher_approvals WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`UPDATE voucher_payments SET reference = 'x' WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`DELETE FROM voucher_payments WHERE submission_id = $1`, [s])).toMatch(/append-only/);
    expect(await rawError(`INSERT INTO voucher_approvals (organization_id, submission_id, revision, approver_user_id) VALUES ($1, $2, 1, $3)`,
      [w.a.org, s, w.a.user.hr])).toMatch(/duplicate key|unique/);
    expect(await rawError(`INSERT INTO voucher_payments (organization_id, submission_id, kind, paid_on, reference) VALUES ($1, $2, 'PAID', '2026-11-28', '')`,
      [w.a.org, s])).toMatch(/check/);
  });

  it("pays a voucher once and moves its status only along the steps the functions use, even for the owner (F4)", async () => {
    const s = await rawVoucher("a", "emp");
    const to = (status: string) => rawError(`UPDATE internal_form_submissions SET status = $2::"InternalSubmissionStatus" WHERE id = $1`, [s, status]);
    const pay = (kind: string, ref: string, note: string | null) => rawError(`INSERT INTO voucher_payments (organization_id, submission_id, kind, paid_on, reference, note)
      VALUES ($1, $2, $3::"VoucherPaymentKind", '2026-11-28', $4, $5)`, [w.a.org, s, kind, ref, note]);
    await raw.query(`INSERT INTO internal_form_revisions (organization_id, submission_id, revision, answers, amount, spent_on) VALUES ($1, $2, 1, $3::jsonb, 50, '2026-11-28')`,
      [w.a.org, s, answers("50.00", "2026-11-28")]);
    // A revision needs a number (the status stays DRAFT, so the guard does not look at this).
    await raw.query(`UPDATE internal_form_submissions SET current_revision = 1, number = 'VCH-2099-' || lpad((abs(hashtext(id::text)) % 100000000)::text, 8, '0') WHERE id = $1`, [s]);
    // From a draft: none of the later steps, and nothing a form (not a voucher) uses.
    for (const status of ["APPROVED", "REJECTED", "PAID", "SUBMITTED", "REVIEWED"]) expect(await to(status), status).toMatch(/form_bad_transition/);
    expect(await pay("CORRECTION", "UPI 1", "Wrong reference")).toMatch(/form_bad_transition/); // nothing to correct yet
    expect(await to("PENDING_APPROVAL")).toBeUndefined();
    expect(await to("APPROVED")).toMatch(/form_bad_transition/); // no approval of this revision recorded
    await raw.query(`INSERT INTO voucher_approvals (organization_id, submission_id, revision, approver_user_id) VALUES ($1, $2, 1, $3)`, [w.a.org, s, w.a.user.hr]);
    expect(await to("APPROVED")).toBeUndefined();
    expect(await to("PAID")).toMatch(/form_bad_transition/); // no payment recorded
    expect(await pay("PAID", "UPI 1", null)).toBeUndefined();
    expect(await to("PAID")).toBeUndefined();
    expect(await pay("PAID", "UPI 2", null)).toMatch(/voucher_payments_one_paid_per_submission|duplicate key/); // paid once
    expect(await pay("CORRECTION", "UPI 3", "Reference corrected")).toBeUndefined();
    expect(await pay("CORRECTION", "UPI 4", "Corrected again")).toBeUndefined();
    for (const status of ["CANCELLED", "APPROVED", "DRAFT"]) expect(await to(status), status).toMatch(/form_bad_transition/); // PAID is final
    expect(await rawError(`UPDATE internal_form_submissions SET updated_at = now() WHERE id = $1`, [s])).toBeUndefined(); // same status: untouched
  });

  it("shows vouchers to approvers and payers and the person who raised them, and to no colleague", async () => {
    const s = await rawVoucher("b", "emp");
    const sees = async (who: Who) => (await ok("b", who, `SELECT count(*)::int AS n FROM internal_form_submissions WHERE id = $1`, [s]))[0]!.n;
    expect(await sees("emp")).toBe(1);
    expect(await sees("hr")).toBe(1);
    expect(await sees("emp2")).toBe(0);
    expect((await ok("a", "hr", `SELECT count(*)::int AS n FROM internal_form_submissions WHERE id = $1`, [s]))[0]!.n).toBe(0);
    // The rule for holders of voucher:approve or voucher:pay who are not HR: vouchers only, nothing else of the internal forms.
    const q = (await raw.query(`SELECT qual FROM pg_policies WHERE tablename = 'internal_form_submissions' AND policyname = 'voucher_readers'`)).rows[0]?.qual as string;
    expect(q).toMatch(/purpose = 'VOUCHER'/);
    expect(q).toMatch(/voucher:approve/);
    expect(q).toMatch(/voucher:pay/);
    for (const t of ["voucher_approvals", "voucher_payments"]) {
      expect((await raw.query(`SELECT count(*)::int AS n FROM pg_policies WHERE tablename = $1`, [t])).rows[0].n, t).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // Task 4: voucher functions (migration 20261130000300_vouchers_functions)
  // ---------------------------------------------------------------------------
  const sha = "c".repeat(64);
  const today = async () => (await raw.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d as string;
  const yearNow = async () => Number((await today()).slice(0, 4));
  const sub = async (id: string) => (await raw.query(`SELECT * FROM internal_form_submissions WHERE id = $1`, [id])).rows[0];
  const raiseOwn = async (k: K, who: Who, outlet = w[k].outlet) =>
    (await ok(k, who, `SELECT app_iform_start_own($1, $2, NULL)::text AS id`, [await voucherTemplate(k), outlet]))[0]!.id as string;
  // Fills in a voucher (with a receipt) as the person who raised it.
  async function fill(k: K, who: Who, s: string, amount = "120.00", what = "Milk for the outlet") {
    const receipt = (await ok(k, who, `SELECT app_iform_add_file($1, 'receipt', $2, 'r.jpg', 'image/jpeg', 100, $3)::text AS id`,
      [s, `forms/2026/${crypto.randomUUID()}`, sha]))[0]!.id as string;
    await ok(k, who, `SELECT app_iform_save_draft($1, $2::jsonb)::text`, [s, JSON.stringify({ amount, spent_on: await today(), what, category: "supplies", receipt: [receipt] })]);
  }
  const submitV = (k: K, who: Who, s: string, rev: number) => as(k, who, `SELECT app_iform_submit($1, $2) AS n`, [s, rev]);
  async function pending(k: K, who: Who, amount = "120.00") {
    const s = await raiseOwn(k, who);
    await fill(k, who, s, amount);
    const r = await submitV(k, who, s, 0);
    expect(r.error).toBeUndefined();
    return s;
  }
  const approve = (k: K, who: Who, s: string, rev: number) => as(k, who, `SELECT app_voucher_approve($1, $2)::text`, [s, rev]);
  const pay = (k: K, who: Who, s: string, rev: number, day: string, ref = "UPI 4411") =>
    as(k, who, `SELECT app_voucher_mark_paid($1, $2, $3::date, $4)::text`, [s, rev, day, ref]);
  const told = async (s: string, type: string) =>
    (await raw.query(`SELECT recipient_user_id AS u FROM notifications WHERE internal_submission_id = $1 AND type = $2`, [s, type])).rows.map((x) => x.u).sort();

  it("staff raise a voucher with a receipt; it is numbered VCH-YYYY-0001, waits for approval and tells the approvers", async () => {
    const s = await pending("b", "emp");
    expect(await sub(s)).toMatchObject({ status: "PENDING_APPROVAL", number: `VCH-${await yearNow()}-0001`, current_revision: 1,
      subject_outlet_id: w.b.outlet, subject_employee_id: w.b.e.emp, requester_user_id: w.b.user.emp });
    expect((await sub(s)).subject_label).toMatch(/^Main · Person emp b \(VC-EMP-/);
    const rev = (await raw.query(`SELECT amount::text, spent_on::text FROM internal_form_revisions WHERE submission_id = $1`, [s])).rows[0];
    expect(rev).toEqual({ amount: "120.00", spent_on: await today() });
    expect(await told(s, "VOUCHER_SUBMITTED")).toEqual([w.b.user.hr, w.b.user.sa].sort());
  });

  it("an approver approves the revision they saw; after changes are asked and a new amount sent, the old revision is stale", async () => {
    const s = await pending("a", "emp", "300.00");
    expect((await as("a", "hr", `SELECT app_voucher_request_changes($1, 1, ' ')::text`, [s])).error).toMatch(/reason_required/);
    expect((await as("a", "hr", `SELECT app_voucher_request_changes($1, 1, 'Attach the full receipt')::text`, [s])).error).toBeUndefined();
    expect((await sub(s)).status).toBe("CHANGES_REQUESTED");
    await fill("a", "emp", s, "450.00");
    expect((await submitV("a", "emp", s, 1)).error).toBeUndefined();
    expect((await approve("a", "sa", s, 1)).error).toMatch(/stale_revision/); // opened before the new amount
    expect((await approve("a", "sa", s, 2)).error).toBeUndefined();
    expect(await sub(s)).toMatchObject({ status: "APPROVED", current_revision: 2 });
    expect((await raw.query(`SELECT revision, approver_user_id FROM voucher_approvals WHERE submission_id = $1`, [s])).rows)
      .toEqual([{ revision: 2, approver_user_id: w.a.user.sa }]);
    expect((await approve("a", "hr", s, 2)).error).toMatch(/stale_revision/); // already decided
  });

  it("nobody approves, rejects or pays a voucher they raised or that is theirs; employees cannot decide at all", async () => {
    const own = await pending("a", "hr"); // HR raised their own expense
    expect((await approve("a", "hr", own, 1)).error).toMatch(/own_voucher/);
    expect((await as("a", "hr", `SELECT app_voucher_reject($1, 1, 'No')::text`, [own])).error).toMatch(/own_voucher/);
    expect((await approve("a", "sa", own, 1)).error).toBeUndefined();
    expect((await pay("a", "hr", own, 1, await today())).error).toMatch(/own_voucher/);
    expect((await pay("a", "sa", own, 1, await today())).error).toBeUndefined(); // the approver may also pay (D3)
    const other = await pending("a", "emp2");
    expect((await approve("a", "emp2", other, 1)).error).toMatch(/not allowed/);
    expect((await approve("a", "emp", other, 1)).error).toMatch(/not allowed/);
    // HR raises a voucher for an employee without a login: HR may not decide it; the employee hears nothing (no login).
    const forNoLogin = (await ok("a", "hr", `SELECT app_voucher_raise_for($1, $2, $3)::text AS id`, [await voucherTemplate("a"), w.a.e.nologin, w.a.outlet]))[0]!.id as string;
    expect(await sub(forNoLogin)).toMatchObject({ raised_by_user_id: w.a.user.hr, requester_employee_id: w.a.e.nologin, requester_user_id: null });
    await fill("a", "hr", forNoLogin, "75.50");
    expect((await submitV("a", "hr", forNoLogin, 0)).error).toBeUndefined();
    expect(await told(forNoLogin, "VOUCHER_SUBMITTED")).toEqual([w.a.user.sa]);
    expect((await approve("a", "hr", forNoLogin, 1)).error).toMatch(/own_voucher/);
    expect((await approve("a", "sa", forNoLogin, 1)).error).toBeUndefined();
    expect(await told(forNoLogin, "VOUCHER_APPROVED")).toEqual([w.a.user.hr]);
  });

  it("the approver may also mark it paid; payment needs a date not in the future and a reference; a correction is appended", async () => {
    const s = await pending("b", "emp2", "999.99");
    expect((await pay("b", "hr", s, 1, await today())).error).toMatch(/stale_revision|form_bad_transition/); // not approved yet
    expect((await approve("b", "hr", s, 1)).error).toBeUndefined();
    const tomorrow = (await raw.query(`SELECT ($1::date + 1)::text AS d`, [await today()])).rows[0].d;
    expect((await pay("b", "hr", s, 1, tomorrow)).error).toMatch(/voucher_bad_payment/);
    expect((await pay("b", "hr", s, 1, await today(), "  ")).error).toMatch(/voucher_bad_payment/);
    expect((await pay("b", "emp", s, 1, await today())).error).toMatch(/not allowed/);
    expect((await pay("b", "hr", s, 1, await today())).error).toBeUndefined();
    expect((await sub(s)).status).toBe("PAID");
    expect(await told(s, "VOUCHER_PAID")).toEqual([w.b.user.emp2]);
    const today_ = await today();
    const fixOn = (note: string | null) => as("b", "sa", `SELECT app_voucher_correct_payment($1, $2::date, 'UPI 4412', $3)::text`, [s, today_, note]);
    expect((await fixOn(null)).error).toMatch(/reason_required/);
    expect((await fixOn("Wrong UPI reference")).error).toBeUndefined();
    expect((await raw.query(`SELECT kind::text, reference FROM voucher_payments WHERE submission_id = $1 ORDER BY created_at`, [s])).rows)
      .toEqual([{ kind: "PAID", reference: "UPI 4411" }, { kind: "CORRECTION", reference: "UPI 4412" }]);
    expect((await raw.query(`SELECT kind::text FROM internal_form_events WHERE submission_id = $1 ORDER BY created_at`, [s])).rows.map((x) => x.kind))
      .toEqual(["SUBMITTED", "APPROVED", "PAID", "PAYMENT_CORRECTED"]);
  });

  it("two approvers at the same moment: one approval, the other stale_revision", async () => {
    const s = await pending("a", "emp");
    const [r1, r2] = await Promise.all([run(rt, "a", "hr", `SELECT app_voucher_approve($1, 1)::text`, [s]), run(rt2, "a", "sa", `SELECT app_voucher_approve($1, 1)::text`, [s])]);
    expect([r1.error, r2.error].filter(Boolean)).toHaveLength(1);
    expect([r1.error, r2.error].find(Boolean)).toMatch(/stale_revision/);
    expect((await raw.query(`SELECT count(*)::int AS n FROM voucher_approvals WHERE submission_id = $1`, [s])).rows[0].n).toBe(1);
  });

  it("a voucher whose only possible approver is the requester waits, is listed as waiting, and the requester can cancel it", async () => {
    // In organisation b, the HR Manager's membership is suspended for the test: the Super Admin is then the only approver,
    // and the Super Admin raises the voucher (an organisation always keeps an active Super Admin).
    await raw.query(`UPDATE organization_members SET status = 'SUSPENDED' WHERE id = $1`, [w.b.member.hr]);
    try {
      const s = await pending("b", "sa", "50.00");
      expect(await told(s, "VOUCHER_SUBMITTED")).toEqual([]);
      const waiting = (await ok("b", "sa", `SELECT submission_id::text AS id FROM app_voucher_waiting_for_approver()`)).map((r) => r.id);
      expect(waiting).toContain(s);
      expect((await as("b", "sa", `SELECT app_iform_cancel($1, NULL)::text`, [s])).error).toBeUndefined();
      expect((await sub(s)).status).toBe("CANCELLED");
    } finally {
      await raw.query(`UPDATE organization_members SET status = 'ACTIVE' WHERE id = $1`, [w.b.member.hr]);
    }
    expect((await as("b", "emp", `SELECT * FROM app_voucher_waiting_for_approver()`)).error).toMatch(/not allowed/);
  });

  it("HR raises a voucher for an employee without a login, not for one with a login, and not as an employee", async () => {
    const tpl = await voucherTemplate("b");
    expect((await as("b", "hr", `SELECT app_voucher_raise_for($1, $2, $3)::text`, [tpl, w.b.e.emp, w.b.outlet])).error).toMatch(/employee_has_login/);
    expect((await as("b", "emp", `SELECT app_voucher_raise_for($1, $2, $3)::text`, [tpl, w.b.e.nologin, w.b.outlet])).error).toMatch(/not allowed/);
    expect((await as("b", "hr", `SELECT app_voucher_raise_for($1, $2, NULL)::text`, [tpl, w.b.e.nologin])).error).toMatch(/form_bad_subject/);
    expect((await as("b", "hr", `SELECT app_voucher_raise_for($1, $2, $3)::text`, [w.b.audit, w.b.e.nologin, w.b.outlet])).error).toMatch(/form_not_assignable/);
    expect((await as("b", "hr", `SELECT app_voucher_raise_for($1, $2, $3)::text`, [tpl, w.b.e.nologin, w.b.outlet])).error).toBeUndefined();
  });

  it("a requester who left: pending and approved vouchers can still be decided and paid; a new revision cannot be sent", async () => {
    const waitingOne = await pending("b", "emp");
    const backOne = await pending("b", "emp");
    expect((await as("b", "hr", `SELECT app_voucher_request_changes($1, 1, 'Wrong outlet')::text`, [backOne])).error).toBeUndefined();
    await raw.query(`UPDATE employees SET member_id = NULL WHERE id = $1`, [w.b.e.emp]);
    try {
      expect((await approve("b", "hr", waitingOne, 1)).error).toBeUndefined();
      expect((await pay("b", "sa", waitingOne, 1, await today())).error).toBeUndefined();
      expect((await submitV("b", "emp", backOne, 1)).error).toMatch(/filler_unavailable/);
    } finally {
      await raw.query(`UPDATE employees SET member_id = $2 WHERE id = $1`, [w.b.e.emp, w.b.member.emp]);
    }
  });

  it("HR cancels an approved voucher with a reason; nobody cancels a paid or rejected one", async () => {
    const approved = await pending("a", "emp2");
    expect((await approve("a", "hr", approved, 1)).error).toBeUndefined();
    expect((await as("a", "emp2", `SELECT app_iform_cancel($1, NULL)::text`, [approved])).error).toMatch(/form_bad_transition/);
    expect((await as("a", "sa", `SELECT app_iform_cancel($1, NULL)::text`, [approved])).error).toMatch(/reason_required/);
    expect((await as("a", "sa", `SELECT app_iform_cancel($1, 'Paid from the till instead')::text`, [approved])).error).toBeUndefined();
    const rejected = await pending("a", "emp2");
    expect((await as("a", "hr", `SELECT app_voucher_reject($1, 1, NULL)::text`, [rejected])).error).toMatch(/reason_required/);
    expect((await as("a", "hr", `SELECT app_voucher_reject($1, 1, 'Personal expense')::text`, [rejected])).error).toBeUndefined();
    expect((await as("a", "sa", `SELECT app_iform_cancel($1, 'x')::text`, [rejected])).error).toMatch(/form_bad_transition/);
    expect((await approve("a", "sa", rejected, 1)).error).toMatch(/stale_revision/);
  });

  it("a voucher form must be about an outlet", async () => {
    expect((await as("a", "hr", `SELECT app_form_create_template('Bad voucher', NULL, 'INTERNAL', 'VOUCHER', 'STAFF_STARTS', 'NONE', 'APPROVAL')::text`)).error)
      .toMatch(/form_bad_settings/);
  });

  it("voucher notifications carry the number and amount only", async () => {
    const s = await raiseOwn("a", "emp");
    await fill("a", "emp", s, "64.00", "SECRET-DESCRIPTION");
    expect((await submitV("a", "emp", s, 0)).error).toBeUndefined();
    expect((await as("a", "hr", `SELECT app_voucher_reject($1, 1, 'SECRET-REASON')::text`, [s])).error).toBeUndefined();
    const all = (await raw.query(`SELECT subject, body FROM notifications WHERE internal_submission_id = $1`, [s])).rows;
    expect(JSON.stringify(all)).not.toMatch(/SECRET|supplies/);
    expect(JSON.stringify(all)).toMatch(/VCH-\d{4}-\d{4}/);
    expect(JSON.stringify(all)).toMatch(/64\.00/);
  });
});
