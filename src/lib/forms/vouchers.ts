import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { databaseMessage, isUuid } from "@/lib/attendance/rules";
import { type AuthContext, requireAnyPermission, requireOrganizationId, requirePermission } from "@/lib/auth/context";
import type { Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import type { AppDeps } from "@/lib/recruitment/applications";
import { conflict, invalid, notFound, RecruitmentError } from "@/lib/recruitment/errors";
import { type SubmissionDetail, submissionDetail } from "./internal";
import type { SubmissionStatus } from "./internal-rules";
import { FORM_DB_MESSAGES, formRefusal } from "./messages";

// Form Builder, step 3: vouchers (expense claims). Staff raise them from My forms (src/lib/forms/internal.ts); HR may
// raise one for an employee without a login; approvers (voucher:approve) decide the revision they saw; payers
// (voucher:pay) record the payment and append corrections. Nobody decides or pays a voucher they raised or that is theirs.
// Every rule is checked again by PostgreSQL (migration 20261130000300_vouchers_functions), which takes the caller from
// the session. Audit lines carry ids, revisions and amounts only.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md section 6.4.

type Tx = Prisma.TransactionClient;
type Meta = Record<string, string | number | boolean | null>;

const CONFLICTS = new Set(["stale_revision", "form_bad_transition", "own_voucher"]);
function friendly(error: unknown): Error {
  if (error instanceof RecruitmentError) return error;
  const msg = databaseMessage(error);
  if (!msg) return error as Error;
  if (/deadlock detected|could not serialize/i.test(msg)) return conflict("Someone else changed this voucher at the same moment. Please try again.");
  const code = formRefusal(msg);
  if (!code) return error as Error;
  if (code === "not_found") return notFound("That voucher");
  return CONFLICTS.has(code) ? conflict(FORM_DB_MESSAGES[code]!) : invalid(FORM_DB_MESSAGES[code]!);
}
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw friendly(e);
  }
}
async function audit(deps: AppDeps, tx: Tx, ctx: AuthContext, action: string, id: string, metadata: Meta = {}) {
  await deps.writeAudit(tx, {
    organizationId: requireOrganizationId(ctx), actorUserId: ctx.user.id, action, entityType: "voucher", entityId: id, metadata, ...deps.client, now: deps.now,
  });
}
const voucherId = (value: string) => {
  if (!isUuid(value)) throw notFound("That voucher");
  return value;
};
const dayText = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);
const money = (d: { toFixed(n: number): string } | null | undefined): string | null => (d ? d.toFixed(2) : null);

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------
// HR raises a voucher for an employee without a login; returns the draft, which the HR person fills in and submits.
export async function raiseVoucherFor(deps: AppDeps, ctx: AuthContext, input: { templateId: string; employeeId: string; outletId: string }): Promise<string> {
  requirePermission(ctx, "form:review");
  const t = voucherId(input.templateId);
  if (!isUuid(input.employeeId)) throw invalid("Choose the employee.", { employee: "Choose the employee." });
  if (!isUuid(input.outletId)) throw invalid("Choose the outlet.", { outlet: "Choose the outlet." });
  return run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    const id = (await tx.$queryRaw<{ id: string }[]>`SELECT app_voucher_raise_for(${t}::uuid, ${input.employeeId}::uuid, ${input.outletId}::uuid)::text AS id`)[0]!.id;
    await audit(deps, tx, ctx, "voucher.raised_for", id, { employeeId: input.employeeId });
    return id;
  }));
}

export async function approveVoucher(deps: AppDeps, ctx: AuthContext, id: string, expectedRevision: number): Promise<void> {
  requirePermission(ctx, "voucher:approve");
  const s = voucherId(id);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_voucher_approve(${s}::uuid, ${expectedRevision}::int)::text`;
    await audit(deps, tx, ctx, "voucher.approved", s, { revision: expectedRevision });
  }));
}

export async function rejectVoucher(deps: AppDeps, ctx: AuthContext, id: string, expectedRevision: number, reason: string): Promise<void> {
  requirePermission(ctx, "voucher:approve");
  const s = voucherId(id);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_voucher_reject(${s}::uuid, ${expectedRevision}::int, ${reason})::text`;
    await audit(deps, tx, ctx, "voucher.rejected", s, { revision: expectedRevision });
  }));
}

export async function requestVoucherChanges(deps: AppDeps, ctx: AuthContext, id: string, expectedRevision: number, note: string): Promise<void> {
  requirePermission(ctx, "voucher:approve");
  const s = voucherId(id);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_voucher_request_changes(${s}::uuid, ${expectedRevision}::int, ${note})::text`;
    await audit(deps, tx, ctx, "voucher.changes_requested", s, { revision: expectedRevision });
  }));
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function markVoucherPaid(deps: AppDeps, ctx: AuthContext, id: string, expectedRevision: number,
  payment: { paidOn: string; reference: string }): Promise<void> {
  requirePermission(ctx, "voucher:pay");
  const s = voucherId(id);
  if (!DAY.test(payment.paidOn)) throw invalid("Enter the date it was paid.", { paidOn: "Enter the date it was paid." });
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_voucher_mark_paid(${s}::uuid, ${expectedRevision}::int, ${payment.paidOn}::date, ${payment.reference})::text`;
    await audit(deps, tx, ctx, "voucher.paid", s, { revision: expectedRevision });
  }));
}

export async function correctVoucherPayment(deps: AppDeps, ctx: AuthContext, id: string,
  payment: { paidOn: string; reference: string; note: string }): Promise<void> {
  requirePermission(ctx, "voucher:pay");
  const s = voucherId(id);
  if (!DAY.test(payment.paidOn)) throw invalid("Enter the date it was paid.", { paidOn: "Enter the date it was paid." });
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_voucher_correct_payment(${s}::uuid, ${payment.paidOn}::date, ${payment.reference}, ${payment.note})::text`;
    await audit(deps, tx, ctx, "voucher.payment_corrected", s);
  }));
}

// ---------------------------------------------------------------------------
// Reads (row-level security decides what comes back)
// ---------------------------------------------------------------------------
export type VoucherListItem = {
  id: string; number: string | null; amount: string | null; spentOn: string | null; requester: string; status: SubmissionStatus;
  revision: number; needsAnotherApprover: boolean; updatedAt: Date;
  // Paid (true) or only signed off (false, step 3b).
  needsPayment: boolean;
};

// Vouchers of the caller's organisation that nobody may approve (only the requester holds voucher:approve).
async function waitingIds(rawDb: Db, ctx: AuthContext): Promise<Set<string>> {
  const rows = await staffDb(rawDb, ctx).$queryRaw<{ id: string }[]>`SELECT submission_id::text AS id FROM app_voucher_waiting_for_approver()`;
  return new Set(rows.map((r) => r.id));
}

export async function voucherQueue(rawDb: Db, ctx: AuthContext): Promise<{ waiting: VoucherListItem[]; toPay: VoucherListItem[]; done: VoucherListItem[] }> {
  requireAnyPermission(ctx, ["voucher:approve", "voucher:pay"]);
  const organizationId = requireOrganizationId(ctx);
  const db = staffDb(rawDb, ctx);
  const select = {
    id: true, number: true, status: true, subjectLabel: true, currentRevision: true, updatedAt: true, needsPayment: true,
    revisions: { orderBy: { revision: "desc" as const }, take: 1, select: { amount: true, spentOn: true } },
  };
  // Work still to do (waiting for approval or sign-off, approved and unpaid) is never cut off, oldest first; only the
  // finished ones (paid, rejected, cancelled, signed off) are limited to the latest 100. (A single capped list let old
  // unpaid vouchers drop out of sight: final review.)
  const [open, finished, stuck] = await Promise.all([
    db.internalFormSubmission.findMany({
      where: { organizationId, purpose: "VOUCHER", OR: [{ status: "PENDING_APPROVAL" }, { status: "APPROVED", needsPayment: true }] },
      orderBy: { updatedAt: "asc" }, select,
    }),
    db.internalFormSubmission.findMany({
      where: { organizationId, purpose: "VOUCHER", OR: [{ status: { in: ["PAID", "REJECTED", "CANCELLED"] } }, { status: "APPROVED", needsPayment: false }] },
      orderBy: { updatedAt: "desc" }, take: 100, select,
    }),
    waitingIds(rawDb, ctx),
  ]);
  const items = [...open, ...finished].map((r) => ({
    id: r.id, number: r.number, amount: money(r.revisions[0]?.amount), spentOn: dayText(r.revisions[0]?.spentOn), requester: r.subjectLabel,
    status: r.status as SubmissionStatus, revision: r.currentRevision, needsAnotherApprover: stuck.has(r.id), updatedAt: r.updatedAt,
    needsPayment: r.needsPayment !== false,
  }));
  return {
    waiting: items.filter((v) => v.status === "PENDING_APPROVAL"),
    toPay: items.filter((v) => v.status === "APPROVED" && v.needsPayment),
    done: items.filter((v) => v.status !== "PENDING_APPROVAL" && !(v.status === "APPROVED" && v.needsPayment)),
  };
}

export type VoucherDetail = SubmissionDetail & {
  amount: string | null; spentOn: string | null;
  approvals: { revision: number; approver: string | null; at: Date }[];
  payments: { kind: "PAID" | "CORRECTION"; paidOn: string; reference: string; note: string | null; by: string | null; at: Date }[];
  canApprove: boolean; canPay: boolean; needsAnotherApprover: boolean;
  // Paid (true) or only signed off (false, step 3b); for a signed-off voucher, who signed it and when.
  needsPayment: boolean; signedOff: { by: string | null; at: Date } | null;
};

// One voucher for an approver, a payer, HR or the person who raised it. canApprove / canPay repeat the database's rules
// (permission, status, nobody acts on their own voucher), so the screen shows only buttons that can work.
export async function voucherDetail(rawDb: Db, ctx: AuthContext, id: string): Promise<VoucherDetail> {
  requireAnyPermission(ctx, ["voucher:approve", "voucher:pay", "form:review", "self:form"]);
  const s = voucherId(id);
  const db = staffDb(rawDb, ctx);
  const own = await db.internalFormSubmission.findFirst({
    where: { id: s, organizationId: requireOrganizationId(ctx), purpose: "VOUCHER" },
    select: {
      raisedByUserId: true, requesterUserId: true, requester: { select: { memberId: true } },
      voucherApprovals: { orderBy: { createdAt: "asc" }, select: { revision: true, createdAt: true, approver: { select: { name: true } } } },
      voucherPayments: { orderBy: { createdAt: "desc" }, select: { kind: true, paidOn: true, reference: true, note: true, createdAt: true, recordedBy: { select: { name: true } } } },
    },
  });
  if (!own) throw notFound("That voucher");
  const detail = await submissionDetail(rawDb, ctx, s);
  const latest = await db.internalFormRevision.findFirst({ where: { submissionId: s, revision: detail.currentRevision }, select: { amount: true, spentOn: true } });
  const self = own.raisedByUserId === ctx.user.id || own.requesterUserId === ctx.user.id
    || (own.requester?.memberId != null && own.requester.memberId === ctx.memberId);
  const stuck = detail.status === "PENDING_APPROVAL" && (ctx.permissions.has("voucher:approve") || ctx.permissions.has("voucher:pay") || ctx.permissions.has("form:review"))
    ? (await waitingIds(rawDb, ctx)).has(s) : false;
  const needsPayment = detail.needsPayment !== false;
  const lastApproval = own.voucherApprovals.at(-1);
  return {
    ...detail,
    needsPayment,
    signedOff: !needsPayment && detail.status === "APPROVED" && lastApproval ? { by: lastApproval.approver?.name ?? null, at: lastApproval.createdAt } : null,
    amount: money(latest?.amount), spentOn: dayText(latest?.spentOn),
    approvals: own.voucherApprovals.map((a) => ({ revision: a.revision, approver: a.approver?.name ?? null, at: a.createdAt })),
    payments: own.voucherPayments.map((p) => ({
      kind: p.kind, paidOn: dayText(p.paidOn)!, reference: p.reference, note: p.note, by: p.recordedBy?.name ?? null, at: p.createdAt,
    })),
    canApprove: ctx.permissions.has("voucher:approve") && detail.status === "PENDING_APPROVAL" && !self,
    canPay: ctx.permissions.has("voucher:pay") && needsPayment && detail.status === "APPROVED" && !self,
    needsAnotherApprover: stuck,
  };
}

// How many vouchers wait because nobody else can approve them (the Super Admin's home page warning). 0 for anyone who
// may not see vouchers.
export async function staleVoucherCount(rawDb: Db, ctx: AuthContext): Promise<number> {
  if (!["voucher:approve", "voucher:pay", "form:review"].some((k) => ctx.permissions.has(k as "form:review"))) return 0;
  return (await waitingIds(rawDb, ctx)).size;
}

// What HR chooses from when raising a voucher for someone: published voucher forms, active employees without an active
// login (the others raise their own), with their home outlet as the default, and active outlets.
export async function raiseForOptions(rawDb: Db, ctx: AuthContext): Promise<{
  templates: { id: string; title: string }[]; employees: { id: string; label: string; outletId: string | null }[]; outlets: { id: string; name: string }[];
}> {
  requirePermission(ctx, "form:review");
  const organizationId = requireOrganizationId(ctx);
  const db = staffDb(rawDb, ctx);
  const [templates, employees, outlets] = await Promise.all([
    db.formTemplate.findMany({ where: { organizationId, family: "INTERNAL", purpose: "VOUCHER", status: "PUBLISHED" }, orderBy: { title: "asc" }, select: { id: true, title: true } }),
    db.employee.findMany({
      where: { organizationId, status: "ACTIVE" }, orderBy: { fullName: "asc" },
      select: { id: true, fullName: true, employeeCode: true, outletId: true, member: { select: { status: true, user: { select: { status: true } } } } },
    }),
    db.outlet.findMany({ where: { organizationId, isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  return {
    templates,
    employees: employees.filter((e) => !(e.member?.status === "ACTIVE" && e.member.user?.status === "ACTIVE"))
      .map((e) => ({ id: e.id, label: `${e.fullName} (${e.employeeCode})`, outletId: e.outletId })),
    outlets,
  };
}
