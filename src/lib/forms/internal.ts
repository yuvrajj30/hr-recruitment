import "server-only";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { databaseMessage, isUuid } from "@/lib/attendance/rules";
import { type AuthContext, requireAnyPermission, requireOrganizationId, requirePermission } from "@/lib/auth/context";
import type { Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import type { AppDeps } from "@/lib/recruitment/applications";
import { conflict, invalid, notFound, RecruitmentError } from "@/lib/recruitment/errors";
import { newStorageKey } from "@/lib/recruitment/storage";
import { checkEvidence } from "@/lib/tasks/evidence";
import { type FieldDef, type InternalPurpose, type Review, validateAnswers } from "./fields";
import type { AssignmentStatus, SubmissionStatus } from "./internal-rules";
import { FORM_DB_MESSAGES, formRefusal } from "./messages";

// Form Builder, step 2: internal forms (outlet audits, supervision checks, general forms). HR assigns a published form to
// an employee, or staff start one themselves; the person who raised it fills it in and submits it; HR reviews it or asks
// for changes. Who may do what is decided twice: here by permission key (form:review for HR, self:form for one's own
// forms) and again by PostgreSQL, whose app_iform_* functions (migrations 20261129000300 and 20261129000400) take the
// caller from the session, lock the rows and write the history and notifications. Reads go through row-level security,
// and non-HR screens show the subject_label snapshot only. Files are stored first (private store, forms/ folder) and
// removed again if the database refuses them.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6-9.

export type FormRecordDeps = AppDeps;
type Tx = Prisma.TransactionClient;
type Meta = Record<string, string | number | boolean | null>;
export type Upload = { name: string; size: number; bytes: Uint8Array };

const CONFLICTS = new Set(["form_bad_transition", "stale_revision", "form_not_editable", "own_form", "filler_unavailable"]);
function friendly(error: unknown): Error {
  if (error instanceof RecruitmentError) return error;
  const msg = databaseMessage(error);
  if (!msg) return error as Error;
  if (/deadlock detected|could not serialize/i.test(msg)) return conflict("Someone else changed this form at the same moment. Please try again.");
  const code = formRefusal(msg);
  if (!code) return error as Error;
  if (code === "not_found") return notFound("That form");
  return CONFLICTS.has(code) ? conflict(FORM_DB_MESSAGES[code]!) : invalid(FORM_DB_MESSAGES[code]!);
}
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw friendly(e);
  }
}
async function audit(deps: FormRecordDeps, tx: Tx, ctx: AuthContext, action: string, entityType: string, entityId: string, metadata: Meta = {}) {
  await deps.writeAudit(tx, {
    organizationId: requireOrganizationId(ctx), actorUserId: ctx.user.id, action, entityType, entityId, metadata, ...deps.client, now: deps.now,
  });
}
const id = (value: string, what = "That form") => {
  if (!isUuid(value)) throw notFound(what);
  return value;
};
const dayText = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------
export type AssignInput = { templateId: string; fillerEmployeeId: string; subjectOutletId: string | null; subjectEmployeeId: string | null; dueOn: string | null };

export async function assignForm(deps: FormRecordDeps, ctx: AuthContext, input: AssignInput): Promise<string> {
  requirePermission(ctx, "form:review");
  const templateId = id(input.templateId);
  if (!isUuid(input.fillerEmployeeId)) throw invalid("Choose who fills it in.", { filler: "Choose who fills it in." });
  if (input.dueOn !== null && !/^\d{4}-\d{2}-\d{2}$/.test(input.dueOn)) throw invalid("Enter a valid date.", { dueOn: "Enter a valid date." });
  return run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT app_iform_assign(${templateId}::uuid, ${input.fillerEmployeeId}::uuid,
      ${input.subjectOutletId}::uuid, ${input.subjectEmployeeId}::uuid, ${input.dueOn}::date)::text AS id`;
    const assignmentId = rows[0]!.id;
    await audit(deps, tx, ctx, "form.assigned", "internal_form_assignment", assignmentId, { templateId });
    return assignmentId;
  }));
}

export async function startAssignment(deps: FormRecordDeps, ctx: AuthContext, assignmentId: string): Promise<string> {
  requirePermission(ctx, "self:form");
  const a = id(assignmentId);
  return run(async () => (await staffDb(deps.db, ctx).$queryRaw<{ id: string }[]>`SELECT app_iform_start(${a}::uuid)::text AS id`)[0]!.id);
}

export async function startOwn(deps: FormRecordDeps, ctx: AuthContext, templateId: string,
  subject: { outletId: string | null; employeeId: string | null }): Promise<string> {
  requirePermission(ctx, "self:form");
  const t = id(templateId);
  return run(async () => (await staffDb(deps.db, ctx).$queryRaw<{ id: string }[]>`SELECT app_iform_start_own(${t}::uuid,
    ${subject.outletId}::uuid, ${subject.employeeId}::uuid)::text AS id`)[0]!.id);
}

export async function saveDraft(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, answers: Record<string, unknown>): Promise<void> {
  requirePermission(ctx, "self:form");
  const s = id(submissionId);
  await run(() => staffDb(deps.db, ctx).$queryRaw`SELECT app_iform_save_draft(${s}::uuid, ${JSON.stringify(answers)}::jsonb)::text`);
}

// One file per call (each in its own request: design 8). The type comes from the content; the database checks the field
// allows that kind and the limits, and the stored file is removed again if it refuses.
export async function uploadFile(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, fieldKey: string, file: Upload): Promise<string> {
  requirePermission(ctx, "self:form");
  const s = id(submissionId);
  const check = checkEvidence(file, file.bytes);
  if (!check.ok) throw invalid(check.message);
  const key = newStorageKey("forms", deps.now);
  await deps.storage.put(key, file.bytes);
  try {
    return await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT app_iform_add_file(${s}::uuid, ${fieldKey}, ${key}, ${check.safeName},
        ${check.kind.mimeType}, ${file.bytes.length}::int, ${createHash("sha256").update(file.bytes).digest("hex")})::text AS id`;
      await audit(deps, tx, ctx, "form.file.uploaded", "internal_form_file", rows[0]!.id, { submissionId: s, bytes: file.bytes.length });
      return rows[0]!.id;
    }));
  } catch (e) {
    await deps.storage.remove(key).catch(() => undefined);
    throw e;
  }
}

export async function removeFile(deps: FormRecordDeps, ctx: AuthContext, fileId: string): Promise<void> {
  requirePermission(ctx, "self:form");
  const f = id(fileId, "That file");
  const key = await run(async () => (await staffDb(deps.db, ctx).$queryRaw<{ key: string }[]>`SELECT app_iform_remove_file(${f}::uuid) AS key`)[0]!.key);
  await deps.storage.remove(key).catch(() => undefined); // an orphan left behind is removed by housekeeping
}

export type SubmitResult = { ok: true; number: string } | { ok: false; fieldErrors: Record<string, string> };

// Checks the saved draft with the full rules first (so people get a message per question), then submits it; the
// database checks the structure again.
export async function submitForm(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, expectedRevision: number): Promise<SubmitResult> {
  requirePermission(ctx, "self:form");
  const s = id(submissionId);
  const db = staffDb(deps.db, ctx);
  const row = await db.internalFormSubmission.findFirst({
    where: { id: s, organizationId: requireOrganizationId(ctx), raisedByUserId: ctx.user.id },
    select: { draftAnswers: true, version: { select: { fields: true } } },
  });
  if (!row) throw notFound("That form");
  const answers = (row.draftAnswers ?? {}) as Record<string, unknown>;
  const fields = row.version.fields as unknown as FieldDef[];
  const counts = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));
  const fieldErrors = validateAnswers(fields, answers, counts);
  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };
  const number = await run(() => db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app_iform_submit(${s}::uuid, ${expectedRevision}::int) AS n`;
    await audit(deps, tx, ctx, "form.submitted", "internal_form_submission", s, { revision: expectedRevision + 1 });
    return rows[0]!.n;
  }));
  return { ok: true, number };
}

export async function reviewForm(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, expectedRevision: number): Promise<void> {
  requirePermission(ctx, "form:review");
  const s = id(submissionId);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_iform_review(${s}::uuid, ${expectedRevision}::int)::text`;
    await audit(deps, tx, ctx, "form.reviewed", "internal_form_submission", s, { revision: expectedRevision });
  }));
}

export async function requestChanges(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, expectedRevision: number, note: string): Promise<void> {
  requirePermission(ctx, "form:review");
  const s = id(submissionId);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_iform_request_changes(${s}::uuid, ${expectedRevision}::int, ${note})::text`;
    await audit(deps, tx, ctx, "form.changes_requested", "internal_form_submission", s, { revision: expectedRevision });
  }));
}

export async function cancelForm(deps: FormRecordDeps, ctx: AuthContext, submissionId: string, reason: string | null): Promise<void> {
  requireAnyPermission(ctx, ["self:form", "form:review"]);
  const s = id(submissionId);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_iform_cancel(${s}::uuid, ${reason})::text`;
    await audit(deps, tx, ctx, "form.cancelled", "internal_form_submission", s);
  }));
}

export async function cancelAssignment(deps: FormRecordDeps, ctx: AuthContext, assignmentId: string, reason: string): Promise<void> {
  requirePermission(ctx, "form:review");
  const a = id(assignmentId);
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_iform_cancel_assignment(${a}::uuid, ${reason})::text`;
    await audit(deps, tx, ctx, "form.assignment_cancelled", "internal_form_assignment", a);
  }));
}

export async function reassign(deps: FormRecordDeps, ctx: AuthContext, assignmentId: string, fillerEmployeeId: string): Promise<void> {
  requirePermission(ctx, "form:review");
  const a = id(assignmentId);
  if (!isUuid(fillerEmployeeId)) throw invalid("Choose who fills it in.", { filler: "Choose who fills it in." });
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_iform_reassign(${a}::uuid, ${fillerEmployeeId}::uuid)::text`;
    await audit(deps, tx, ctx, "form.reassigned", "internal_form_assignment", a);
  }));
}

// ---------------------------------------------------------------------------
// Reads (row-level security decides what comes back)
// ---------------------------------------------------------------------------
export type MyAssignment = {
  id: string; title: string; purpose: InternalPurpose; subjectLabel: string; dueOn: string | null; status: AssignmentStatus;
  submissionId: string | null; submissionStatus: SubmissionStatus | null;
};
export type MySubmission = {
  id: string; title: string; number: string | null; status: SubmissionStatus; subjectLabel: string; updatedAt: Date; fromAssignment: boolean;
  // Vouchers only: paid (true) or only signed off (false); null for other forms (step 3b).
  needsPayment: boolean | null;
};
export type StartableForm = { id: string; title: string; purpose: InternalPurpose; subject: string };
export type MyForms = { assignments: MyAssignment[]; submissions: MySubmission[]; startable: StartableForm[]; outlets: { id: string; name: string }[] };

export async function myForms(rawDb: Db, ctx: AuthContext): Promise<MyForms> {
  requirePermission(ctx, "self:form");
  const organizationId = requireOrganizationId(ctx);
  const db = staffDb(rawDb, ctx);
  const [assignments, submissions, startable, outlets] = await Promise.all([
    ctx.memberId
      ? db.internalFormAssignment.findMany({
        where: { organizationId, filler: { memberId: ctx.memberId }, status: { in: ["OPEN", "SUBMITTED"] } },
        orderBy: [{ dueOn: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
        take: 200,
        select: {
          id: true, subjectLabel: true, dueOn: true, status: true, template: { select: { title: true, purpose: true } },
          submissions: { where: { status: { not: "CANCELLED" } }, select: { id: true, status: true }, take: 1 },
        },
      })
      : Promise.resolve([]),
    db.internalFormSubmission.findMany({
      where: { organizationId, raisedByUserId: ctx.user.id, status: { not: "CANCELLED" } },
      orderBy: { updatedAt: "desc" }, take: 200,
      select: { id: true, number: true, status: true, subjectLabel: true, updatedAt: true, assignmentId: true, needsPayment: true, template: { select: { title: true } } },
    }),
    db.formTemplate.findMany({
      where: { organizationId, family: "INTERNAL", status: "PUBLISHED", starter: "STAFF_STARTS" }, // vouchers included (step 3)
      orderBy: { title: "asc" }, select: { id: true, title: true, purpose: true, subject: true },
    }),
    // The outlets this person may see (their own), for forms they start about an outlet.
    db.outlet.findMany({ where: { organizationId, isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  return {
    assignments: assignments.map((a) => ({
      id: a.id, title: a.template.title, purpose: a.template.purpose as InternalPurpose, subjectLabel: a.subjectLabel, dueOn: dayText(a.dueOn),
      status: a.status, submissionId: a.submissions[0]?.id ?? null, submissionStatus: a.submissions[0]?.status ?? null,
    })),
    submissions: submissions.map((s) => ({
      id: s.id, title: s.template.title, number: s.number, status: s.status, subjectLabel: s.subjectLabel, updatedAt: s.updatedAt,
      fromAssignment: s.assignmentId !== null, needsPayment: s.needsPayment,
    })),
    startable: startable.map((t) => ({ id: t.id, title: t.title, purpose: t.purpose as InternalPurpose, subject: t.subject ?? "NONE" })),
    outlets,
  };
}

export type RecordListItem = {
  id: string; number: string | null; title: string; purpose: InternalPurpose; status: SubmissionStatus; subjectLabel: string;
  raisedBy: string | null; updatedAt: Date; revision: number;
};
export type AssignmentListItem = {
  id: string; title: string; purpose: InternalPurpose; status: AssignmentStatus; subjectLabel: string; filler: string; dueOn: string | null;
  submissionId: string | null;
};

// HR's list of internal records (and the open assignments, including those whose filler left).
export async function internalRecords(rawDb: Db, ctx: AuthContext,
  filter: { purpose?: InternalPurpose; status?: SubmissionStatus; outletId?: string } = {}): Promise<{ records: RecordListItem[]; open: AssignmentListItem[] }> {
  requirePermission(ctx, "form:review");
  const organizationId = requireOrganizationId(ctx);
  const db = staffDb(rawDb, ctx);
  const outletId = filter.outletId && isUuid(filter.outletId) ? filter.outletId : undefined;
  const [records, open] = await Promise.all([
    db.internalFormSubmission.findMany({
      // Vouchers have their own screen (/vouchers).
      where: { organizationId, purpose: filter.purpose ?? { not: "VOUCHER" }, status: filter.status ?? { not: "DRAFT" }, subjectOutletId: outletId },
      orderBy: { updatedAt: "desc" }, take: 500,
      select: {
        id: true, number: true, purpose: true, status: true, subjectLabel: true, updatedAt: true, currentRevision: true,
        template: { select: { title: true } }, raisedBy: { select: { name: true } },
      },
    }),
    db.internalFormAssignment.findMany({
      where: { organizationId, status: { in: ["OPEN", "FILLER_UNAVAILABLE"] }, template: filter.purpose ? { purpose: filter.purpose } : undefined, subjectOutletId: outletId },
      orderBy: [{ status: "desc" }, { dueOn: { sort: "asc", nulls: "last" } }], take: 500,
      select: {
        id: true, status: true, subjectLabel: true, dueOn: true, template: { select: { title: true, purpose: true } }, filler: { select: { fullName: true, employeeCode: true } },
        submissions: { where: { status: { not: "CANCELLED" } }, select: { id: true }, take: 1 },
      },
    }),
  ]);
  return {
    records: records.map((r) => ({
      id: r.id, number: r.number, title: r.template.title, purpose: r.purpose as InternalPurpose, status: r.status, subjectLabel: r.subjectLabel,
      raisedBy: r.raisedBy?.name ?? null, updatedAt: r.updatedAt, revision: r.currentRevision,
    })),
    open: open.map((a) => ({
      id: a.id, title: a.template.title, purpose: a.template.purpose as InternalPurpose, status: a.status, subjectLabel: a.subjectLabel,
      filler: `${a.filler.fullName} (${a.filler.employeeCode})`, dueOn: dayText(a.dueOn), submissionId: a.submissions[0]?.id ?? null,
    })),
  };
}

export type FileView = { id: string; fieldKey: string; name: string; mimeType: string; sizeBytes: number; firstRevision: number | null };
export type EventView = { id: string; kind: string; note: string | null; actor: string | null; at: Date };
export type SubmissionDetail = {
  id: string; number: string | null; title: string; purpose: InternalPurpose; review: Review; status: SubmissionStatus; subjectLabel: string;
  currentRevision: number; fields: FieldDef[]; draftAnswers: Record<string, unknown>; mine: boolean; raisedBy: string | null;
  // The caller raised it or is the employee it is about: they may not review or cancel it as HR (design D9).
  ownForm: boolean;
  assignmentId: string | null; dueOn: string | null; revisions: { revision: number; answers: Record<string, unknown>; at: Date; by: string | null }[];
  files: FileView[]; events: EventView[]; changeNote: string | null;
  // Vouchers only: paid (true) or only signed off (false); null for other forms (step 3b).
  needsPayment: boolean | null;
};

// One submission, for the person who raised it or for HR. Anyone else gets "not found".
export async function submissionDetail(rawDb: Db, ctx: AuthContext, submissionId: string): Promise<SubmissionDetail> {
  requireAnyPermission(ctx, ["self:form", "form:review"]);
  const s = id(submissionId);
  const db = staffDb(rawDb, ctx);
  const r = await db.internalFormSubmission.findFirst({
    where: { id: s, organizationId: requireOrganizationId(ctx) },
    select: {
      id: true, number: true, purpose: true, status: true, subjectLabel: true, currentRevision: true, draftAnswers: true, raisedByUserId: true,
      needsPayment: true, assignmentId: true, assignment: { select: { dueOn: true } }, raisedBy: { select: { name: true } }, subjectEmployee: { select: { memberId: true } },
      template: { select: { title: true, review: true } }, version: { select: { fields: true } },
      revisions: { orderBy: { revision: "asc" }, select: { revision: true, answers: true, submittedAt: true, submittedBy: { select: { name: true } } } },
      files: { orderBy: { createdAt: "asc" }, select: { id: true, fieldKey: true, originalName: true, mimeType: true, sizeBytes: true, firstRevision: true } },
      events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, kind: true, note: true, createdAt: true, actor: { select: { name: true } } } },
    },
  });
  if (!r) throw notFound("That form");
  const events = r.events.map((e) => ({ id: e.id, kind: e.kind, note: e.note, actor: e.actor?.name ?? null, at: e.createdAt }));
  return {
    id: r.id, number: r.number, title: r.template.title, purpose: r.purpose as InternalPurpose, review: (r.template.review ?? "NONE") as Review,
    status: r.status, subjectLabel: r.subjectLabel, currentRevision: r.currentRevision, fields: r.version.fields as unknown as FieldDef[],
    draftAnswers: (r.draftAnswers ?? {}) as Record<string, unknown>, mine: r.raisedByUserId === ctx.user.id, raisedBy: r.raisedBy?.name ?? null,
    ownForm: r.raisedByUserId === ctx.user.id || (r.subjectEmployee?.memberId != null && r.subjectEmployee.memberId === ctx.memberId),
    assignmentId: r.assignmentId, dueOn: dayText(r.assignment?.dueOn ?? null),
    revisions: r.revisions.map((v) => ({ revision: v.revision, answers: v.answers as Record<string, unknown>, at: v.submittedAt, by: v.submittedBy?.name ?? null })),
    files: r.files.map((f) => ({ id: f.id, fieldKey: f.fieldKey, name: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes, firstRevision: f.firstRevision })),
    events,
    changeNote: r.status === "CHANGES_REQUESTED" ? ([...events].reverse().find((e) => e.kind === "CHANGES_REQUESTED")?.note ?? null) : null,
    needsPayment: r.needsPayment,
  };
}

export type DownloadableFile = { name: string; mimeType: string; bytes: Uint8Array };

// A form file leaves the server only through /api/form-files/[fileId]: row-level security shows it only to someone who
// can see its submission, and every download is audited (ids only).
export async function readFormFile(deps: FormRecordDeps, ctx: AuthContext, fileId: string): Promise<DownloadableFile> {
  requireAnyPermission(ctx, ["self:form", "form:review"]);
  const organizationId = requireOrganizationId(ctx);
  const f = id(fileId, "That file");
  const db = staffDb(deps.db, ctx);
  const row = await db.internalFormFile.findFirst({ where: { id: f, organizationId }, select: { submissionId: true, originalName: true, mimeType: true, storageKey: true } });
  if (!row) throw notFound("That file");
  const bytes = await deps.storage.get(row.storageKey);
  if (!bytes) throw notFound("That file");
  await deps.writeAudit(db, { organizationId, actorUserId: ctx.user.id, action: "form.file.downloaded", entityType: "internal_form_file", entityId: f,
    metadata: { submissionId: row.submissionId }, ...deps.client, now: deps.now });
  return { name: row.originalName, mimeType: row.mimeType, bytes };
}

export type AssignOptions = {
  template: { id: string; title: string; purpose: InternalPurpose; subject: string };
  fillers: { id: string; label: string }[];
  outlets: { id: string; name: string }[];
  employees: { id: string; label: string }[];
};

// What HR can choose from when assigning a form: who fills it in (active employees with a linked, active login), and what
// it is about (active outlets, active employees). Null when the form cannot be assigned now.
export async function assignOptions(rawDb: Db, ctx: AuthContext, templateId: string): Promise<AssignOptions | null> {
  requirePermission(ctx, "form:review");
  const organizationId = requireOrganizationId(ctx);
  const t = id(templateId);
  const db = staffDb(rawDb, ctx);
  const template = await db.formTemplate.findFirst({
    where: { id: t, organizationId, family: "INTERNAL", status: "PUBLISHED", starter: "HR_ASSIGNS", purpose: { not: "VOUCHER" } },
    select: { id: true, title: true, purpose: true, subject: true },
  });
  if (!template) return null;
  const [employees, outlets] = await Promise.all([
    db.employee.findMany({
      where: { organizationId, status: "ACTIVE" }, orderBy: { fullName: "asc" },
      select: { id: true, fullName: true, employeeCode: true, member: { select: { status: true, user: { select: { status: true } } } } },
    }),
    db.outlet.findMany({ where: { organizationId, isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const label = (e: { fullName: string; employeeCode: string }) => `${e.fullName} (${e.employeeCode})`;
  return {
    template: { id: template.id, title: template.title, purpose: template.purpose as InternalPurpose, subject: template.subject ?? "NONE" },
    fillers: employees.filter((e) => e.member?.status === "ACTIVE" && e.member.user?.status === "ACTIVE").map((e) => ({ id: e.id, label: label(e) })),
    outlets,
    employees: employees.map((e) => ({ id: e.id, label: label(e) })),
  };
}

// Who may be given form work: active employees with a linked, active login (for reassigning work whose filler left).
export async function fillerOptions(rawDb: Db, ctx: AuthContext): Promise<{ id: string; label: string }[]> {
  requirePermission(ctx, "form:review");
  const rows = await staffDb(rawDb, ctx).employee.findMany({
    where: { organizationId: requireOrganizationId(ctx), status: "ACTIVE", member: { status: "ACTIVE", user: { status: "ACTIVE" } } },
    orderBy: { fullName: "asc" }, select: { id: true, fullName: true, employeeCode: true },
  });
  return rows.map((e) => ({ id: e.id, label: `${e.fullName} (${e.employeeCode})` }));
}
