// Form Builder, step 4: candidate screening forms, against the DISPOSABLE test database only.
// Plan: docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md; design §5, §7-§9, §11.
// As the app's restricted account through real session tokens (row-level security and function rights apply), as the
// candidate's link context, and as the owner account where a test needs to bypass the app.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isSensitiveText, SENSITIVE_SAMPLES } from "@/lib/forms/screening-rules";
import { type Candidate, enabled, newToken, SCREENING_FIELDS, sha, World } from "./screening-helper";

describe.skipIf(!enabled)("screening forms (test database)", { timeout: 120_000 }, () => {
  const w = new World();
  beforeAll(() => w.setup("screening"), 120_000);
  afterAll(() => w.teardown());

  const count = async (k: "a" | "b", who: "sa" | "hr" | "emp", table: string) => {
    const r = await w.as(k, who, `SELECT count(*)::int AS n FROM ${table}`);
    expect(r.error, table).toBeUndefined();
    return Number(r.rows[0]!.n);
  };

  // A submitted form with one text answer and one file answer, written by the owner account.
  async function rawSubmission(c: Candidate, t: { template: string; version: string }, link: string) {
    const { raw, o } = w;
    await raw.query(`UPDATE form_assignments SET status = 'SUBMITTED', completed_at = now(), access_token_hash = NULL WHERE id = $1`, [link]);
    const sub = (await raw.query(`INSERT INTO form_submissions (id, organization_id, application_id, template_id, assignment_id, template_version, version_id, notice_version)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, 1, $5, '2026-12-1') RETURNING id`, [o.a.org, c.app, t.template, link, t.version])).rows[0].id as string;
    const doc = (await raw.query(`INSERT INTO candidate_documents (id, candidate_id, organization_id, application_id, kind, original_name, storage_key, mime_type, size_bytes, sha256)
      VALUES (gen_random_uuid(), $1, $2, $3, 'ADDITIONAL', 'cert.pdf', $4, 'application/pdf', 1, 'x') RETURNING id`, [c.profile, o.a.org, c.app, `screening/t/${newToken().hash}`])).rows[0].id as string;
    const city = (await raw.query(`INSERT INTO form_answers (id, organization_id, submission_id, field_key, field_label, field_type, value, version_id)
      VALUES (gen_random_uuid(), $1, $2, 'city', 'City', 'SHORT_TEXT', '"Pune"', $3) RETURNING id`, [o.a.org, sub, t.version])).rows[0].id as string;
    const file = (await raw.query(`INSERT INTO form_answers (id, organization_id, submission_id, field_key, field_label, field_type, document_id, version_id)
      VALUES (gen_random_uuid(), $1, $2, 'cert', 'Certificates', 'FILE_UPLOAD', $3, $4) RETURNING id`, [o.a.org, sub, doc, t.version])).rows[0].id as string;
    return { sub, city, file, doc };
  }

  describe("tables (migration 20261204000000)", () => {
    it("gives the app account SELECT only on screening tables, and nothing on the stage and rate tables", async () => {
      const r = await w.raw.query(`SELECT t, has_table_privilege('hr_runtime', t, 'SELECT') AS s,
          has_table_privilege('hr_runtime', t, 'INSERT') OR has_table_privilege('hr_runtime', t, 'UPDATE')
          OR has_table_privilege('hr_runtime', t, 'DELETE') OR has_table_privilege('hr_runtime', t, 'TRUNCATE') AS w
        FROM unnest(ARRAY['form_assignments', 'form_submissions', 'form_answers', 'form_upload_stage', 'form_link_rate_events']) t`);
      const by = Object.fromEntries(r.rows.map((x) => [x.t, { s: x.s, w: x.w }]));
      expect(by).toEqual({
        form_assignments: { s: true, w: false }, form_submissions: { s: true, w: false }, form_answers: { s: true, w: false },
        form_upload_stage: { s: false, w: false }, form_link_rate_events: { s: false, w: false },
      });
      const rls = await w.raw.query(`SELECT bool_and(relrowsecurity) AS on FROM pg_class WHERE relname = ANY($1) AND relnamespace = 'public'::regnamespace`,
        [["form_assignments", "form_submissions", "form_answers", "form_upload_stage", "form_link_rate_events"]]);
      expect(rls.rows[0].on).toBe(true);
    });

    it("keeps submitted screening answers unchangeable except clearing values and files, even for the owner", async () => {
      const c = await w.candidate("a");
      const t = await w.rawTemplate("a");
      const s = await rawSubmission(c, t, await w.rawLink("a", c, t));
      expect(await w.rawError(`UPDATE form_answers SET value = '"Mumbai"' WHERE id = $1`, [s.city])).toMatch(/cannot be changed/);
      expect(await w.rawError(`UPDATE form_answers SET field_label = 'x' WHERE id = $1`, [s.city])).toMatch(/cannot be changed/);
      expect(await w.rawError(`UPDATE form_answers SET value = NULL, field_label = 'x' WHERE id = $1`, [s.city])).toMatch(/cannot be changed/);
      expect(await w.rawError(`UPDATE form_submissions SET notice_version = 'x' WHERE id = $1`, [s.sub])).toMatch(/cannot be changed/);
      expect(await w.rawError(`DELETE FROM form_answers WHERE id = $1`, [s.city])).toMatch(/cannot be changed/);
      expect(await w.rawError(`DELETE FROM form_submissions WHERE id = $1`, [s.sub])).toMatch(/cannot be changed/);
      expect(await w.rawError(`TRUNCATE form_answers`)).toBeDefined();
      expect(await w.rawError(`UPDATE form_answers SET value = NULL WHERE id = $1`, [s.city])).toBeUndefined();
      expect(await w.rawError(`UPDATE form_answers SET document_id = NULL WHERE id = $1`, [s.file])).toBeUndefined();
      expect(await w.rawError(`UPDATE form_answers SET document_id = $2 WHERE id = $1`, [s.file, s.doc])).toMatch(/cannot be changed/);
      // An application going away takes everything with it (cascade).
      expect(await w.rawError(`DELETE FROM applications WHERE id = $1`, [c.app])).toBeUndefined();
      expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_answers WHERE submission_id = $1`, [s.sub])).rows[0].n).toBe(0);
    });

    it("shows screening rows to form:read holders of the organisation only, never to employees or another organisation", async () => {
      const c = await w.candidate("a", "UNDER_REVIEW", "Ravi");
      const t = await w.rawTemplate("a");
      await rawSubmission(c, t, await w.rawLink("a", c, t));
      for (const table of ["form_assignments", "form_submissions", "form_answers"]) {
        expect(await count("a", "hr", table), table).toBeGreaterThan(0);
        expect(await count("a", "sa", table), table).toBeGreaterThan(0);
        expect(await count("a", "emp", table), table).toBe(0);
        expect(await count("b", "hr", table), table).toBe(0);
      }
      // Another context sees nothing either.
      const pub = await w.run(w.rt, "none", `SELECT count(*)::int AS n FROM form_assignments`);
      expect(pub.rows[0]?.n ?? 0).toBe(0);
    });

    it("hides every screening row once the candidate is removed", async () => {
      const c = await w.candidate("b", "REJECTED", "Meera");
      const t = await w.rawTemplate("b");
      await w.rawLink("b", c, t);
      expect(await count("b", "hr", "form_assignments")).toBeGreaterThan(0);
      await w.raw.query(`UPDATE organization_candidates SET removed_at = now() WHERE id = $1`, [c.oc]);
      expect(await count("b", "hr", "form_assignments")).toBe(0);
    });

    it("refuses an assignment whose version belongs to another template", async () => {
      const c = await w.candidate("a", "UNDER_REVIEW", "Kiran");
      const t1 = await w.rawTemplate("a");
      const t2 = await w.rawTemplate("a");
      await expect(w.rawLink("a", c, { template: t1.template, version: t2.version })).rejects.toThrow(/foreign key/);
      // A pending link must carry a token hash.
      await expect(w.rawLink("a", c, t1, "not-a-hash")).rejects.toThrow(/check constraint/);
    });
  });
  describe("builder (migration 20261204000100)", () => {
    const create = (k: "a" | "b", purpose: string, title = "HR screening") =>
      w.as(k, "hr", `SELECT app_form_create_template($1, NULL, 'RECRUITMENT', $2::"FormPurpose", NULL, NULL, NULL)::text AS id`, [title, purpose]);
    const save = (id: string, fields: unknown[]) => w.as("a", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [id, JSON.stringify(fields)]);
    const publish = (id: string) => w.as("a", "hr", `SELECT app_form_publish($1::uuid) AS n`, [id]);

    it("HR builds, saves and publishes a screening form", async () => {
      const r = await create("a", "HR_SCREENING");
      expect(r.error).toBeUndefined();
      const id = r.rows[0]!.id as string;
      expect((await save(id, SCREENING_FIELDS)).error).toBeUndefined();
      expect((await publish(id)).rows[0]?.n).toBe(1);
      const t = (await w.raw.query(`SELECT family, purpose::text, status::text, starter, subject, review FROM form_templates WHERE id = $1`, [id])).rows[0];
      expect(t).toEqual({ family: "RECRUITMENT", purpose: "HR_SCREENING", status: "PUBLISHED", starter: null, subject: null, review: null });
      // The title can still be changed; settings stay empty.
      expect((await w.as("a", "hr", `SELECT app_form_update_template($1::uuid, 'Renamed', NULL, NULL, NULL, NULL)::text`, [id])).error).toBeUndefined();
      expect((await w.as("a", "hr", `SELECT app_form_update_template($1::uuid, 'Renamed', NULL, 'HR_ASSIGNS', 'NONE', 'NONE')::text`, [id])).error).toMatch(/form_bad_settings/);
      // An employee and another organisation cannot touch it.
      expect((await w.as("a", "emp", `SELECT app_form_publish($1::uuid)`, [id])).error).toBeDefined();
      expect((await w.as("b", "hr", `SELECT app_form_publish($1::uuid)`, [id])).error).toMatch(/not_found/);
    });

    // Step 5 builds interview evaluation templates too (tests/db/evaluation-forms.test.ts); initial-application ones wait (D15).
    it("refuses initial-application templates for now", async () => {
      for (const p of ["INITIAL_APPLICATION", "OUTLET_AUDIT"]) {
        expect((await create("a", p)).error, p).toMatch(/form_family_not_available|form_bad_settings/);
      }
      for (const p of ["TECHNICAL_SCREENING", "ADDITIONAL_INFORMATION"]) expect((await create("a", p)).error, p).toBeUndefined();
      // An internal template still needs its settings, and cannot take a recruitment purpose.
      expect((await w.as("a", "hr", `SELECT app_form_create_template('x', NULL, 'INTERNAL', 'HR_SCREENING', 'HR_ASSIGNS', 'NONE', 'NONE')`)).error).toMatch(/form_bad_settings/);
    });

    it("refuses rating, résumé, amount and sensitive questions on a screening form, in the database even when the app is bypassed", async () => {
      const id = (await create("a", "TECHNICAL_SCREENING")).rows[0]!.id as string;
      const base = [{ key: "permit", label: "Do you have a work permit?", type: "YES_NO" }];
      for (const extra of [{ key: "r", label: "Rate yourself", type: "RATING" }, { key: "cv", label: "CV", type: "RESUME_UPLOAD" },
        { key: "a", label: "Expected pay", type: "AMOUNT" }]) {
        expect((await save(id, [...base, extra])).error).toBeUndefined(); // saved as a draft...
        expect((await publish(id)).error, extra.type).toMatch(/form_field_not_allowed/); // ...but never published
      }
      for (const bad of [{ key: "dob", label: "Date of birth", type: "DATE" },
        { key: "q", label: "Anything else?", description: "Any medical conditions", type: "LONG_TEXT" },
        { key: "idt", label: "ID you hold", type: "RADIO", options: [{ key: "v", label: "Voter ID" }, { key: "o", label: "Other" }] }]) {
        expect((await save(id, [...base, bad])).error, bad.key).toMatch(/form_sensitive_question/);
      }
      expect((await save(id, base)).error).toBeUndefined();
      expect((await publish(id)).error).toBeUndefined();
      // Internal forms may still mention health (an outlet audit's "health and safety poster").
      const audit = (await w.as("a", "hr", `SELECT app_form_create_template('Audit', NULL, 'INTERNAL', 'OUTLET_AUDIT', 'HR_ASSIGNS', 'OUTLET', 'HR_REVIEW')::text AS id`)).rows[0]!.id as string;
      expect((await save(audit, [{ key: "poster", label: "Health and safety poster displayed?", type: "YES_NO" }])).error).toBeUndefined();
    });

    it("the database and SENSITIVE_TERMS agree", async () => {
      for (const [label, expected] of SENSITIVE_SAMPLES) {
        const db = (await w.raw.query(`SELECT form_is_sensitive($1) AS s`, [label])).rows[0].s;
        expect(db, label).toBe(expected);
        expect(isSensitiveText(label), label).toBe(expected);
      }
    });
  });

  describe("links (migration 20261204000200)", () => {
    const MB = 1024 * 1024;
    const skey = () => `screening/2026/${randomUUID()}`;
    const open = (token: string) => w.link(token, `SELECT * FROM app_rform_open()`);
    const upload = (token: string, field = "cert", o: { mime?: string; size?: number; key?: string } = {}) =>
      w.link(token, `SELECT app_rform_upload($1, $2, 'cert.pdf', $3, $4, $5)::text AS id`,
        [field, o.key ?? skey(), o.mime ?? "application/pdf", o.size ?? 1000, sha(randomUUID())]);
    const unstage = (token: string, id: string) => w.link(token, `SELECT app_rform_unstage($1::uuid) AS key`, [id]);
    const submit = (token: string, answers: Record<string, unknown>) => w.link(token, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify(answers)]);
    const allowed = (token: string, action: string, address: string | null) =>
      w.link(token, `SELECT app_rform_allowed($1, $2) AS ok`, [action, address]).then((r) => { expect(r.error).toBeUndefined(); return r.rows[0]!.ok as boolean; });
    const ANSWERS = { permit: true, city: "Pune", why: "I like coffee.", mail: "asha@example.test", phone: "+91 98000 00000",
      site: "https://asha.example.test", years: 3, start: "2027-01-05", shift: "am", travel: "y", langs: ["en"] };
    const linkRow = async (id: string) => (await w.raw.query(`SELECT status::text, access_token_hash, cancelled_at FROM form_assignments WHERE id = $1`, [id])).rows[0];

    it("HR sends a link; the candidate opens, uploads and submits; HR reads the answers and the file is a candidate document of the application", async () => {
      const c = await w.candidate("a", "UNDER_REVIEW", "Asha");
      const tpl = await w.screeningTemplate("a");
      const s = await w.send("a", c.app, tpl);
      const o = await open(s.token);
      expect(o.error).toBeUndefined();
      expect(o.rows[0]).toMatchObject({ state: "open", organization_name: "Screening a", job_title: "Barista a", form_title: "Screening", staged: [] });
      expect((o.rows[0]!.fields as unknown[]).length).toBe(SCREENING_FIELDS.length);
      expect(o.rows[0]!.privacy_path).toMatch(/^\/careers\/[a-z0-9-]+\/privacy$/);
      const f1 = await upload(s.token);
      expect(f1.error).toBeUndefined();
      const f2 = await upload(s.token);
      const staged = (await open(s.token)).rows[0]!.staged as { id: string; fieldKey: string; name: string; size: number }[];
      expect(staged.map((x) => x.fieldKey)).toEqual(["cert", "cert"]);
      expect(staged[0]).toMatchObject({ name: "cert.pdf", size: 1000 });
      // The candidate takes one back; a third is left staged and unused.
      expect((await unstage(s.token, f2.rows[0]!.id as string)).rows[0]!.key).toMatch(/^screening\//);
      const f3 = await upload(s.token);
      // The notice version the candidate saw is required and checked like the one given at send.
      for (const bad of [null, "", "x".repeat(41)]) {
        const r = await w.link(s.token, `SELECT * FROM app_rform_submit($1::jsonb, $2)`, [JSON.stringify({ ...ANSWERS, cert: [f1.rows[0]!.id] }), bad]);
        expect(r.error, String(bad)).toMatch(/form_bad_link/);
      }
      const sub = await submit(s.token, { ...ANSWERS, cert: [f1.rows[0]!.id] });
      expect(sub.error).toBeUndefined();
      const leftover = sub.rows[0]!.leftover_keys as string[];
      expect(leftover).toHaveLength(1);
      expect(leftover[0]).toMatch(/^screening\//);
      expect(f3.error).toBeUndefined();
      // The link is used up.
      expect(await linkRow(s.id)).toMatchObject({ status: "SUBMITTED", access_token_hash: null });
      // HR reads everything.
      const ans = await w.as("a", "hr", `SELECT a.field_key, a.value, a.document_id, a.file_index, s.notice_version, s.template_version
        FROM form_answers a JOIN form_submissions s ON s.id = a.submission_id WHERE s.assignment_id = $1 ORDER BY a.field_key`, [s.id]);
      expect(ans.error).toBeUndefined();
      const by = Object.fromEntries(ans.rows.map((r) => [r.field_key, r]));
      expect(Object.keys(by).sort()).toEqual([...Object.keys(ANSWERS), "cert"].sort());
      expect(by.permit).toMatchObject({ value: true, notice_version: "2026-12-1", template_version: 1 });
      expect(by.langs!.value).toEqual(["en"]);
      expect(by.cert).toMatchObject({ value: null, file_index: 0 });
      const doc = await w.as("a", "hr", `SELECT kind::text, application_id, original_name, mime_type FROM candidate_documents WHERE id = $1`, [by.cert!.document_id]);
      expect(doc.rows[0]).toEqual({ kind: "ADDITIONAL", application_id: c.app, original_name: "cert.pdf", mime_type: "application/pdf" });
      // Nothing staged is left, and the audit lines carry no answer text.
      expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_upload_stage WHERE assignment_id = $1`, [s.id])).rows[0].n).toBe(0);
      const audit = await w.raw.query(`SELECT action, actor_user_id, metadata FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`, [s.id]);
      expect(audit.rows.map((r) => r.action)).toEqual(["screening.link_sent", "screening.submitted"]);
      expect(audit.rows[0].actor_user_id).toBe(w.o.a.user.hr);
      expect(audit.rows[1].actor_user_id).toBeNull();
      expect(JSON.stringify(audit.rows)).not.toMatch(/Pune|coffee|asha/i);
    });

    it("the candidate_form mode reads no table at all", async () => {
      const c = await w.candidate("a", "UNDER_REVIEW", "Tara");
      const s = await w.send("a", c.app, await w.screeningTemplate("a"));
      // Tables outside row-level security on purpose (20261115140000_row_level_security): the sign-in code reads them in
      // every mode. Any other table the app account can read must hide every row from the link context.
      const unprotected = await w.raw.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
        AND NOT relrowsecurity AND has_table_privilege('hr_runtime', oid, 'SELECT') ORDER BY 1`);
      expect(unprotected.rows.map((r) => r.relname)).toEqual(["auth_login_attempts", "permissions", "role_permissions", "roles", "sessions"]);
      const tables = (await w.raw.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
        AND relrowsecurity ORDER BY 1`)).rows.map((r) => r.relname as string);
      expect(tables.length).toBeGreaterThan(30);
      for (const t of tables) {
        const r = await w.link(s.token, `SELECT count(*)::int AS n FROM "${t}"`);
        if (!r.error) expect(r.rows[0]!.n, t).toBe(0);
      }
      // Staff functions refuse the link context, and link functions refuse staff.
      expect((await w.link(s.token, `SELECT app_rform_send($1::uuid, $1::uuid, $2, 7, 'x')`, [c.app, newToken().hash])).error).toBeDefined();
      expect((await w.as("a", "hr", `SELECT * FROM app_rform_open()`)).error).toMatch(/not allowed/);
      expect((await w.as("a", "hr", `SELECT * FROM app_rform_submit('{}', '2026-12-1')`)).error).toMatch(/not allowed/);
    });

    it("a link works for its own assignment only, and returns nothing about another", async () => {
      const ca = await w.candidate("a", "UNDER_REVIEW", "Neha");
      const cb = await w.candidate("b", "UNDER_REVIEW", "Omar");
      const sa = await w.send("a", ca.app, await w.screeningTemplate("a"));
      const sb = await w.send("b", cb.app, await w.screeningTemplate("b"));
      expect((await open(sb.token)).rows[0]!.organization_name).toBe("Screening b");
      const fa = (await upload(sa.token)).rows[0]!.id as string;
      // b's link cannot take back or submit a's file.
      expect((await unstage(sb.token, fa)).error).toMatch(/not_found/);
      expect((await submit(sb.token, { ...ANSWERS, cert: [fa] })).error).toMatch(/form_answer_invalid/);
      expect((await open(sa.token)).rows[0]!.staged).toHaveLength(1);
    });

    it("expired, used, cancelled and malformed tokens", async () => {
      const NOTHING = { organization_name: null, job_title: null, form_title: null, fields: null, privacy_path: null, staged: null };
      for (const bad of ["", "abc", "!".repeat(43), newToken().token, `${newToken().token}x`]) {
        const r = await open(bad);
        expect(r.error, bad).toBeUndefined();
        expect(r.rows[0], bad).toEqual({ state: "unavailable", ...NOTHING });
        expect((await submit(bad, ANSWERS)).error, bad).toMatch(/form_link_unavailable/);
        expect((await upload(bad)).error, bad).toMatch(/form_link_unavailable/);
      }
      const tpl = await w.screeningTemplate("a");
      // Expired.
      const c1 = await w.candidate("a", "UNDER_REVIEW", "Uma");
      const s1 = await w.send("a", c1.app, tpl, 1);
      await w.raw.query(`UPDATE form_assignments SET token_expires_at = now() - interval '1 minute' WHERE id = $1`, [s1.id]);
      expect((await open(s1.token)).rows[0]).toEqual({ state: "expired", ...NOTHING });
      expect((await upload(s1.token)).error).toMatch(/form_link_expired/);
      expect((await submit(s1.token, ANSWERS)).error).toMatch(/form_link_expired/);
      // Cancelled by HR.
      const c2 = await w.candidate("a", "UNDER_REVIEW", "Vik");
      const s2 = await w.send("a", c2.app, tpl);
      expect((await w.as("a", "hr", `SELECT app_rform_cancel($1::uuid)`, [s2.id])).error).toBeUndefined();
      expect((await open(s2.token)).rows[0]).toEqual({ state: "unavailable", ...NOTHING });
      expect((await submit(s2.token, ANSWERS)).error).toMatch(/form_link_unavailable/);
      expect(await linkRow(s2.id)).toMatchObject({ status: "CANCELLED", access_token_hash: null });
      // Used.
      const c3 = await w.candidate("a", "UNDER_REVIEW", "Zoya");
      const s3 = await w.send("a", c3.app, tpl);
      expect((await submit(s3.token, ANSWERS)).error).toBeUndefined();
      expect((await open(s3.token)).rows[0]).toEqual({ state: "unavailable", ...NOTHING });
      expect((await submit(s3.token, ANSWERS)).error).toMatch(/form_link_unavailable/);
      // Wrong answers are refused and leave the link open.
      const c4 = await w.candidate("a", "UNDER_REVIEW", "Anil");
      const s4 = await w.send("a", c4.app, tpl);
      for (const bad of [{}, { ...ANSWERS, permit: "yes" }, { ...ANSWERS, nope: 1 }, { ...ANSWERS, years: 51 }, { ...ANSWERS, cert: [randomUUID()] }]) {
        expect((await submit(s4.token, bad)).error, JSON.stringify(bad)).toMatch(/form_answer_invalid/);
      }
      expect((await open(s4.token)).rows[0]!.state).toBe("open");
    });

    it("rate limits per address and per link; an unknown address shares a bucket", async () => {
      await w.raw.query(`DELETE FROM form_link_rate_events WHERE bucket = 'unknown_address'`);
      const t = newToken().token;
      const addr = sha(`addr-${randomUUID()}`);
      for (let i = 0; i < 5; i++) expect(await allowed(t, "submit", addr), `submit ${i}`).toBe(true);
      expect(await allowed(t, "submit", addr)).toBe(false); // address and link both at 5
      // Another address on the same link: the link is at its limit.
      expect(await allowed(t, "submit", sha(`addr-${randomUUID()}`))).toBe(false);
      // The same address on another link: the address is at its limit.
      expect(await allowed(newToken().token, "submit", addr)).toBe(false);
      // Other actions have their own counts.
      expect(await allowed(t, "open", addr)).toBe(true);
      // Visitors without a known address share one bucket, five times as large.
      for (let i = 0; i < 25; i++) expect(await allowed(newToken().token, "submit", null), `unknown ${i}`).toBe(true);
      expect(await allowed(newToken().token, "submit", null)).toBe(false);
      // A malformed token or address is still counted by address, never refused as an error.
      expect(await allowed("junk", "open", sha(`addr-${randomUUID()}`))).toBe(true);
      expect((await w.link(t, `SELECT app_rform_allowed('delete', NULL)`)).error).toMatch(/form_bad_link/);
      expect((await w.as("a", "hr", `SELECT app_rform_allowed('open', NULL)`)).error).toMatch(/not allowed/);
    });

    it("upload limits: kinds, 3 per field, 15 MB per link", async () => {
      const fields = [{ key: "permit", label: "Do you have a work permit?", type: "YES_NO" },
        { key: "cert", label: "Certificates", type: "FILE_UPLOAD", config: { maxFiles: 3, kinds: ["pdf"] } },
        { key: "photos", label: "Photos of your work", type: "FILE_UPLOAD", config: { maxFiles: 3 } },
        { key: "one", label: "One file", type: "FILE_UPLOAD" }];
      const c = await w.candidate("a", "UNDER_REVIEW", "Kabir");
      const s = await w.send("a", c.app, await w.screeningTemplate("a", fields));
      expect((await upload(s.token, "cert", { mime: "image/png" })).error).toMatch(/form_file_kind/);
      expect((await upload(s.token, "cert", { mime: "application/x-msdownload" })).error).toMatch(/form_file_kind/);
      expect((await upload(s.token, "permit")).error).toMatch(/form_file_kind/);
      expect((await upload(s.token, "nope")).error).toMatch(/form_file_kind/);
      expect((await upload(s.token, "cert", { size: 5 * MB + 1 })).error).toMatch(/form_file_limit/);
      expect((await upload(s.token, "cert", { key: "forms/2026/x" })).error).toMatch(/form_bad_file/);
      expect((await upload(s.token, "one")).error).toBeUndefined();
      expect((await upload(s.token, "one")).error).toMatch(/form_file_limit/); // maxFiles defaults to 1
      for (let i = 0; i < 3; i++) expect((await upload(s.token, "cert", { size: 5 * MB - 1000 })).error).toBeUndefined();
      expect((await upload(s.token, "cert")).error).toMatch(/form_file_limit/); // a 4th file for the field
      expect((await upload(s.token, "photos", { mime: "image/jpeg", size: 1000 })).error).toBeUndefined(); // 1000 + 3 x (5 MB - 1000) + 1000 = 15 MB - 1000
      expect((await upload(s.token, "photos", { mime: "image/jpeg", size: 1001 })).error).toMatch(/form_file_limit/); // over 15 MB
      expect((await upload(s.token, "photos", { mime: "image/jpeg", size: 1000 })).error).toBeUndefined(); // exactly 15 MB
    });

    it("a republished or archived template: the link keeps its version", async () => {
      const tpl = await w.screeningTemplate("a");
      const c = await w.candidate("a", "UNDER_REVIEW", "Isha");
      const s = await w.send("a", c.app, tpl);
      const v1 = (await w.raw.query(`SELECT version_id FROM form_assignments WHERE id = $1`, [s.id])).rows[0].version_id as string;
      const extra = { key: "extra", label: "A new required question", type: "SHORT_TEXT", required: true };
      expect((await w.as("a", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [tpl, JSON.stringify([...SCREENING_FIELDS, extra])])).error).toBeUndefined();
      expect((await w.as("a", "hr", `SELECT app_form_publish($1::uuid)`, [tpl])).error).toBeUndefined();
      expect((await w.as("a", "hr", `SELECT app_form_archive($1::uuid)`, [tpl])).error).toBeUndefined();
      const fields = (await open(s.token)).rows[0]!.fields as { key: string }[];
      expect(fields.map((f) => f.key)).not.toContain("extra");
      expect((await submit(s.token, ANSWERS)).error).toBeUndefined();
      const sub = (await w.raw.query(`SELECT version_id, template_version FROM form_submissions WHERE assignment_id = $1`, [s.id])).rows[0];
      expect(sub).toEqual({ version_id: v1, template_version: 1 });
      // An archived template cannot be sent again.
      const c2 = await w.candidate("a", "UNDER_REVIEW", "Jai");
      await expect(w.send("a", c2.app, tpl)).rejects.toThrow(/form_not_published/);
    });

    it("rejecting the application cancels its links; a submit after that is refused as closed", async () => {
      const tpl = await w.screeningTemplate("a");
      for (const stage of ["REJECTED", "WITHDRAWN", "OFFER_DECLINED", "JOINED"]) {
        const c = await w.candidate("a", "UNDER_REVIEW", "Leela");
        const s = await w.send("a", c.app, tpl);
        const f = (await upload(s.token)).rows[0]!.id as string;
        expect((await w.as("a", "hr", `UPDATE applications SET stage = $2::"ApplicationStage", stage_changed_at = now() WHERE id = $1`, [c.app, stage])).error).toBeUndefined();
        expect(await linkRow(s.id), stage).toMatchObject({ status: "CANCELLED", access_token_hash: null });
        expect((await submit(s.token, { ...ANSWERS, cert: [f] })).error, stage).toMatch(/form_link_unavailable|application_closed/);
        // HR never sees the staged file.
        expect((await w.as("a", "hr", `SELECT count(*)::int AS n FROM candidate_documents WHERE application_id = $1`, [c.app])).rows[0]!.n).toBe(0);
        // No new link for a closed application.
        await expect(w.send("a", c.app, tpl), stage).rejects.toThrow(/application_closed/);
      }
      // Moving to another open stage leaves the link alone.
      const c = await w.candidate("a", "UNDER_REVIEW", "Mira");
      const s = await w.send("a", c.app, tpl);
      await w.as("a", "hr", `UPDATE applications SET stage = 'SHORTLISTED', stage_changed_at = now() WHERE id = $1`, [c.app]);
      expect((await linkRow(s.id)).status).toBe("PENDING");
    });

    it("HR cancels a link; send needs form:assign and an open application; employees can do neither", async () => {
      const tpl = await w.screeningTemplate("a");
      const c = await w.candidate("a", "UNDER_REVIEW", "Nina");
      await expect(w.send("a", c.app, tpl, 7, "emp")).rejects.toThrow(/not allowed/);
      await expect(w.send("b", c.app, tpl)).rejects.toThrow(/not_found/);
      for (const days of [0, 31]) await expect(w.send("a", c.app, tpl, days)).rejects.toThrow(/form_bad_link/);
      expect((await w.as("a", "hr", `SELECT app_rform_send($1::uuid, $2::uuid, 'nothex', 7, '2026-12-1')`, [c.app, tpl])).error).toMatch(/form_bad_link/);
      // A draft template and an internal template cannot be sent.
      const draft = (await w.as("a", "hr", `SELECT app_form_create_template('Draft', NULL, 'RECRUITMENT', 'HR_SCREENING', NULL, NULL, NULL)::text AS id`)).rows[0]!.id as string;
      await expect(w.send("a", c.app, draft)).rejects.toThrow(/form_not_published/);
      const internal = (await w.as("a", "hr", `SELECT app_form_create_template('Audit', NULL, 'INTERNAL', 'OUTLET_AUDIT', 'HR_ASSIGNS', 'OUTLET', 'HR_REVIEW')::text AS id`)).rows[0]!.id as string;
      await expect(w.send("a", c.app, internal)).rejects.toThrow(/not_found/);
      // A Super Admin may send; the link is pinned and pending.
      const s = await w.send("a", c.app, tpl, 30, "sa");
      const row = (await w.raw.query(`SELECT status::text, stage_at_assignment::text, assigned_by_id, token_expires_at > now() + interval '29 days' AS long FROM form_assignments WHERE id = $1`, [s.id])).rows[0];
      expect(row).toEqual({ status: "PENDING", stage_at_assignment: "UNDER_REVIEW", assigned_by_id: w.o.a.user.sa, long: true });
      // Cancel: not an employee, not another organisation; only once.
      expect((await w.as("a", "emp", `SELECT app_rform_cancel($1::uuid)`, [s.id])).error).toMatch(/not allowed/);
      expect((await w.as("b", "hr", `SELECT app_rform_cancel($1::uuid)`, [s.id])).error).toMatch(/not_found/);
      expect((await w.as("a", "hr", `SELECT app_rform_cancel($1::uuid)`, [s.id])).error).toBeUndefined();
      expect((await w.as("a", "hr", `SELECT app_rform_cancel($1::uuid)`, [s.id])).error).toMatch(/form_bad_transition/);
      const audit = await w.raw.query(`SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at`, [s.id]);
      expect(audit.rows.map((r) => r.action)).toEqual(["screening.link_sent", "screening.link_cancelled"]);
      // A removed candidate gets no link.
      const gone = await w.candidate("a", "UNDER_REVIEW", "Gone");
      await w.raw.query(`UPDATE organization_candidates SET removed_at = now() WHERE id = $1`, [gone.oc]);
      await expect(w.send("a", gone.app, tpl)).rejects.toThrow(/candidate_removed|not_found/);
    });

    it("rform_check_answers and iform_check_answers agree on a shared answer table", async () => {
      const fields = SCREENING_FIELDS.filter((f) => f.type !== "FILE_UPLOAD");
      const cases: [Record<string, unknown>, boolean][] = [
        [ANSWERS, true], [{ permit: false }, true], [{}, false], [{ permit: null }, false], [{ permit: "true" }, false],
        [{ ...ANSWERS, city: "x".repeat(201) }, false], [{ ...ANSWERS, city: "   " }, true], [{ ...ANSWERS, mail: "nope" }, false],
        [{ ...ANSWERS, phone: "12" }, false], [{ ...ANSWERS, site: "http://x.example" }, false], [{ ...ANSWERS, years: 2.5 }, false],
        [{ ...ANSWERS, years: -1 }, false], [{ ...ANSWERS, start: "2027-02-30" }, false], [{ ...ANSWERS, shift: "night" }, false],
        [{ ...ANSWERS, travel: ["y"] }, false], [{ ...ANSWERS, langs: ["en", "en"] }, false], [{ ...ANSWERS, langs: ["fr"] }, false],
        [{ ...ANSWERS, langs: [] }, true], [{ ...ANSWERS, intro: "x" }, false], [{ ...ANSWERS, extra: 1 }, false],
      ];
      for (const [answers, ok] of cases) {
        const r = await w.rawError(`SELECT rform_check_answers($1::jsonb, $2::jsonb, gen_random_uuid())`, [JSON.stringify(fields), JSON.stringify(answers)]);
        const i = await w.rawError(`SELECT iform_check_answers($1::jsonb, $2::jsonb, gen_random_uuid())`, [JSON.stringify(fields), JSON.stringify(answers)]);
        expect(r === undefined, `rform ${JSON.stringify(answers)}`).toBe(ok);
        expect(i === undefined, `iform ${JSON.stringify(answers)}`).toBe(ok);
      }
      // Neither helper is the app's to call.
      const g = await w.raw.query(`SELECT has_function_privilege('hr_runtime', 'rform_check_answers(jsonb, jsonb, uuid)', 'EXECUTE') AS x`);
      expect(g.rows[0].x).toBe(false);
    });
  });
});
