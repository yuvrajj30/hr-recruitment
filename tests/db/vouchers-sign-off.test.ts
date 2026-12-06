// Form Builder, step 3b: sign-off vouchers (no payment), against the DISPOSABLE test database only.
// Plan: docs/superpowers/plans/2026-12-03-voucher-sign-off.md; spec docs/superpowers/specs/2026-12-02-voucher-sign-off-design.md.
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

describe.skipIf(!enabled)("sign-off vouchers (test database)", { timeout: 120_000 }, () => {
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
        user[who] = (await owner.user.create({ data: { email: `${who}-${k}-${rnd()}@signoff.example.test`, name: `${who.toUpperCase()} ${k}` } })).id;
        userIds.push(user[who]);
      }
      const org = await owner.organization.create({ data: { slug: `signoff-${k}-${rnd()}${rnd()}`, name: `Forms ${k}`, ownerUserId: user.sa, timezone: "Asia/Kolkata" } });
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
          VALUES ($1, $2, $3, '2026-01-01', $4, $5, now()) RETURNING id`, [org.id, `SO-${who}-${rnd()}`.toUpperCase(), `Person ${who} ${k}`, outlet, who === "nologin" ? null : member[who]])).rows[0].id;
      }
      w[k] = { org: org.id, user, member, outlet, outlet2, e, audit: "", check: "", general: "" };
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

  const DESCRIPTION = { key: "what", label: "What happened", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } };
  const OPT_AMOUNT = { key: "amount", label: "Value", type: "AMOUNT", required: false, config: { role: "voucher_amount" } };
  const PAY_FIELDS = [
    { key: "amount", label: "Amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } },
    { key: "spent_on", label: "Date spent", type: "DATE", required: true, config: { role: "voucher_date" } },
    DESCRIPTION,
    { key: "category", label: "Category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } },
    { key: "receipt", label: "Receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } },
  ];
  const create = async (k: K, review: string, purpose = "VOUCHER", subject = "OUTLET") =>
    as(k, "hr", `SELECT app_form_create_template('Wastage', NULL, 'INTERNAL', $1::"FormPurpose", 'STAFF_STARTS', $2, $3)::text AS id`, [purpose, subject, review]);
  const fieldsAndPublish = async (k: K, id: string, fields: unknown[]) => {
    await ok(k, "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [id, JSON.stringify(fields)]);
    return as(k, "hr", `SELECT app_form_publish($1::uuid)`, [id]);
  };
  async function signOffForm(k: K, fields: unknown[] = [DESCRIPTION, OPT_AMOUNT]): Promise<string> {
    const id = (await create(k, "SIGN_OFF")).rows[0]!.id as string;
    expect((await fieldsAndPublish(k, id, fields)).error).toBeUndefined();
    return id;
  }
  const sub = async (id: string) => (await raw.query(`SELECT * FROM internal_form_submissions WHERE id = $1`, [id])).rows[0];
  const start = async (k: K, who: Who, tpl: string) =>
    (await ok(k, who, `SELECT app_iform_start_own($1, $2, NULL)::text AS id`, [tpl, w[k].outlet]))[0]!.id as string;
  const draft = (k: K, who: Who, s: string, answers: Record<string, unknown>) =>
    ok(k, who, `SELECT app_iform_save_draft($1, $2::jsonb)::text`, [s, JSON.stringify(answers)]);
  const submit = (k: K, who: Who, s: string, rev: number) => as(k, who, `SELECT app_iform_submit($1, $2) AS n`, [s, rev]);
  const approve = (k: K, who: Who, s: string, rev: number) => as(k, who, `SELECT app_voucher_approve($1, $2)::text`, [s, rev]);
  const rev1 = async (s: string) =>
    (await raw.query(`SELECT amount::text, spent_on::text FROM internal_form_revisions WHERE submission_id = $1 AND revision = 1`, [s])).rows[0];

  it("a voucher form may be sign-off; other forms may not", async () => {
    expect((await create("a", "SIGN_OFF")).error).toBeUndefined();
    const id = (await create("a", "APPROVAL")).rows[0]!.id as string;
    expect((await as("a", "hr", `SELECT app_form_update_template($1::uuid, 'Wastage', NULL, 'STAFF_STARTS', 'OUTLET', 'SIGN_OFF')::text`, [id])).error).toBeUndefined();
    expect((await create("a", "SIGN_OFF", "GENERAL", "NONE")).error).toMatch(/form_bad_settings/);
  });

  it("sign-off forms publish with only a required description; payment forms still need every voucher field", async () => {
    await signOffForm("a");
    const noDescription = (await create("a", "SIGN_OFF")).rows[0]!.id as string;
    expect((await fieldsAndPublish("a", noDescription, [OPT_AMOUNT])).error).toMatch(/form_voucher_fields_missing/);
    const optionalDescription = (await create("a", "SIGN_OFF")).rows[0]!.id as string;
    expect((await fieldsAndPublish("a", optionalDescription, [{ ...DESCRIPTION, required: false }])).error).toMatch(/form_voucher_fields_missing/);
    const twoAmounts = (await create("a", "SIGN_OFF")).rows[0]!.id as string;
    expect((await fieldsAndPublish("a", twoAmounts, [DESCRIPTION, OPT_AMOUNT, { ...OPT_AMOUNT, key: "amount2", config: {} }])).error)
      .toMatch(/form_voucher_fields_missing/);
    const payment = (await create("a", "APPROVAL")).rows[0]!.id as string;
    expect((await fieldsAndPublish("a", payment, [DESCRIPTION, OPT_AMOUNT])).error).toMatch(/form_voucher_fields_missing/);
  });

  it("a sign-off voucher goes waiting → signed off and is final; it cannot be paid or cancelled by HR", async () => {
    const s = await start("b", "emp", await signOffForm("b"));
    expect((await sub(s)).needs_payment).toBe(false);
    await draft("b", "emp", s, { what: "Two trays of milk spoiled" });
    expect((await submit("b", "emp", s, 0)).error).toBeUndefined();
    expect((await sub(s)).status).toBe("PENDING_APPROVAL");
    expect(await rev1(s)).toEqual({ amount: null, spent_on: null });
    const submitted = (await raw.query(`SELECT body FROM notifications WHERE internal_submission_id = $1 AND type = 'VOUCHER_SUBMITTED'`, [s])).rows;
    expect(submitted.length).toBeGreaterThan(0);
    expect((await approve("b", "hr", s, 1)).error).toBeUndefined();
    expect((await sub(s)).status).toBe("APPROVED");
    expect((await raw.query(`SELECT count(*)::int AS n FROM voucher_approvals WHERE submission_id = $1`, [s])).rows[0].n).toBe(1);
    const told = (await raw.query(`SELECT subject, body FROM notifications WHERE internal_submission_id = $1 AND type = 'VOUCHER_APPROVED'
      AND recipient_user_id = $2`, [s, w.b.user.emp])).rows;
    expect(told).toEqual([{ subject: `Voucher ${(await sub(s)).number} signed off`, body: "Open it to see the details." }]);
    expect((await as("b", "sa", `SELECT app_voucher_mark_paid($1, 1, CURRENT_DATE, 'UPI 1')::text`, [s])).error).toMatch(/form_bad_transition/);
    expect((await as("b", "hr", `SELECT app_iform_cancel($1, 'Not needed')::text`, [s])).error).toMatch(/form_bad_transition/);
    expect((await sub(s)).status).toBe("APPROVED");
  });

  it("a sign-off amount is kept when given; the raiser may still cancel while it waits", async () => {
    const s = await start("a", "emp", await signOffForm("a"));
    await draft("a", "emp", s, { what: "Broken mug", amount: "450" });
    expect((await submit("a", "emp", s, 0)).error).toBeUndefined();
    expect(await rev1(s)).toEqual({ amount: "450.00", spent_on: null });
    expect((await as("a", "emp", `SELECT app_iform_cancel($1, NULL)::text`, [s])).error).toBeUndefined();
    expect((await sub(s)).status).toBe("CANCELLED");
  });

  it("an optional date left as spaces counts as not given, not as a database error (WP1 F1)", async () => {
    const OPT_DATE = { key: "when", label: "When", type: "DATE", required: false, config: { role: "voucher_date" } };
    const s = await start("a", "emp", await signOffForm("a", [DESCRIPTION, OPT_AMOUNT, OPT_DATE]));
    await draft("a", "emp", s, { what: "Dropped a tray", when: "   " });
    expect((await submit("a", "emp", s, 0)).error).toBeUndefined();
    expect(await rev1(s)).toEqual({ amount: null, spent_on: null });
  });

  it("in-flight vouchers keep their mode: a form with vouchers cannot switch; an untouched one can; the mode never changes", async () => {
    const tpl = (await create("a", "APPROVAL")).rows[0]!.id as string;
    expect((await fieldsAndPublish("a", tpl, PAY_FIELDS)).error).toBeUndefined();
    const switchTo = (id: string, review: string) =>
      as("a", "hr", `SELECT app_form_update_template($1::uuid, 'Wastage', NULL, 'STAFF_STARTS', 'OUTLET', $2)::text`, [id, review]);
    const started = await start("a", "emp", tpl);
    expect((await sub(started)).needs_payment).toBe(true);
    // Published (and in use): the mode is locked (final review fix; form_review_locked would also refuse it).
    expect((await switchTo(tpl, "SIGN_OFF")).error).toMatch(/voucher_mode_locked/);
    const untouched = (await create("a", "APPROVAL")).rows[0]!.id as string;
    expect((await switchTo(untouched, "SIGN_OFF")).error).toBeUndefined();
    expect(await rawError(`UPDATE internal_form_submissions SET needs_payment = false WHERE id = $1`, [started])).toMatch(/voucher_mode_fixed/);
    expect(await rawError(`UPDATE internal_form_submissions SET needs_payment = NULL WHERE id = $1`, [started])).toMatch(/voucher_mode_fixed/);
  });

  it("nobody signs their own sign-off voucher, including one HR raised for an employee without a login", async () => {
    const tpl = await signOffForm("b");
    const s = (await ok("b", "hr", `SELECT app_voucher_raise_for($1, $2, $3)::text AS id`, [tpl, w.b.e.nologin, w.b.outlet]))[0]!.id as string;
    expect((await sub(s)).needs_payment).toBe(false);
    await draft("b", "hr", s, { what: "Comp meal for a regular" });
    expect((await submit("b", "hr", s, 0)).error).toBeUndefined();
    expect((await approve("b", "hr", s, 1)).error).toMatch(/own_voucher/);
    const mine = await start("b", "emp2", tpl);
    await draft("b", "emp2", mine, { what: "Cash short by 20" });
    expect((await submit("b", "emp2", mine, 0)).error).toBeUndefined();
    expect((await approve("b", "emp2", mine, 1)).error).toMatch(/not allowed|permission/);
  });

  it("needs_payment is set for every voucher and only for vouchers", async () => {
    const r = await raw.query(`SELECT count(*) FILTER (WHERE purpose = 'VOUCHER' AND needs_payment IS NULL)::int AS bad_v,
      count(*) FILTER (WHERE purpose <> 'VOUCHER' AND needs_payment IS NOT NULL)::int AS bad_o FROM internal_form_submissions`);
    expect(r.rows[0]).toEqual({ bad_v: 0, bad_o: 0 });
  });

  it("a published voucher form cannot switch between payment and sign-off (final review)", async () => {
    const switchTo = (id: string, review: string) =>
      as("b", "hr", `SELECT app_form_update_template($1::uuid, 'Wastage', NULL, 'STAFF_STARTS', 'OUTLET', $2)::text`, [id, review]);
    const signOff = await signOffForm("b");
    expect((await switchTo(signOff, "APPROVAL")).error).toMatch(/voucher_mode_locked/);
    const paid = (await create("b", "APPROVAL")).rows[0]!.id as string;
    expect((await fieldsAndPublish("b", paid, PAY_FIELDS)).error).toBeUndefined();
    expect((await switchTo(paid, "SIGN_OFF")).error).toMatch(/voucher_mode_locked/);
    // The title and other details can still change; an unpublished form can still switch.
    expect((await switchTo(signOff, "SIGN_OFF")).error).toBeUndefined();
    const draftForm = (await create("b", "SIGN_OFF")).rows[0]!.id as string;
    expect((await switchTo(draftForm, "APPROVAL")).error).toBeUndefined();
  });
});

