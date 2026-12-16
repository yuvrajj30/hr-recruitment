// Form Builder, step 4: what a candidate's removal and the daily housekeeping do to screening forms (design 5.5, 8),
// against the DISPOSABLE test database only.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@/lib/db";
import { runFormHousekeeping } from "@/lib/forms/housekeeping";
import { createLocalStorage, newStorageKey } from "@/lib/recruitment/storage";
import { type Candidate, enabled, maintenanceUrl, sha, type K, World } from "./screening-helper";

const ANSWERS = { permit: true, city: "Pune", why: "I like coffee.", mail: "asha@example.test", phone: "+91 98000 00000",
  site: "https://asha.example.test", years: 3, start: "2027-01-05", shift: "am", travel: "y", langs: ["en"] };
const skey = () => `screening/2026/${randomUUID()}`;
const BLOCK = /\n[ \t]*-- BEGIN screening block[\s\S]*?-- END screening block[^\n]*/;
// Added after the screening block by Form Builder step 5 (20261205010300_evaluation_removal); checked in evaluation-removal.test.ts.
const EVAL_BLOCK = /\n[ \t]*-- BEGIN evaluation block[\s\S]*?-- END evaluation block[^\n]*/;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

describe.skipIf(!enabled)("screening forms: removal and housekeeping (test database)", { timeout: 120_000 }, () => {
  const w = new World();
  beforeAll(() => w.setup("screenrm"), 120_000);
  afterAll(() => w.teardown());

  // A candidate who filled in a screening form with one answer of each allowed type and a file, then was rejected.
  async function submitted(k: K, name: string): Promise<{ c: Candidate; link: string; doc: string; docKey: string }> {
    const c = await w.candidate(k, "UNDER_REVIEW", name);
    const s = await w.send(k, c.app, await w.screeningTemplate(k));
    const docKey = skey();
    const up = await w.link(s.token, `SELECT app_rform_upload('cert', $1, 'cert.pdf', 'application/pdf', 100, $2)::text AS id`, [docKey, sha(docKey)]);
    expect(up.error).toBeUndefined();
    const r = await w.link(s.token, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify({ ...ANSWERS, cert: [up.rows[0]!.id] })]);
    expect(r.error).toBeUndefined();
    expect((await w.as(k, "hr", `UPDATE applications SET stage = 'REJECTED', stage_changed_at = now() WHERE id = $1`, [c.app])).error).toBeUndefined();
    const doc = (await w.raw.query(`SELECT id FROM candidate_documents WHERE storage_key = $1`, [docKey])).rows[0].id as string;
    return { c, link: s.id, doc, docKey };
  }
  const answers = async (link: string): Promise<Record<string, { value: unknown; document_id: string | null }>> => Object.fromEntries((await w.raw.query(
    `SELECT a.field_key, a.value, a.document_id FROM form_answers a JOIN form_submissions s ON s.id = a.submission_id WHERE s.assignment_id = $1`,
    [link])).rows.map((r) => [r.field_key, { value: r.value, document_id: r.document_id }]));
  async function expectCleared(link: string, doc: string) {
    const a = await answers(link);
    expect(Object.keys(a).sort()).toEqual([...Object.keys(ANSWERS), "cert"].sort());
    for (const [key, v] of Object.entries(a)) {
      expect(v.document_id, key).toBeNull();
      expect(v.value, key).toEqual(key === "permit" ? true : null); // design 5.5: only yes/no (and rating) values stay
    }
    const d = (await w.raw.query(`SELECT deleted_at IS NOT NULL AS gone, original_name FROM candidate_documents WHERE id = $1`, [doc])).rows[0];
    expect(d).toEqual({ gone: true, original_name: "removed" });
  }

  it("removal keeps yes/no answers and clears every other type, and every file link", async () => {
    const x = await submitted("a", "Asha");
    const r = await w.as("a", "sa", `SELECT storage_keys, profile FROM app_remove_candidate($1::uuid, now())`, [x.c.oc]);
    expect(r.error).toBeUndefined();
    expect(r.rows[0]!.storage_keys).toContain(x.docKey);
    expect(r.rows[0]!.profile).toBe("anonymised");
    await expectCleared(x.link, x.doc);
  });

  it("the same for removal by the retention job", async () => {
    const x = await submitted("a", "Bala");
    const r = await w.raw.query(`SELECT storage_keys, profile FROM app_remove_candidate_core($1, NULL, $2, now(), 'retention')`, [w.o.a.org, x.c.oc]);
    expect(r.rows[0].profile).toBe("anonymised");
    await expectCleared(x.link, x.doc);
  });

  it("removal cancels open links and deletes staged uploads", async () => {
    // Written by the owner account, so a link is still open on a closed application (closing would have cancelled it).
    const c = await w.candidate("a", "REJECTED", "Dev");
    const t = await w.rawTemplate("a");
    const open = await w.rawLink("a", c, t);
    const used = await w.rawLink("a", c, t);
    await w.raw.query(`UPDATE form_assignments SET status = 'SUBMITTED', completed_at = now() WHERE id = $1`, [used]); // hash left behind
    const staged = skey();
    await w.raw.query(`INSERT INTO form_upload_stage (organization_id, application_id, template_id, assignment_id, field_key, storage_key, safe_name, mime_type, size_bytes, sha256)
      VALUES ($1, $2, $3, $4, 'cert', $5, 'c.pdf', 'application/pdf', 10, $6)`, [w.o.a.org, c.app, t.template, open, staged, sha(staged)]);
    const r = await w.as("a", "sa", `SELECT storage_keys FROM app_remove_candidate($1::uuid, now())`, [c.oc]);
    expect(r.error).toBeUndefined();
    expect(r.rows[0]!.storage_keys).toContain(staged);
    const links = (await w.raw.query(`SELECT id, status::text, access_token_hash, cancelled_at IS NOT NULL AS c FROM form_assignments WHERE application_id = $1`, [c.app])).rows;
    expect(Object.fromEntries(links.map((l) => [l.id, [l.status, l.access_token_hash, l.c]]))).toEqual({
      [open]: ["CANCELLED", null, true], [used]: ["SUBMITTED", null, false] });
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_upload_stage WHERE application_id = $1`, [c.app])).rows[0].n).toBe(0);
  });

  it("kept values are unreadable through every policy after removal", async () => {
    const x = await submitted("a", "Esha");
    await w.as("a", "sa", `SELECT * FROM app_remove_candidate($1::uuid, now())`, [x.c.oc]);
    for (const who of ["sa", "hr", "emp"] as const) {
      for (const sql of [`SELECT count(*)::int AS n FROM form_assignments WHERE id = $1`,
        `SELECT count(*)::int AS n FROM form_submissions WHERE assignment_id = $1`,
        `SELECT count(*)::int AS n FROM form_answers a WHERE EXISTS (SELECT 1 FROM form_submissions s WHERE s.id = a.submission_id AND s.assignment_id = $1)`]) {
        const r = await w.as("a", who, sql, [x.link]);
        expect(r.error, `${who} ${sql}`).toBeUndefined();
        expect(r.rows[0]!.n, `${who} ${sql}`).toBe(0);
      }
    }
    // The yes/no value is still there for counts made by the owner's reports.
    expect((await answers(x.link)).permit!.value).toBe(true);
  });

  it("the removal core is the live definition plus the new block", async () => {
    const live = (await w.raw.query(`SELECT pg_get_functiondef('app_remove_candidate_core(uuid, uuid, uuid, timestamptz, text)'::regprocedure) AS d`)).rows[0].d as string;
    expect(live).toMatch(BLOCK);
    const fixture = readFileSync(path.join(__dirname, "fixtures", "remove-candidate-core-live.sql"), "utf8").replace(/;\s*$/, "");
    expect(norm(live.replace(EVAL_BLOCK, "").replace(BLOCK, ""))).toBe(norm(fixture));
  });

  it("the housekeeping function is its first definition plus the block for the application form's counters", async () => {
    const live = (await w.raw.query(`SELECT prosrc FROM pg_proc WHERE oid = 'app_rform_housekeeping()'::regprocedure`)).rows[0].prosrc as string;
    const block = /  -- BEGIN apply block[\s\S]*?-- END apply block\n/;
    expect(live).toMatch(block);
    const first = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", "20261204000300_screening_removal", "migration.sql"), "utf8");
    const from = first.indexOf('CREATE FUNCTION "app_rform_housekeeping"()');
    expect(live.replace(block, "")).toBe(first.slice(first.indexOf("$$", from) + 2, first.indexOf("$$ LANGUAGE", from)));
  });

  it("housekeeping expires old links, deletes day-old staged uploads and is refused outside maintenance", async () => {
    const c = await w.candidate("b", "UNDER_REVIEW", "Farah");
    const t = await w.rawTemplate("b");
    const old = await w.rawLink("b", c, t);
    const fresh = await w.rawLink("b", c, t);
    const ended = await w.rawLink("b", c, t);
    await w.raw.query(`UPDATE form_assignments SET token_expires_at = now() - interval '1 minute' WHERE id = $1`, [old]);
    await w.raw.query(`UPDATE form_assignments SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1`, [ended]); // hash left behind
    const stage = async (created: string) => {
      const key = skey();
      await w.raw.query(`INSERT INTO form_upload_stage (organization_id, application_id, template_id, assignment_id, field_key, storage_key, safe_name, mime_type, size_bytes, sha256, created_at)
        VALUES ($1, $2, $3, $4, 'cert', $5, 'c.pdf', 'application/pdf', 10, $6, now() - $7::interval)`, [w.o.b.org, c.app, t.template, fresh, key, sha(key), created]);
      return key;
    };
    const dayOld = await stage("25 hours");
    const recent = await stage("1 hour");
    const rate = async (age: string) => (await w.raw.query(`INSERT INTO form_link_rate_events (bucket, action, key_hash, created_at)
      VALUES ('address', 'open', $1, now() - $2::interval) RETURNING id`, [sha(randomUUID()), age])).rows[0].id as string;
    const oldEvent = await rate("2 hours");
    const newEvent = await rate("5 minutes");
    // The counters of the public application form are cleared by the same daily step.
    const apply = async (age: string) => (await w.raw.query(`INSERT INTO public_apply_rate_events (bucket, key_hash, created_at)
      VALUES ('email', $1, now() - $2::interval) RETURNING id::text`, [sha(randomUUID()), age])).rows[0].id as string;
    const oldApply = await apply("2 hours");
    const newApply = await apply("5 minutes");

    for (const who of ["hr", "sa"] as const) {
      expect((await w.as("b", who, `SELECT * FROM app_rform_housekeeping()`)).error).toMatch(/permission denied|not allowed/);
    }
    const r = await w.run(w.mt, "maintenance", `SELECT * FROM app_rform_housekeeping()`);
    expect(r.error).toBeUndefined();
    const removed = r.rows.map((x) => x.storage_key);
    expect(removed).toContain(dayOld);
    expect(removed).not.toContain(recent);
    const links = Object.fromEntries((await w.raw.query(`SELECT id, status::text, access_token_hash IS NULL AS erased FROM form_assignments WHERE application_id = $1`, [c.app])).rows
      .map((l) => [l.id, [l.status, l.erased]]));
    expect(links).toEqual({ [old]: ["EXPIRED", true], [fresh]: ["PENDING", false], [ended]: ["CANCELLED", true] });
    const events = (await w.raw.query(`SELECT id FROM form_link_rate_events WHERE id = ANY($1)`, [[oldEvent, newEvent]])).rows.map((x) => x.id);
    expect(events).toEqual([newEvent]);
    const applies = (await w.raw.query(`SELECT id::text FROM public_apply_rate_events WHERE id::text = ANY($1)`, [[oldApply, newApply]])).rows.map((x) => x.id);
    expect(applies).toEqual([newApply]);
    await w.raw.query(`DELETE FROM public_apply_rate_events WHERE id::text = $1`, [newApply]);

    // The disk sweep's question: which of these files does a row still refer to?
    const doc = skey();
    await w.raw.query(`INSERT INTO candidate_documents (id, candidate_id, organization_id, application_id, kind, original_name, storage_key, mime_type, size_bytes, sha256)
      VALUES (gen_random_uuid(), $1, $2, $3, 'ADDITIONAL', 'x.pdf', $4, 'application/pdf', 1, 'x')`, [c.profile, w.o.b.org, c.app, doc]);
    const stray = skey();
    const used = await w.run(w.mt, "maintenance", `SELECT app_rform_keys_in_use($1::text[]) AS k`, [[recent, doc, stray]]);
    expect(used.error).toBeUndefined();
    expect((used.rows[0]!.k as string[]).sort()).toEqual([recent, doc].sort());
    expect((await w.as("b", "sa", `SELECT app_rform_keys_in_use($1::text[])`, [[stray]])).error).toMatch(/permission denied|not allowed/);
  });

  it("the daily job removes day-old unsubmitted uploads and stray screening files from disk, and keeps files a row refers to", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hr-screening-sweep-"));
    const mdb = createDb(maintenanceUrl!, { max: 1 });
    try {
      const storage = createLocalStorage(dir);
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const put = async (key: string, old: boolean) => {
        await storage.put(key, new Uint8Array([1]));
        if (old) await utimes(path.join(dir, key), twoDaysAgo, twoDaysAgo);
        return key;
      };
      const c = await w.candidate("a", "UNDER_REVIEW", "Gita");
      const t = await w.rawTemplate("a");
      const link = await w.rawLink("a", c, t);
      // An upload the candidate never submitted, staged 25 hours ago.
      const staged = await put(newStorageKey("screening", new Date()), true);
      await w.raw.query(`INSERT INTO form_upload_stage (organization_id, application_id, template_id, assignment_id, field_key, storage_key, safe_name, mime_type, size_bytes, sha256, created_at)
        VALUES ($1, $2, $3, $4, 'cert', $5, 'c.pdf', 'application/pdf', 1, $6, now() - interval '25 hours')`, [w.o.a.org, c.app, t.template, link, staged, sha(staged)]);
      // A submitted file (a candidate document), a stray file nobody refers to, and a fresh stray file.
      const doc = await put(newStorageKey("screening", new Date()), true);
      await w.raw.query(`INSERT INTO candidate_documents (id, candidate_id, organization_id, application_id, kind, original_name, storage_key, mime_type, size_bytes, sha256)
        VALUES (gen_random_uuid(), $1, $2, $3, 'ADDITIONAL', 'x.pdf', $4, 'application/pdf', 1, 'x')`, [c.profile, w.o.a.org, c.app, doc]);
      const stray = await put(newStorageKey("screening", new Date()), true);
      const fresh = await put(newStorageKey("screening", new Date()), false);
      const r = await runFormHousekeeping(mdb, storage);
      expect(r?.filesRemoved).toBeGreaterThanOrEqual(2);
      expect(await storage.get(staged)).toBeNull();
      expect(await storage.get(stray)).toBeNull();
      expect(await storage.get(doc)).not.toBeNull();
      expect(await storage.get(fresh)).not.toBeNull();
    } finally {
      await mdb.$disconnect();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
