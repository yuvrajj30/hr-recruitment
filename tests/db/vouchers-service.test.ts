// Vouchers through the service layer (src/lib/forms/vouchers.ts, src/lib/forms/internal.ts), against the DISPOSABLE test
// database and a temporary file store. The database rules are covered in vouchers.test.ts; this checks what the screens
// rely on: a staff voucher from My forms through approval and payment, the queue, who may act, and notification links.
// Plan: docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md task 5.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditEntry } from "@/lib/auth/audit";
import type { AuthContext } from "@/lib/auth/context";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { listMyNotifications } from "@/lib/notifications/notifications";
import { internalRecords, myForms, saveDraft, startOwn, submitForm, uploadFile } from "@/lib/forms/internal";
import { approveVoucher, markVoucherPaid, staleVoucherCount, voucherDetail, voucherQueue } from "@/lib/forms/vouchers";
import type { AppDeps } from "@/lib/recruitment/applications";
import { createLocalStorage } from "@/lib/recruitment/storage";
import { realRoleIds } from "./roles-helper";
import { giveSession, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const maintenanceUrl = process.env.TEST_MAINTENANCE_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl) && isTestDb(maintenanceUrl);
const rnd = () => randomBytes(4).toString("hex");
type Who = "sa" | "hr" | "emp" | "emp2" | "hrB";

const jpeg = () => ({ name: "shelf.jpg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]) });
const upload = (f: { name: string; bytes: Uint8Array }) => ({ name: f.name, size: f.bytes.length, bytes: f.bytes });

describe.skipIf(!enabled)("vouchers service (test database)", { timeout: 120_000 }, () => {
  let owner: Db;
  let db: Db;
  let mdb: Db;
  let raw: Client;
  const orgs: string[] = [];
  const userIds: string[] = [];
  const ctx = {} as Record<Who, AuthContext>;
  const emp = {} as Record<"sa" | "hr" | "emp" | "emp2", string>;
  let outlet = "";
  let voucher = "";
  let signOff = "";
  let storeDir = "";
  const audits: AuditEntry[] = [];
  const deps = (): AppDeps => ({ db, now: new Date(), storage: createLocalStorage(storeDir), client: { ipAddress: null, userAgent: null },
    writeAudit: async (_tx, entry) => { audits.push(entry); } });

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 2 });
    db = createDb(runtimeUrl!, { max: 3 });
    mdb = createDb(maintenanceUrl!, { max: 1 });
    raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    await raw.connect();
    storeDir = mkdtempSync(path.join(tmpdir(), "cafeos-form-store-"));
    const role = await realRoleIds(owner);
    const keyOf: Record<Who, RoleKey> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE", emp2: "EMPLOYEE", hrB: "HR_MANAGER" };
    const users = {} as Record<Who, { id: string; email: string; name: string }>;
    for (const who of Object.keys(keyOf) as Who[]) {
      users[who] = await owner.user.create({ data: { email: `${who}-${rnd()}@vouchersvc.example.test`, name: `${who} person` } });
      userIds.push(users[who].id);
    }
    const a = await owner.organization.create({ data: { slug: `vouchersvc-a-${rnd()}${rnd()}`, name: "Forms service A", ownerUserId: users.sa.id, timezone: "Asia/Kolkata" } });
    const b = await owner.organization.create({ data: { slug: `vouchersvc-b-${rnd()}${rnd()}`, name: "Forms service B", ownerUserId: users.hrB.id, timezone: "Asia/Kolkata" } });
    orgs.push(a.id, b.id);
    outlet = (await raw.query(`INSERT INTO outlets (organization_id, name, updated_at) VALUES ($1, 'Main', now()) RETURNING id`, [a.id])).rows[0].id;
    for (const who of Object.keys(keyOf) as Who[]) {
      const o = who === "hrB" ? b : a;
      const m = await owner.organizationMember.create({ data: { organizationId: o.id, userId: users[who].id, status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role[keyOf[who]] }] } } });
      ctx[who] = await giveSession(owner, {
        sessionId: "00000000-0000-0000-0000-000000000000", user: { ...users[who], isPlatformAdmin: false },
        organization: { id: o.id, name: o.name, slug: o.slug }, memberId: m.id, expiresAt: new Date(), absoluteExpiresAt: new Date(),
        roleKeys: [keyOf[who]], permissions: new Set(ROLE_PERMISSIONS[keyOf[who]]),
      });
      if (who !== "hrB") {
        emp[who] = (await raw.query(`INSERT INTO employees (organization_id, employee_code, full_name, joined_on, outlet_id, member_id, updated_at)
          VALUES ($1, $2, $3, '2026-01-01', $4, $5, now()) RETURNING id`, [a.id, `SV-${who}-${rnd()}`.toUpperCase(), `Person ${who}`, outlet, m.id])).rows[0].id;
      }
    }
    const make = async (title: string, purpose: string, starter: string, subject: string, review: string, fields?: unknown[]) => {
      const run = async (sql: string, ...params: unknown[]) => (await (await import("@/lib/db-context")).staffDb(db, ctx.hr).$queryRawUnsafe<{ id: string }[]>(sql, ...params));
      const id = (await run(`SELECT app_form_create_template($1, NULL, 'INTERNAL', $2::"FormPurpose", $3, $4, $5)::text AS id`, title, purpose, starter, subject, review))[0]!.id;
      await run(`SELECT app_form_save_fields($1::uuid, $2::jsonb)::text AS id`, id, JSON.stringify(fields ?? [
        { key: "amount", label: "Amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } },
        { key: "spent_on", label: "Date spent", type: "DATE", required: true, config: { role: "voucher_date" } },
        { key: "what", label: "What for", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } },
        { key: "category", label: "Category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } },
        { key: "receipt", label: "Receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } },
      ]));
      await run(`SELECT app_form_publish($1::uuid)::text AS id`, id);
      return id;
    };
    voucher = await make("Petty cash", "VOUCHER", "STAFF_STARTS", "OUTLET", "APPROVAL");
    signOff = await make("Wastage", "VOUCHER", "STAFF_STARTS", "OUTLET", "SIGN_OFF", [
      { key: "what", label: "What happened", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } },
      { key: "amount", label: "Value", type: "AMOUNT", required: false, config: { role: "voucher_amount" } },
    ]);
  }, 120_000);

  afterAll(async () => {
    if (raw && orgs.length) {
      await raw.query(`DELETE FROM notifications WHERE organization_id = ANY($1)`, [orgs]).catch(() => undefined);
      await raw.query(`DELETE FROM form_templates WHERE organization_id = ANY($1)`, [orgs]);
      await raw.query(`DELETE FROM form_counters WHERE organization_id = ANY($1)`, [orgs]).catch(() => undefined);
      await raw.query(`DELETE FROM employees WHERE organization_id = ANY($1)`, [orgs]);
      await raw.query(`DELETE FROM outlets WHERE organization_id = ANY($1)`, [orgs]);
      await owner.session.deleteMany({ where: { userId: { in: userIds } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgs } } });
      await purgeTestAuditRows(owner, orgs);
      await owner.organization.deleteMany({ where: { id: { in: orgs } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (storeDir) rmSync(storeDir, { recursive: true, force: true });
    await owner?.$disconnect();
    await db?.$disconnect();
    await mdb?.$disconnect();
    await raw?.end();
  });

  const today = async () => (await raw.query(`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)).rows[0].d as string;
  // A voucher raised from My forms, with a receipt, submitted (revision 1).
  async function submittedVoucher(who: "sa" | "hr" | "emp" | "emp2", amount = "120.00"): Promise<string> {
    const s = await startOwn(deps(), ctx[who], voucher, { outletId: outlet, employeeId: null });
    const receipt = await uploadFile(deps(), ctx[who], s, "receipt", upload(jpeg()));
    await saveDraft(deps(), ctx[who], s, { amount, spent_on: await today(), what: "Milk", category: "supplies", receipt: [receipt] });
    const r = await submitForm(deps(), ctx[who], s, 0);
    expect(r).toMatchObject({ ok: true, number: expect.stringMatching(/^VCH-\d{4}-\d{4}$/) });
    return s;
  }

  it("a staff voucher goes from My forms to the approver's queue and back to the requester as approved, then paid", async () => {
    expect((await myForms(db, ctx.emp)).startable.map((t) => t.title)).toContain("Petty cash");
    const s = await submittedVoucher("emp", "1250.50");
    const queue = await voucherQueue(db, ctx.hr);
    expect(queue.waiting.find((v) => v.id === s)).toMatchObject({ amount: "1250.50", status: "PENDING_APPROVAL", revision: 1, needsAnotherApprover: false });
    await approveVoucher(deps(), ctx.hr, s, 1);
    expect((await voucherQueue(db, ctx.hr)).toPay.map((v) => v.id)).toContain(s);
    await markVoucherPaid(deps(), ctx.sa, s, 1, { paidOn: await today(), reference: "UPI 9001" });
    const d = await voucherDetail(db, ctx.hr, s);
    expect(d).toMatchObject({ status: "PAID", amount: "1250.50", spentOn: await today() });
    expect(d.approvals).toEqual([expect.objectContaining({ revision: 1 })]);
    expect(d.payments[0]).toMatchObject({ kind: "PAID", reference: "UPI 9001" });
    expect((await myForms(db, ctx.emp)).submissions.find((x) => x.id === s)?.status).toBe("PAID");
    expect(audits.filter((a) => a.entityId === s).map((a) => a.action)).toEqual(expect.arrayContaining(["voucher.approved", "voucher.paid"]));
    expect(JSON.stringify(audits.filter((a) => a.entityId === s))).not.toMatch(/Milk|supplies/);
  });

  it("the queue marks a voucher that needs another approver", async () => {
    // The HR Manager is suspended for the test: the Super Admin is the only approver and raises the voucher.
    const s = await submittedVoucher("sa", "40.00");
    await raw.query(`UPDATE organization_members SET status = 'SUSPENDED' WHERE id = $1`, [ctx.hr.memberId]);
    try {
      expect((await voucherQueue(db, ctx.sa)).waiting.find((v) => v.id === s)?.needsAnotherApprover).toBe(true);
      expect(await staleVoucherCount(db, ctx.sa)).toBeGreaterThanOrEqual(1);
    } finally {
      await raw.query(`UPDATE organization_members SET status = 'ACTIVE' WHERE id = $1`, [ctx.hr.memberId]);
    }
    expect((await voucherQueue(db, ctx.sa)).waiting.find((v) => v.id === s)?.needsAnotherApprover).toBe(false);
  });

  it("canApprove and canPay are false for the person who raised it and the requester", async () => {
    const theirs = await submittedVoucher("emp2");
    expect(await voucherDetail(db, ctx.hr, theirs)).toMatchObject({ canApprove: true, canPay: false }); // not approved yet
    const mine = await submittedVoucher("hr");
    expect(await voucherDetail(db, ctx.hr, mine)).toMatchObject({ canApprove: false, canPay: false });
    expect(await voucherDetail(db, ctx.sa, mine)).toMatchObject({ canApprove: true });
    await approveVoucher(deps(), ctx.sa, mine, 1);
    expect(await voucherDetail(db, ctx.sa, mine)).toMatchObject({ canApprove: false, canPay: true });
    expect(await voucherDetail(db, ctx.hr, mine)).toMatchObject({ canPay: false });
    await expect(voucherDetail(db, ctx.emp, mine)).rejects.toThrow(/not found/);
  });

  it("voucher notifications link to the right page, and vouchers stay out of Form records", async () => {
    const s = await submittedVoucher("emp");
    expect((await listMyNotifications(db, ctx.hr)).find((n) => n.type === "VOUCHER_SUBMITTED" && n.href?.endsWith(s))?.href).toBe(`/vouchers/${s}`);
    await approveVoucher(deps(), ctx.hr, s, 1);
    expect((await listMyNotifications(db, ctx.emp)).find((n) => n.type === "VOUCHER_APPROVED")?.href).toBe(`/forms/inbox/${s}`);
    expect((await internalRecords(db, ctx.hr)).records.map((r) => r.id)).not.toContain(s);
  });

  it("keeps an old approved voucher in the pay queue however many others changed after it (final review, Important 1)", async () => {
    const s = await submittedVoucher("emp2", "88.00");
    await approveVoucher(deps(), ctx.hr, s, 1);
    // 501 vouchers cancelled after it (more than any page of finished vouchers), written straight by the owner account.
    await raw.query(`INSERT INTO internal_form_submissions (organization_id, template_id, version_id, purpose, raised_by_user_id, requester_employee_id,
        requester_user_id, subject_outlet_id, subject_employee_id, subject_label, status)
      SELECT t.organization_id, t.id, t.current_version_id, 'VOUCHER', $2, $3, $2, $4, $3, 'Main', 'CANCELLED'
      FROM form_templates t, generate_series(1, 501) WHERE t.id = $1`, [voucher, ctx.emp.user.id, emp.emp, outlet]);
    const q = await voucherQueue(db, ctx.sa);
    expect(q.toPay.map((v) => v.id)).toContain(s);
    expect(q.done.length).toBeLessThanOrEqual(100);
  });

  it("a signed-off voucher goes to Done, never To pay, and shows who signed it (step 3b)", async () => {
    const s = await startOwn(deps(), ctx.emp, signOff, { outletId: outlet, employeeId: null });
    await saveDraft(deps(), ctx.emp, s, { what: "Two trays of milk spoiled" });
    expect(await submitForm(deps(), ctx.emp, s, 0)).toMatchObject({ ok: true });
    expect((await voucherQueue(db, ctx.hr)).waiting.find((v) => v.id === s)).toMatchObject({ needsPayment: false, amount: null });
    await approveVoucher(deps(), ctx.hr, s, 1);
    const queue = await voucherQueue(db, ctx.hr);
    expect(queue.toPay.map((v) => v.id)).not.toContain(s);
    expect(queue.done.find((v) => v.id === s)).toMatchObject({ status: "APPROVED", needsPayment: false });
    const d = await voucherDetail(db, ctx.sa, s);
    expect(d).toMatchObject({ needsPayment: false, canPay: false, amount: null, signedOff: { by: "hr person", at: expect.any(Date) } });
    const paid = await voucherDetail(db, ctx.sa, await submittedVoucher("emp2"));
    expect(paid).toMatchObject({ needsPayment: true, signedOff: null });
    expect((await myForms(db, ctx.emp)).submissions.find((x) => x.id === s)).toMatchObject({ status: "APPROVED", needsPayment: false });
  });
});

