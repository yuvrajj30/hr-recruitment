// Form Builder, step 4: the screening services (src/lib/forms/screening.ts for HR, src/lib/forms/candidate-link.ts for the
// candidate's link), against the DISPOSABLE test database and a temporary file store. The database rules are covered in
// screening-forms.test.ts; this checks what the screens rely on.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "@/lib/auth/context";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { openLink, submitLink, unstageFromLink, uploadToLink } from "@/lib/forms/candidate-link";
import { applicationScreening, cancelScreeningLink, screeningTemplates, sendScreeningForm } from "@/lib/forms/screening";
import { PRIVACY_NOTICE_VERSION } from "@/lib/recruitment/privacy-rules";
import { createLocalStorage } from "@/lib/recruitment/storage";
import { enabled, runtimeUrl, sha, type K, type Who, World } from "./screening-helper";
import { giveSession } from "./session-helper";

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const pdf = (n = 200) => ({ name: "cert.pdf", bytes: new Uint8Array([...ascii("%PDF-1.7\n"), ...randomBytes(n)]) });
const exe = () => ({ name: "cert.pdf", bytes: new Uint8Array([...ascii("MZ"), ...randomBytes(200)]) });
const upload = (f: { name: string; bytes: Uint8Array }) => ({ name: f.name, size: f.bytes.length, bytes: f.bytes });
const MB = 1024 * 1024;
const SECRET = "x".repeat(40);
const ORIGIN = "https://cafeos.example.test";
const ANSWERS = { permit: true, city: "Pune", why: "I like coffee.", years: 3 };

describe.skipIf(!enabled)("screening services (test database)", { timeout: 120_000 }, () => {
  const w = new World();
  let db: Db;
  let storeDir = "";
  const ctx = {} as Record<`${K}${Who}`, AuthContext>;
  const staffDeps = () => ({ db, now: new Date(), storage: createLocalStorage(storeDir), client: { ipAddress: null, userAgent: null },
    writeAudit: async () => undefined, appOrigin: ORIGIN });
  const linkDeps = () => ({ db, now: new Date(), storage: createLocalStorage(storeDir), secret: SECRET });
  const ip = () => `10.0.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
  const files = (): string[] => {
    const dir = path.join(storeDir, "screening");
    if (!existsSync(dir)) return [];
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(path.join(d, n)).isDirectory() ? walk(path.join(d, n)) : [path.join(d, n)]));
    return walk(dir);
  };
  const tokenOf = (link: string) => link.slice(`${ORIGIN}/f/`.length);

  beforeAll(async () => {
    await w.setup("screensvc");
    db = createDb(runtimeUrl!, { max: 3 });
    storeDir = mkdtempSync(path.join(tmpdir(), "cafeos-screening-store-"));
    const keyOf: Record<Who, RoleKey> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE" };
    for (const k of ["a", "b"] as const) {
      const org = (await w.raw.query(`SELECT id, name, slug FROM organizations WHERE id = $1`, [w.o[k].org])).rows[0];
      for (const who of ["sa", "hr", "emp"] as const) {
        const u = (await w.raw.query(`SELECT id, email, name FROM users WHERE id = $1`, [w.o[k].user[who]])).rows[0];
        const m = (await w.raw.query(`SELECT id FROM organization_members WHERE organization_id = $1 AND user_id = $2`, [org.id, u.id])).rows[0].id;
        ctx[`${k}${who}`] = await giveSession(w.owner, {
          sessionId: "00000000-0000-0000-0000-000000000000", user: { ...u, isPlatformAdmin: false },
          organization: { id: org.id, name: org.name, slug: org.slug }, memberId: m, expiresAt: new Date(), absoluteExpiresAt: new Date(),
          roleKeys: [keyOf[who]], permissions: new Set(ROLE_PERMISSIONS[keyOf[who]]),
        } as AuthContext);
      }
    }
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect();
    await w.teardown();
    if (storeDir) rmSync(storeDir, { recursive: true, force: true });
  });

  it("sendScreeningForm returns a link once; the database holds only its hash", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Asha");
    const tpl = await w.screeningTemplate("a");
    expect((await screeningTemplates(db, ctx.ahr)).map((t) => t.id)).toContain(tpl);
    const r = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: tpl, days: 7 });
    expect(r.link).toMatch(/^https:\/\/cafeos\.example\.test\/f\/[A-Za-z0-9_-]{43}$/);
    const row = (await w.raw.query(`SELECT access_token_hash FROM form_assignments WHERE id = $1`, [r.assignmentId])).rows[0];
    expect(row.access_token_hash).toBe(sha(tokenOf(r.link)));
    expect(JSON.stringify(await w.raw.query(`SELECT * FROM audit_logs WHERE entity_id = $1`, [r.assignmentId]).then((x) => x.rows))).not.toContain(tokenOf(r.link));
    const list = await applicationScreening(db, ctx.ahr, c.app);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ assignmentId: r.assignmentId, title: "Screening", version: 1, state: "open", answers: null });
    await cancelScreeningLink(staffDeps(), ctx.ahr, r.assignmentId);
    expect((await applicationScreening(db, ctx.ahr, c.app))[0]!.state).toBe("cancelled");
    await expect(sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: tpl, days: 31 })).rejects.toThrow(/1 to 30/);
  });

  it("people without access cannot send or read for others", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Bala");
    const tpl = await w.screeningTemplate("a");
    await expect(sendScreeningForm(staffDeps(), ctx.aemp, { applicationId: c.app, templateId: tpl, days: 7 })).rejects.toThrow();
    await expect(applicationScreening(db, ctx.aemp, c.app)).rejects.toThrow();
    await expect(sendScreeningForm(staffDeps(), ctx.bhr, { applicationId: c.app, templateId: tpl, days: 7 })).rejects.toThrow(/not found/i);
    await expect(applicationScreening(db, ctx.bhr, c.app)).rejects.toThrow(/not found/i);
    expect(await screeningTemplates(db, ctx.bhr)).not.toContainEqual(expect.objectContaining({ id: tpl }));
  });

  it("an upload refused by the database leaves no file on disk", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Chitra");
    const tpl = await w.screeningTemplate("a");
    const { link } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: tpl, days: 7 });
    const t = tokenOf(link);
    const before = files().length;
    // A renamed program and a file over 5 MB: refused before anything is stored.
    await expect(uploadToLink(linkDeps(), t, ip(), "cert", upload(exe()))).rejects.toThrow(/not a photo/);
    await expect(uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf(5 * MB)))).rejects.toThrow(/5 MB/);
    // Three files fit; a fourth is refused by the database and removed again.
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf(5 * MB - 100))));
    expect(files().length).toBe(before + 3);
    await expect(uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf()))).rejects.toThrow(/limit/i);
    expect(files().length).toBe(before + 3);
    // A question that takes no files: refused by the database, and nothing stays. (The 15 MB total is checked in
    // screening-forms.test.ts; every database refusal takes this same path.)
    await expect(uploadToLink(linkDeps(), t, ip(), "city", upload(pdf()))).rejects.toThrow(/not allowed/);
    expect(files().length).toBe(before + 3);
    // Taking one back removes its file.
    await unstageFromLink(linkDeps(), t, ip(), ids[0]!);
    expect(files().length).toBe(before + 2);
    const view = await openLink(linkDeps(), t, ip());
    expect(view.state === "open" && view.staged.map((s) => s.id).sort()).toEqual(ids.slice(1).sort());
  });

  it("submitLink gives per-question messages before the database is asked", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Dev");
    const tpl = await w.screeningTemplate("a");
    const { link } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: tpl, days: 7 });
    const t = tokenOf(link);
    const bad = await submitLink(linkDeps(), t, ip(), { city: "x".repeat(300), years: 99 });
    expect(bad.ok).toBe(false);
    expect(Object.keys(bad.ok ? {} : bad.fieldErrors).sort()).toEqual(["city", "permit", "years"]);
    expect((await openLink(linkDeps(), t, ip())).state).toBe("open");
    // Unknown or wrong tokens show nothing about the company.
    for (const junk of ["", "abc", "A".repeat(43), "x".repeat(5000)]) expect(await openLink(linkDeps(), junk, ip()), junk).toEqual({ state: "unavailable" });
  });

  it("no answer text in audit_logs after a full send-open-upload-submit", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Esha");
    const tpl = await w.screeningTemplate("a");
    const { link, assignmentId } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: tpl, days: 7 });
    const t = tokenOf(link);
    const before = files().length;
    const view = await openLink(linkDeps(), t, ip());
    expect(view).toMatchObject({ state: "open", organizationName: "Screening a", jobTitle: "Barista a", formTitle: "Screening" });
    const f1 = await uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf()));
    await uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf())); // staged, never submitted
    const r = await submitLink(linkDeps(), t, ip(), { ...ANSWERS, cert: [f1] });
    expect(r).toEqual({ ok: true });
    expect((await openLink(linkDeps(), t, ip())).state).toBe("unavailable");
    const s = (await applicationScreening(db, ctx.ahr, c.app))[0]!;
    expect(s.state).toBe("submitted");
    const by = Object.fromEntries((s.answers ?? []).map((a) => [a.key, a]));
    expect(by.permit!.value).toBe(true);
    expect(by.city!.value).toBe("Pune");
    expect(by.cert!.documentId).toMatch(/^[0-9a-f-]{36}$/);
    // The unused staged file is gone from disk; the submitted one stays.
    const key = (await w.raw.query(`SELECT storage_key FROM candidate_documents WHERE application_id = $1`, [c.app])).rows[0].storage_key as string;
    expect(files().length).toBe(before + 1);
    expect(existsSync(path.join(storeDir, key))).toBe(true);
    const audit = JSON.stringify((await w.raw.query(`SELECT action, entity_id, metadata FROM audit_logs WHERE organization_id = $1`, [w.o.a.org])).rows);
    expect(audit).toContain(assignmentId);
    expect(audit).not.toMatch(/Pune|coffee|cert\.pdf/);
  });

  it("a candidate who corrects their answers several times is not locked out", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Gita");
    const { link } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: await w.screeningTemplate("a"), days: 7 });
    const addr = ip();
    // Answers refused by the page's own checks do not use up the 5 submits.
    for (let i = 0; i < 6; i++) expect((await submitLink(linkDeps(), tokenOf(link), addr, { years: 99 })).ok).toBe(false);
    expect(await submitLink(linkDeps(), tokenOf(link), addr, ANSWERS)).toEqual({ ok: true });
  });

  it("a file cleared by the daily job gets a message under its question", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Hema");
    const { link } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: await w.screeningTemplate("a"), days: 7 });
    const t = tokenOf(link);
    const f = await uploadToLink(linkDeps(), t, ip(), "cert", upload(pdf()));
    await w.raw.query(`DELETE FROM form_upload_stage WHERE id = $1`, [f]); // as housekeeping does after 24 hours
    const r = await submitLink(linkDeps(), t, ip(), { ...ANSWERS, cert: [f] });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.fieldErrors.cert).toMatch(/upload it again/);
    expect((await openLink(linkDeps(), t, ip())).state).toBe("open");
  });

  it("the submission records the privacy notice version shown when the candidate sends it", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Indu");
    const { link, assignmentId } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: await w.screeningTemplate("a"), days: 7 });
    await w.raw.query(`UPDATE form_assignments SET notice_version = '2020-01-1' WHERE id = $1`, [assignmentId]); // the notice changed since
    expect(await submitLink(linkDeps(), tokenOf(link), ip(), ANSWERS)).toEqual({ ok: true });
    const row = (await w.raw.query(`SELECT notice_version FROM form_submissions WHERE assignment_id = $1`, [assignmentId])).rows[0];
    expect(row.notice_version).toBe(PRIVACY_NOTICE_VERSION);
  });

  it("an upload to a link that is not open writes nothing to disk", async () => {
    const puts: string[] = [];
    const store = createLocalStorage(storeDir);
    const counting = { ...store, put: async (key: string, bytes: Uint8Array) => { puts.push(key); return store.put(key, bytes); } };
    const deps = { ...linkDeps(), storage: counting };
    await expect(uploadToLink(deps, "A".repeat(43), ip(), "cert", upload(pdf()))).rejects.toThrow(/isn't available/);
    const c = await w.candidate("a", "UNDER_REVIEW", "Jaya");
    const { link, assignmentId } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: await w.screeningTemplate("a"), days: 7 });
    await cancelScreeningLink(staffDeps(), ctx.ahr, assignmentId);
    await expect(uploadToLink(deps, tokenOf(link), ip(), "cert", upload(pdf()))).rejects.toThrow(/isn't available/);
    expect(puts).toEqual([]);
  });

  it("the link is counted per address: too many opens are refused", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Farah");
    const { link } = await sendScreeningForm(staffDeps(), ctx.ahr, { applicationId: c.app, templateId: await w.screeningTemplate("a"), days: 7 });
    const addr = ip();
    for (let i = 0; i < 30; i++) expect((await openLink(linkDeps(), tokenOf(link), addr)).state).toBe("open");
    expect(await openLink(linkDeps(), tokenOf(link), addr)).toEqual({ state: "rate_limited" });
  });
});
