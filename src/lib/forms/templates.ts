import "server-only";
import type { AuditWriter } from "@/lib/auth/audit";
import { type AuthContext, requireOrganizationId, requirePermission } from "@/lib/auth/context";
import type { Prisma } from "@/generated/prisma/client";
import { databaseMessage, isUuid } from "@/lib/attendance/rules";
import type { Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { conflict, invalid, notFound, RecruitmentError } from "@/lib/recruitment/errors";
import {
  type FieldDef, type FieldType, type FormFamily, type FormPurpose, RECRUITMENT_PURPOSES, publishProblems, type Review, type Starter, type Subject, type TemplateDetails, type TemplateInput,
} from "./fields";
import { FORM_DB_MESSAGES, formRefusal } from "./messages";

// Form Builder, step 1: form templates (the definitions people build), read through row-level security and changed
// only through the app_form_* database functions (migration 20261128000100_form_builder_definitions), which check
// form:manage again, take the organisation from the session and lock the template.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md section 4.

export type FormDeps = { db: Db; now: Date; writeAudit: AuditWriter; client: { ipAddress: string | null; userAgent: string | null } };
type Tx = Prisma.TransactionClient;
type Meta = Record<string, string | number | boolean | null>;
export type TemplateStatus = "DRAFT" | "PUBLISHED" | "ARCHIVED";

const CONFLICTS = new Set(["form_archived", "form_not_archived", "form_published_cannot_delete"]);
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
async function audit(deps: FormDeps, tx: Tx, ctx: AuthContext, organizationId: string, action: string, entityId: string, metadata: Meta = {}) {
  await deps.writeAudit(tx, { organizationId, actorUserId: ctx.user.id, action, entityType: "form_template", entityId, metadata, ...deps.client, now: deps.now });
}

// ---------------------------------------------------------------------------
// Shapes handed to the screens (plain values)
// ---------------------------------------------------------------------------
export type TemplateListItem = {
  id: string; title: string; family: FormFamily; purpose: FormPurpose; status: TemplateStatus; currentVersion: number | null; hasUnpublishedChanges: boolean;
  fieldCount: number; updatedAt: Date;
};
export type VersionInfo = { id: string; number: number; publishedAt: Date; publishedBy: string | null };
export type TemplateDetail = TemplateListItem & {
  description: string | null; starter: Starter | null; subject: Subject | null; review: Review | null; fields: FieldDef[]; versions: VersionInfo[];
  // Field keys used by any published version: answers are matched by them, so the editor keeps them fixed.
  publishedKeys: string[];
};

const listSelect = {
  id: true, title: true, family: true, purpose: true, status: true, hasUnpublishedChanges: true, updatedAt: true,
  currentVersion: { select: { number: true } }, _count: { select: { fields: true } },
} satisfies Prisma.FormTemplateSelect;
const toListItem = (t: Prisma.FormTemplateGetPayload<{ select: typeof listSelect }>): TemplateListItem => ({
  id: t.id, title: t.title, family: t.family as FormFamily, purpose: t.purpose as FormPurpose, status: t.status as TemplateStatus, currentVersion: t.currentVersion?.number ?? null,
  hasUnpublishedChanges: t.hasUnpublishedChanges, fieldCount: t._count.fields, updatedAt: t.updatedAt,
});

type FieldRow = { key: string; label: string; description: string | null; type: string; required: boolean; options: unknown; config: unknown };
const toFieldDef = (r: FieldRow): FieldDef => ({
  key: r.key, label: r.label, description: r.description, type: r.type as FieldType, required: r.required,
  options: Array.isArray(r.options) ? (r.options as FieldDef["options"]) : null,
  config: r.config && typeof r.config === "object" && !Array.isArray(r.config) ? (r.config as FieldDef["config"]) : {},
});
const fieldSelect = { key: true, label: true, description: true, type: true, required: true, options: true, config: true } satisfies Prisma.FormFieldSelect;

// The builder's templates: every internal one, and the candidate screening ones (step 4). Recruitment templates of other
// purposes (an initial application form, interview evaluations) are not built here yet.
const BUILDER_TEMPLATES = { OR: [{ family: "INTERNAL" }, { family: "RECRUITMENT", purpose: { in: [...RECRUITMENT_PURPOSES] } }] } satisfies Prisma.FormTemplateWhereInput;

// ---------------------------------------------------------------------------
// Reading (form:read)
// ---------------------------------------------------------------------------
export async function listTemplates(rawDb: Db, ctx: AuthContext, filter: { status?: "ACTIVE" | "ARCHIVED" }): Promise<TemplateListItem[]> {
  requirePermission(ctx, "form:read");
  const organizationId = requireOrganizationId(ctx);
  const rows = await staffDb(rawDb, ctx).formTemplate.findMany({
    where: { organizationId, ...BUILDER_TEMPLATES, status: filter.status === "ARCHIVED" ? "ARCHIVED" : { in: ["DRAFT", "PUBLISHED"] } },
    orderBy: [{ updatedAt: "desc" }], take: 500, select: listSelect,
  });
  return rows.map(toListItem);
}

export async function getTemplate(rawDb: Db, ctx: AuthContext, id: string): Promise<TemplateDetail> {
  requirePermission(ctx, "form:read");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(id)) throw notFound("That form");
  const t = await staffDb(rawDb, ctx).formTemplate.findFirst({
    where: { id, organizationId, ...BUILDER_TEMPLATES },
    select: {
      ...listSelect, description: true, family: true, starter: true, subject: true, review: true,
      fields: { orderBy: [{ position: "asc" }, { key: "asc" }], select: fieldSelect },
      versions: { orderBy: { number: "desc" }, select: { id: true, number: true, fields: true, publishedAt: true, publishedBy: { select: { name: true } } } },
    },
  });
  if (!t) throw notFound("That form");
  return {
    ...toListItem(t), description: t.description, starter: t.starter as Starter | null, subject: t.subject as Subject | null,
    review: t.review as Review | null, fields: t.fields.map(toFieldDef),
    versions: t.versions.map((v) => ({ id: v.id, number: v.number, publishedAt: v.publishedAt, publishedBy: v.publishedBy?.name ?? null })),
    publishedKeys: [...new Set(t.versions.flatMap((v) => (Array.isArray(v.fields) ? (v.fields as FieldRow[]) : []).map((f) => f.key)))],
  };
}

// The fields of one published version, or of the working copy (version = null), for the preview.
export async function getVersionFields(rawDb: Db, ctx: AuthContext, templateId: string, version: number | null): Promise<{ title: string; fields: FieldDef[]; label: string }> {
  requirePermission(ctx, "form:read");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(templateId)) throw notFound("That form");
  const db = staffDb(rawDb, ctx);
  const t = await db.formTemplate.findFirst({ where: { id: templateId, organizationId, ...BUILDER_TEMPLATES }, select: { title: true } });
  if (!t) throw notFound("That form");
  if (version === null) {
    const rows = await db.formField.findMany({ where: { organizationId, templateId }, orderBy: [{ position: "asc" }, { key: "asc" }], select: fieldSelect });
    return { title: t.title, fields: rows.map(toFieldDef), label: "Working copy" };
  }
  const v = await db.formTemplateVersion.findFirst({ where: { organizationId, templateId, number: version }, select: { fields: true } });
  if (!v || !Array.isArray(v.fields)) throw notFound("That version");
  return { title: t.title, fields: (v.fields as FieldRow[]).map(toFieldDef), label: `Version ${version}` };
}

// ---------------------------------------------------------------------------
// Changing (form:manage). Each change is one transaction: the database function, then the audit line (ids and counts
// only, never the questions).
// ---------------------------------------------------------------------------
export async function createTemplate(deps: FormDeps, ctx: AuthContext, input: TemplateInput): Promise<string> {
  requirePermission(ctx, "form:manage");
  const organizationId = requireOrganizationId(ctx);
  return run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app_form_create_template(${input.title}, ${input.description}, ${input.family}, ${input.purpose}::"FormPurpose", ${input.starter},
        ${input.subject}, ${input.review})::text AS id`;
    const id = rows[0]!.id;
    await audit(deps, tx, ctx, organizationId, "form.template_created", id, { purpose: input.purpose });
    return id;
  }));
}

export async function updateTemplate(deps: FormDeps, ctx: AuthContext, id: string, input: TemplateDetails): Promise<void> {
  requirePermission(ctx, "form:manage");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(id)) throw notFound("That form");
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_form_update_template(${id}::uuid, ${input.title}, ${input.description}, ${input.starter}, ${input.subject},
      ${input.review})::text AS ok`;
    await audit(deps, tx, ctx, organizationId, "form.template_updated", id);
  }));
}

export async function saveFields(deps: FormDeps, ctx: AuthContext, id: string, fields: FieldDef[]): Promise<void> {
  requirePermission(ctx, "form:manage");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(id)) throw notFound("That form");
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    await tx.$queryRaw`SELECT app_form_save_fields(${id}::uuid, ${JSON.stringify(fields)}::jsonb)::text AS ok`;
    await audit(deps, tx, ctx, organizationId, "form.fields_saved", id, { fieldCount: fields.length });
  }));
}

// Publishes the working copy as the next version and returns its number. The full rules run first, so people get a
// clear message; the database checks the structure again.
export async function publishTemplate(deps: FormDeps, ctx: AuthContext, id: string): Promise<number> {
  requirePermission(ctx, "form:manage");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(id)) throw notFound("That form");
  return run(async () => {
    const db = staffDb(deps.db, ctx);
    const t = await db.formTemplate.findFirst({
      where: { id, organizationId, ...BUILDER_TEMPLATES },
      select: { purpose: true, review: true, fields: { orderBy: [{ position: "asc" }, { key: "asc" }], select: fieldSelect }, versions: { select: { fields: true } } },
    });
    if (!t) throw notFound("That form");
    const publishedTypes: Record<string, FieldType> = {};
    for (const v of t.versions) for (const fld of (Array.isArray(v.fields) ? v.fields : []) as FieldRow[]) publishedTypes[fld.key] ??= fld.type as FieldType;
    const problems = publishProblems(t.fields.map(toFieldDef), t.purpose as FormPurpose, publishedTypes, (t.review ?? undefined) as Review | undefined);
    if (problems.length) throw invalid(problems.join(" "));
    return db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ n: number }[]>`SELECT app_form_publish(${id}::uuid) AS n`;
      const version = rows[0]!.n;
      await audit(deps, tx, ctx, organizationId, "form.published", id, { purpose: t.purpose, version, fieldCount: t.fields.length });
      return version;
    });
  });
}

async function simple(deps: FormDeps, ctx: AuthContext, id: string, fn: "app_form_archive" | "app_form_restore" | "app_form_delete_template", action: string) {
  requirePermission(ctx, "form:manage");
  const organizationId = requireOrganizationId(ctx);
  if (!isUuid(id)) throw notFound("That form");
  await run(() => staffDb(deps.db, ctx).$transaction(async (tx) => {
    // The function name is one of three fixed names (never user input).
    await tx.$queryRawUnsafe(`SELECT ${fn}($1::uuid)::text AS ok`, id);
    await audit(deps, tx, ctx, organizationId, action, id);
  }));
}
export const archiveTemplate = (deps: FormDeps, ctx: AuthContext, id: string) => simple(deps, ctx, id, "app_form_archive", "form.archived");
export const restoreTemplate = (deps: FormDeps, ctx: AuthContext, id: string) => simple(deps, ctx, id, "app_form_restore", "form.restored");
export const deleteTemplate = (deps: FormDeps, ctx: AuthContext, id: string) => simple(deps, ctx, id, "app_form_delete_template", "form.template_deleted");
