import "server-only";
import { databaseMessage } from "@/lib/attendance/rules";
import { type AuthContext, requireOrganizationId, requirePermission } from "@/lib/auth/context";
import type { Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { type AppDeps, applicationScope, isUuid, PRIVACY_NOTICE_VERSION } from "@/lib/recruitment/applications";
import { closed, conflict, invalid, notFound, RecruitmentError } from "@/lib/recruitment/errors";
import { type FieldDef, RECRUITMENT_PURPOSES } from "./fields";
import { newLinkToken } from "./link-token";
import { FORM_DB_MESSAGES, formRefusal } from "./messages";
import { LINK_DAYS, type LinkState, linkState } from "./screening-rules";

// Form Builder, step 4: candidate screening forms, the HR side. HR (form:assign) sends a published screening form to an
// open application and gets the link ONCE: only the SHA-256 hash of its random token is stored, and the token is never
// logged. The database (app_rform_send / app_rform_cancel, migration 20261204000200) checks the permission again, takes
// the organisation from the session, locks the rows and writes the audit line. Answers are read through row-level
// security (form:read, candidate not removed). Design: docs/superpowers/specs/2026-11-28-form-builder-design.md 5.2-5.4.

export type ScreeningDeps = AppDeps & { appOrigin: string };

const CLOSED = new Set(["application_closed", "candidate_removed"]);
function friendly(error: unknown): Error {
  if (error instanceof RecruitmentError) return error;
  const msg = databaseMessage(error);
  if (!msg) return error as Error;
  if (/deadlock detected|could not serialize/i.test(msg)) return conflict("Someone else changed this at the same moment. Please try again.");
  const code = formRefusal(msg);
  if (!code) return error as Error;
  if (code === "not_found") return notFound("That application or form");
  if (CLOSED.has(code)) return closed(FORM_DB_MESSAGES[code]!);
  return code === "form_bad_transition" ? conflict("This link is no longer open. Reload the page.") : invalid(FORM_DB_MESSAGES[code]!);
}
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw friendly(e);
  }
}

// The application must be one this person may see (applicationScope), checked before the database is asked.
async function requireApplication(db: Db, ctx: AuthContext, applicationId: string): Promise<void> {
  if (!isUuid(applicationId)) throw notFound("That application");
  const found = await db.application.findFirst({ where: { AND: [applicationScope(ctx), { id: applicationId }] }, select: { id: true } });
  if (!found) throw notFound("That application");
}

export async function sendScreeningForm(deps: ScreeningDeps, ctx: AuthContext, input: { applicationId: string; templateId: string; days: number }):
  Promise<{ assignmentId: string; link: string }> {
  requirePermission(ctx, "form:assign");
  if (!Number.isInteger(input.days) || input.days < LINK_DAYS.min || input.days > LINK_DAYS.max) {
    throw invalid(FORM_DB_MESSAGES.form_bad_link!, { days: FORM_DB_MESSAGES.form_bad_link! });
  }
  if (!isUuid(input.templateId)) throw invalid("Choose a form.", { templateId: "Choose a form." });
  const db = staffDb(deps.db, ctx);
  await requireApplication(db, ctx, input.applicationId);
  const { token, hash } = newLinkToken();
  const assignmentId = await run(async () => (await db.$queryRaw<{ id: string }[]>`SELECT app_rform_send(${input.applicationId}::uuid,
    ${input.templateId}::uuid, ${hash}, ${input.days}::int, ${PRIVACY_NOTICE_VERSION})::text AS id`)[0]!.id);
  return { assignmentId, link: `${deps.appOrigin.replace(/\/+$/, "")}/f/${token}` };
}

export async function cancelScreeningLink(deps: ScreeningDeps | AppDeps, ctx: AuthContext, assignmentId: string): Promise<void> {
  requirePermission(ctx, "form:assign");
  if (!isUuid(assignmentId)) throw notFound("That link");
  await run(() => staffDb(deps.db, ctx).$queryRaw`SELECT app_rform_cancel(${assignmentId}::uuid)::text`);
}

export type ScreeningAnswer = { key: string; label: string; type: string; value: unknown; documentId: string | null };
export type ScreeningItem = {
  assignmentId: string; title: string; version: number; state: LinkState; sentAt: Date; expiresAt: Date; submittedAt: Date | null;
  fields: FieldDef[]; // the questions of the version the link was sent with, to show the answers in order
  answers: ScreeningAnswer[] | null;
};

// The screening forms sent for one application, newest first, with the answers of submitted ones. A file answer has
// one row per file (in order); the file is a candidate document, downloaded through /api/documents.
export async function applicationScreening(rawDb: Db, ctx: AuthContext, applicationId: string): Promise<ScreeningItem[]> {
  requirePermission(ctx, "form:read");
  const db = staffDb(rawDb, ctx);
  await requireApplication(db, ctx, applicationId);
  const now = new Date();
  const rows = await db.formAssignment.findMany({
    where: { organizationId: requireOrganizationId(ctx), applicationId },
    orderBy: [{ assignedAt: "desc" }, { id: "desc" }],
    select: {
      id: true, status: true, assignedAt: true, tokenExpiresAt: true, completedAt: true,
      template: { select: { title: true } }, version: { select: { number: true, fields: true } },
      submissions: { select: { submittedAt: true, answers: { orderBy: [{ fieldKey: "asc" }, { fileIndex: "asc" }],
        select: { fieldKey: true, fieldLabel: true, fieldType: true, value: true, documentId: true } } } },
    },
  });
  return rows.map((r) => {
    const sub = r.submissions[0] ?? null;
    return {
      assignmentId: r.id, title: r.template.title, version: r.version.number, fields: r.version.fields as FieldDef[],
      state: linkState({ status: r.status, tokenExpiresAt: r.tokenExpiresAt }, now),
      sentAt: r.assignedAt, expiresAt: r.tokenExpiresAt, submittedAt: sub?.submittedAt ?? r.completedAt ?? null,
      answers: sub ? sub.answers.map((a) => ({ key: a.fieldKey, label: a.fieldLabel, type: a.fieldType, value: a.value ?? null, documentId: a.documentId })) : null,
    };
  });
}

// Published screening forms this person may send.
export async function screeningTemplates(rawDb: Db, ctx: AuthContext): Promise<{ id: string; title: string }[]> {
  requirePermission(ctx, "form:assign");
  return staffDb(rawDb, ctx).formTemplate.findMany({
    where: { organizationId: requireOrganizationId(ctx), family: "RECRUITMENT", purpose: { in: [...RECRUITMENT_PURPOSES] }, status: "PUBLISHED",
      currentVersionId: { not: null } },
    orderBy: [{ title: "asc" }, { id: "asc" }],
    select: { id: true, title: true },
  });
}
