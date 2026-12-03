// Internal forms through the service layer (src/lib/forms/internal.ts, src/lib/forms/housekeeping.ts), against the
// DISPOSABLE test database and a temporary file store. The database rules are covered in internal-forms.test.ts; this
// checks what the screens rely on: files checked by content, stored and cleaned up, readable only by those who may see
// the form (and audited), messages per question on submit, the "My forms" lists, and the daily clean-up of files.
// Plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 6.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditEntry } from "@/lib/auth/audit";
import type { AuthContext } from "@/lib/auth/context";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { runFormHousekeeping } from "@/lib/forms/housekeeping";
import { listMyNotifications } from "@/lib/notifications/notifications";
import { assignForm, internalRecords, myForms, readFormFile, saveDraft, startAssignment, submitForm, uploadFile } from "@/lib/forms/internal";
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

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const jpeg = () => ({ name: "shelf.jpg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]) });
const pdf = () => ({ name: "list.pdf", bytes: new Uint8Array([...ascii("%PDF-1.7\n"), ...randomBytes(200)]) });
const exe = () => ({ name: "photo.jpg", bytes: new Uint8Array([...ascii("MZ"), ...randomBytes(200)]) });
const upload = (f: { name: string; bytes: Uint8Array }) => ({ name: f.name, size: f.bytes.length, bytes: f.bytes });

describe.skipIf(!enabled)("internal forms service (test database)", { timeout: 120_000 }, () => {
  let owner: Db;
  let db: Db;
  let mdb: Db;
  let raw: Client;
  const orgs: string[] = [];
  const userIds: string[] = [];
  const ctx = {} as Record<Who, AuthContext>;
  const emp = {} as Record<"emp" | "emp2", string>;
  let outlet = "";
  let audit = "";
  let general = "";
  let storeDir = "";
  const audits: AuditEntry[] = [];
  const deps = (): AppDeps => ({ db, now: new Date(), storage: createLocalStorage(storeDir), client: { ipAddress: null, userAgent: null },
    writeAudit: async (_tx, entry) => { audits.push(entry); } });
  const formFiles = (): string[] => {
    const dir = path.join(storeDir, "forms");
    if (!existsSync(dir)) return [];
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(path.join(d, n)).isDirectory() ? walk(path.join(d, n)) : [path.join(d, n)]));
    return walk(dir);
  };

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
      users[who] = await owner.user.create({ data: { email: `${who}-${rnd()}@iformsvc.example.test`, name: `${who} person` } });
      userIds.push(users[who].id);
    }
    const a = await owner.organization.create({ data: { slug: `iformsvc-a-${rnd()}${rnd()}`, name: "Forms service A", ownerUserId: users.sa.id, timezone: "Asia/Kolkata" } });
    const b = await owner.organization.create({ data: { slug: `iformsvc-b-${rnd()}${rnd()}`, name: "Forms service B", ownerUserId: users.hrB.id, timezone: "Asia/Kolkata" } });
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
      if (who === "emp" || who === "emp2") {
        emp[who] = (await raw.query(`INSERT INTO employees (organization_id, employee_code, full_name, joined_on, outlet_id, member_id, updated_at)
          VALUES ($1, $2, $3, '2026-01-01', $4, $5, now()) RETURNING id`, [a.id, `SV-${who}-${rnd()}`.toUpperCase(), `Person ${who}`, outlet, m.id])).rows[0].id;
      }
    }
    const make = async (title: string, purpose: string, starter: string, subject: string, review: string) => {
      const run = async (sql: string, ...params: unknown[]) => (await (await import("@/lib/db-context")).staffDb(db, ctx.hr).$queryRawUnsafe<{ id: string }[]>(sql, ...params));
      const id = (await run(`SELECT app_form_create_template($1, NULL, 'INTERNAL', $2::"FormPurpose", $3, $4, $5)::text AS id`, title, purpose, starter, subject, review))[0]!.id;
      await run(`SELECT app_form_save_fields($1::uuid, $2::jsonb)::text AS id`, id, JSON.stringify([
        { key: "clean", label: "Is it clean?", type: "YES_NO", required: true },
        { key: "photo", label: "Photo", type: "FILE_UPLOAD", config: { maxFiles: 2, kinds: ["photo"] } },
      ]));
      await run(`SELECT app_form_publish($1::uuid)::text AS id`, id);
      return id;
    };
    audit = await make("Opening checklist", "OUTLET_AUDIT", "HR_ASSIGNS", "OUTLET", "HR_REVIEW");
    general = await make("Suggestion", "GENERAL", "STAFF_STARTS", "NONE", "NONE");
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

  const newDraft = async (who: "emp" | "emp2" = "emp") => {
    const a = await assignForm(deps(), ctx.hr, { templateId: audit, fillerEmployeeId: emp[who], subjectOutletId: outlet, subjectEmployeeId: null, dueOn: null });
    return startAssignment(deps(), ctx[who], a);
  };

  it("uploads a photo into a draft, refuses an EXE renamed .jpg and a PDF on a photo-only field, and leaves no file on disk after a refusal", async () => {
    const s = await newDraft();
    const before = formFiles().length;
    const id = await uploadFile(deps(), ctx.emp, s, "photo", upload(jpeg()));
    expect(formFiles().length).toBe(before + 1);
    await expect(uploadFile(deps(), ctx.emp, s, "photo", upload(exe()))).rejects.toThrow(/is not a photo/);
    await expect(uploadFile(deps(), ctx.emp, s, "photo", upload(pdf()))).rejects.toThrow(/not allowed for this question/);
    await expect(uploadFile(deps(), ctx.emp2, s, "photo", upload(jpeg()))).rejects.toThrow(/not found/);
    expect(formFiles().length).toBe(before + 1);
    expect(audits.at(-1)?.metadata).not.toHaveProperty("name");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reads a file for the filler and HR, audited, and answers not found to a colleague and another organisation", async () => {
    const s = await newDraft();
    const id = await uploadFile(deps(), ctx.emp, s, "photo", upload(jpeg()));
    expect((await readFormFile(deps(), ctx.emp, id)).mimeType).toBe("image/jpeg");
    expect((await readFormFile(deps(), ctx.hr, id)).bytes.length).toBeGreaterThan(0);
    expect(audits.at(-1)).toMatchObject({ action: "form.file.downloaded", entityId: id });
    await expect(readFormFile(deps(), ctx.emp2, id)).rejects.toThrow(/not found/);
    await expect(readFormFile(deps(), ctx.hrB, id)).rejects.toThrow(/not found/);
    await expect(readFormFile(deps(), ctx.emp, "not-a-uuid")).rejects.toThrow(/not found/);
  });

  it("gives a message per question on submit, then submits and lists the work in My forms", async () => {
    const s = await newDraft("emp2");
    const mine = await myForms(db, ctx.emp2);
    expect(mine.assignments.find((a) => a.submissionId === s)).toMatchObject({ title: "Opening checklist", subjectLabel: "Main", submissionStatus: "DRAFT" });
    expect(mine.startable.map((t) => t.title)).toEqual(["Suggestion"]);
    await saveDraft(deps(), ctx.emp2, s, {});
    expect(await submitForm(deps(), ctx.emp2, s, 0)).toEqual({ ok: false, fieldErrors: { clean: "Answer this question." } });
    await saveDraft(deps(), ctx.emp2, s, { clean: true });
    const r = await submitForm(deps(), ctx.emp2, s, 0);
    expect(r).toMatchObject({ ok: true, number: expect.stringMatching(/^AUD-\d{4}-\d{4}$/) });
    await expect(submitForm(deps(), ctx.emp2, s, 0)).rejects.toThrow(/moved on|changed since/);
    expect((await myForms(db, ctx.emp2)).submissions.find((x) => x.id === s)).toMatchObject({ status: "SUBMITTED" });
    expect(general).toBeTruthy();
  });

  it("the daily clean-up deletes unreferenced files from the database and from disk", async () => {
    const s = await newDraft();
    const id = await uploadFile(deps(), ctx.emp, s, "photo", upload(jpeg()));
    const key = (await raw.query(`SELECT storage_key FROM internal_form_files WHERE id = $1`, [id])).rows[0].storage_key as string;
    await raw.query(`ALTER TABLE internal_form_files DISABLE TRIGGER internal_form_files_append_only`);
    try {
      await raw.query(`UPDATE internal_form_files SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
    } finally {
      await raw.query(`ALTER TABLE internal_form_files ENABLE TRIGGER internal_form_files_append_only`);
    }
    expect(existsSync(path.join(storeDir, key))).toBe(true);
    const r = await runFormHousekeeping(mdb, createLocalStorage(storeDir));
    expect(r?.filesRemoved).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(storeDir, key))).toBe(false);
    await expect(runFormHousekeeping(db, createLocalStorage(storeDir))).rejects.toThrow(/permission denied/); // not the web app's account
  });

  it("links each form notification to the right page: the filler's own form, or HR's record", async () => {
    const s = await newDraft("emp2");
    await saveDraft(deps(), ctx.emp2, s, { clean: true });
    expect(await submitForm(deps(), ctx.emp2, s, 0)).toMatchObject({ ok: true });
    const forFiller = await listMyNotifications(db, ctx.emp2);
    expect(forFiller.find((n) => n.type === "IFORM_ASSIGNED")?.href).toBe("/forms/inbox");
    const forHr = await listMyNotifications(db, ctx.hr);
    expect(forHr.find((n) => n.type === "IFORM_SUBMITTED")?.href).toBe(`/forms/submissions/${s}`);
  });

  it("lets HR find a draft that has not been sent, and links waiting work to it (final review, Important 3)", async () => {
    const s = await newDraft("emp2");
    const drafts = await internalRecords(db, ctx.hr, { status: "DRAFT" });
    expect(drafts.records.map((r) => r.id)).toContain(s);
    const waiting = (await internalRecords(db, ctx.hr)).open;
    expect(waiting.find((a) => a.submissionId === s)).toBeTruthy();
  });
});
