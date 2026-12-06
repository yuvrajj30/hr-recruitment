// Form Builder, step 1: the template service (src/lib/forms/templates.ts) against the DISPOSABLE test database, as the
// app's restricted account with real sessions. The database rules themselves are covered in form-builder.test.ts; this
// checks what the screens rely on: permission keys first, the right shapes, friendly refusals and audit lines.
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditEntry } from "@/lib/auth/audit";
import type { AuthContext } from "@/lib/auth/context";
import { ForbiddenError } from "@/lib/auth/errors";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import type { FieldDef } from "@/lib/forms/fields";
import {
  archiveTemplate, createTemplate, deleteTemplate, type FormDeps, getTemplate, getVersionFields, listTemplates, publishTemplate, restoreTemplate,
  saveFields, updateTemplate,
} from "@/lib/forms/templates";
import { RecruitmentError } from "@/lib/recruitment/errors";
import { realRoleIds } from "./roles-helper";
import { giveSession, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const rnd = () => randomBytes(4).toString("hex");
type Who = "sa" | "hr" | "emp" | "hrB";

const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef => ({ label: o.key, description: null, required: false, options: null, config: {}, ...o });
const AUDIT_FIELDS: FieldDef[] = [f({ key: "intro", label: "Before you start", type: "SECTION" }), f({ key: "floor_clean", label: "Floor clean?", type: "YES_NO", required: true })];
const AUDIT_INPUT = { title: "Opening checklist", description: "Every morning.", family: "INTERNAL" as const, purpose: "OUTLET_AUDIT" as const, starter: "HR_ASSIGNS" as const, subject: "OUTLET" as const, review: "HR_REVIEW" as const };

describe.skipIf(!enabled)("form template service (test database)", { timeout: 90_000 }, () => {
  let owner: Db;
  let db: Db;
  let raw: Client;
  const orgs: string[] = [];
  const userIds: string[] = [];
  const ctx = {} as Record<Who, AuthContext>;
  const audits: AuditEntry[] = [];
  const deps = (): FormDeps => ({ db, now: new Date(), client: { ipAddress: null, userAgent: null }, writeAudit: async (_tx, entry) => { audits.push(entry); } });

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 2 });
    db = createDb(runtimeUrl!, { max: 3 });
    raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    await raw.connect();
    const role = await realRoleIds(owner);
    const keyOf: Record<Who, RoleKey> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE", hrB: "HR_MANAGER" };
    const users = {} as Record<Who, { id: string; email: string; name: string }>;
    for (const who of Object.keys(keyOf) as Who[]) {
      users[who] = await owner.user.create({ data: { email: `${who}-${rnd()}@formsvc.example.test`, name: `${who} person` } });
      userIds.push(users[who].id);
    }
    const a = await owner.organization.create({ data: { slug: `formsvc-a-${rnd()}${rnd()}`, name: "Form service A", ownerUserId: users.sa.id, timezone: "Asia/Kolkata" } });
    const b = await owner.organization.create({ data: { slug: `formsvc-b-${rnd()}${rnd()}`, name: "Form service B", ownerUserId: users.hrB.id, timezone: "Asia/Kolkata" } });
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

  it("refuses an Employee everything, before touching the database", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    await expect(listTemplates(db, ctx.emp, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getTemplate(db, ctx.emp, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getVersionFields(db, ctx.emp, id, null)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createTemplate(deps(), ctx.emp, AUDIT_INPUT)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(updateTemplate(deps(), ctx.emp, id, AUDIT_INPUT)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveFields(deps(), ctx.emp, id, AUDIT_FIELDS)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(publishTemplate(deps(), ctx.emp, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(archiveTemplate(deps(), ctx.emp, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(restoreTemplate(deps(), ctx.emp, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(deleteTemplate(deps(), ctx.emp, id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("creates, edits, publishes twice and keeps every version readable", async () => {
    audits.length = 0;
    const id = await createTemplate(deps(), ctx.hr, AUDIT_INPUT);
    await saveFields(deps(), ctx.hr, id, AUDIT_FIELDS);
    expect(await publishTemplate(deps(), ctx.hr, id)).toBe(1);
    await saveFields(deps(), ctx.hr, id, [...AUDIT_FIELDS, f({ key: "notes", label: "Notes", type: "LONG_TEXT" })]);
    let t = await getTemplate(db, ctx.hr, id);
    expect(t).toMatchObject({ title: "Opening checklist", family: "INTERNAL", purpose: "OUTLET_AUDIT", status: "PUBLISHED", currentVersion: 1,
      hasUnpublishedChanges: true, fieldCount: 3, starter: "HR_ASSIGNS", subject: "OUTLET", review: "HR_REVIEW" });
    expect(t.fields.map((x) => x.key)).toEqual(["intro", "floor_clean", "notes"]);
    expect(await publishTemplate(deps(), ctx.hr, id)).toBe(2);
    t = await getTemplate(db, ctx.hr, id);
    expect(t.versions.map((v) => v.number)).toEqual([2, 1]);
    expect(t.hasUnpublishedChanges).toBe(false);
    // Field keys that any published version used, so the editor can lock them (review fix).
    expect([...t.publishedKeys].sort()).toEqual(["floor_clean", "intro", "notes"]);
    expect((await getVersionFields(db, ctx.hr, id, 1)).fields.map((x) => x.key)).toEqual(["intro", "floor_clean"]);
    expect((await getVersionFields(db, ctx.hr, id, null))).toMatchObject({ title: "Opening checklist", label: "Working copy" });
    expect(await getVersionFields(db, ctx.sa, id, 2)).toMatchObject({ label: "Version 2" });
    await expect(getVersionFields(db, ctx.hr, id, 9)).rejects.toMatchObject({ code: "not_found" });
    // One audit line per change, with ids and counts only (never the questions).
    expect(audits.map((a) => a.action)).toEqual(["form.template_created", "form.fields_saved", "form.published", "form.fields_saved", "form.published"]);
    expect(JSON.stringify(audits)).not.toMatch(/Floor clean|Before you start|Notes/);
    expect(audits[2]).toMatchObject({ entityType: "form_template", entityId: id, metadata: { purpose: "OUTLET_AUDIT", version: 1 } });
  });

  it("lists active and archived forms separately", async () => {
    const id = await createTemplate(deps(), ctx.hr, { ...AUDIT_INPUT, title: "To archive" });
    expect((await listTemplates(db, ctx.hr, {})).some((x) => x.id === id)).toBe(true);
    await archiveTemplate(deps(), ctx.hr, id);
    expect((await listTemplates(db, ctx.hr, {})).some((x) => x.id === id)).toBe(false);
    expect((await listTemplates(db, ctx.hr, { status: "ARCHIVED" })).map((x) => x.id)).toContain(id);
    await restoreTemplate(deps(), ctx.hr, id);
    expect((await getTemplate(db, ctx.hr, id)).status).toBe("DRAFT");
    await updateTemplate(deps(), ctx.hr, id, { title: "Renamed", description: null, starter: "HR_ASSIGNS", subject: "OUTLET", review: "NONE" });
    expect(await getTemplate(db, ctx.hr, id)).toMatchObject({ title: "Renamed", subject: "OUTLET", review: "NONE" });
    // WP1 F7: an outlet audit about nothing could never be started, so the settings are refused.
    await expect(updateTemplate(deps(), ctx.hr, id, { title: "Renamed", description: null, starter: "HR_ASSIGNS", subject: "NONE", review: "NONE" })).rejects.toThrow(/outlet audit is about an outlet/);
    await deleteTemplate(deps(), ctx.hr, id);
    await expect(getTemplate(db, ctx.hr, id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("explains why a form cannot be published, and turns database refusals into messages", async () => {
    const voucher = await createTemplate(deps(), ctx.hr, { title: "Petty cash", description: null, family: "INTERNAL", purpose: "VOUCHER", starter: "STAFF_STARTS", subject: "OUTLET", review: "APPROVAL" });
    await saveFields(deps(), ctx.hr, voucher, [f({ key: "amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } })]);
    const err = await publishTemplate(deps(), ctx.hr, voucher).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecruitmentError);
    expect(err).toMatchObject({ code: "invalid", message: expect.stringMatching(/Date spent/) });
    const published = await createTemplate(deps(), ctx.hr, AUDIT_INPUT);
    await saveFields(deps(), ctx.hr, published, AUDIT_FIELDS);
    await publishTemplate(deps(), ctx.hr, published);
    await expect(deleteTemplate(deps(), ctx.hr, published)).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/Archive it instead/) });
    await archiveTemplate(deps(), ctx.hr, published);
    await expect(saveFields(deps(), ctx.hr, published, AUDIT_FIELDS)).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/archived/) });
    // A type change against an earlier version is caught before the database is asked.
    await restoreTemplate(deps(), ctx.hr, published);
    await saveFields(deps(), ctx.hr, published, [f({ key: "floor_clean", type: "SHORT_TEXT" })]);
    await expect(publishTemplate(deps(), ctx.hr, published)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/floor_clean/) });
  });

  it("answers 'not found' for another organisation's form", async () => {
    const id = await createTemplate(deps(), ctx.hr, AUDIT_INPUT);
    await expect(getTemplate(db, ctx.hrB, id)).rejects.toMatchObject({ code: "not_found" });
    await expect(saveFields(deps(), ctx.hrB, id, AUDIT_FIELDS)).rejects.toMatchObject({ code: "not_found" });
    await expect(publishTemplate(deps(), ctx.hrB, id)).rejects.toMatchObject({ code: "not_found" });
    expect((await listTemplates(db, ctx.hrB, {})).some((x) => x.id === id)).toBe(false);
  });
  it("HR builds a candidate screening form; it is listed with its family, and a sensitive question gets a clear message", async () => {
    const id = await createTemplate(deps(), ctx.hr, { title: "HR screening", description: null, family: "RECRUITMENT", purpose: "HR_SCREENING", starter: null, subject: null, review: null });
    await saveFields(deps(), ctx.hr, id, [f({ key: "permit", label: "Do you have a work permit?", type: "YES_NO", required: true })]);
    await publishTemplate(deps(), ctx.hr, id);
    const t = await getTemplate(db, ctx.hr, id);
    expect(t).toMatchObject({ family: "RECRUITMENT", purpose: "HR_SCREENING", status: "PUBLISHED", starter: null, subject: null, review: null });
    expect((await listTemplates(db, ctx.hr, {})).find((x) => x.id === id)).toMatchObject({ family: "RECRUITMENT" });
    expect((await getVersionFields(db, ctx.hr, id, 1)).fields).toHaveLength(1);
    await expect(saveFields(deps(), ctx.hr, id, [f({ key: "dob", label: "Date of birth", type: "DATE" })]))
      .rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/date of birth, identity numbers or health/) });
    await saveFields(deps(), ctx.hr, id, [f({ key: "r", label: "Rate yourself", type: "RATING" })]);
    await expect(publishTemplate(deps(), ctx.hr, id)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/ratings, amounts or résumé/) });
  });
});
