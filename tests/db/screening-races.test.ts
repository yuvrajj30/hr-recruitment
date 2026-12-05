// Form Builder, step 4: screening links under concurrency (design 5.6), against the DISPOSABLE test database only.
// Two app connections race each other; the owner connection holds a lock to line them up where needed.
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgSessionToken } from "./session-helper";
import { enabled, sha, World } from "./screening-helper";

const ANSWERS = { permit: true, city: "Pune" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)("screening link races (test database)", { timeout: 120_000 }, () => {
  const w = new World();
  beforeAll(() => w.setup("screenrace"), 120_000);
  afterAll(() => w.teardown());

  // An open transaction on `c` in the link context or as HR of a; the caller commits.
  async function begin(c: Client, mode: { token: string } | "hr") {
    await c.query("BEGIN");
    if (mode === "hr") {
      await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`,
        [await pgSessionToken(w.raw, w.o.a.user.hr, w.o.a.org)]);
    } else {
      await c.query(`SELECT set_config('app.mode', 'candidate_form', true), set_config('app.form_token', $1, true)`, [mode.token]);
    }
  }
  const upload = (token: string) => w.link(token, `SELECT app_rform_upload('cert', $1, 'c.pdf', 'application/pdf', 100, $2)::text AS id`,
    [`screening/2026/${randomUUID()}`, sha(randomUUID())]);

  it("two submits of one link at once: one wins, the other is told it is used", async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Race");
    const s = await w.send("a", c.app, await w.screeningTemplate("a"));
    const f = (await upload(s.token)).rows[0]!.id as string;
    // Hold the application so both submits find the link, then queue behind this lock.
    await w.raw.query("BEGIN");
    await w.raw.query(`SELECT 1 FROM applications WHERE id = $1 FOR UPDATE`, [c.app]);
    const answers = JSON.stringify({ ...ANSWERS, cert: [f] });
    const one = w.run(w.rt, { token: s.token }, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [answers]);
    const two = w.run(w.rt2, { token: s.token }, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [answers]);
    await wait(500);
    await w.raw.query("COMMIT");
    const results = await Promise.all([one, two]);
    const errors = results.map((r) => r.error).filter(Boolean);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/form_link_used/);
    const n = await w.raw.query(`SELECT (SELECT count(*)::int FROM form_submissions WHERE assignment_id = $1) AS subs,
      (SELECT count(*)::int FROM candidate_documents WHERE application_id = $2) AS docs`, [s.id, c.app]);
    expect(n.rows[0]).toEqual({ subs: 1, docs: 1 });
  });

  it("closing an application against a submit: the submit finishes first or is refused as closed; no deadlock", async () => {
    const tpl = await w.screeningTemplate("a");
    const reject = `UPDATE applications SET stage = 'REJECTED', stage_changed_at = now() WHERE id = $1`;

    // (a) The submit holds its locks first: the close waits, then finds the link already submitted.
    const c1 = await w.candidate("a", "UNDER_REVIEW", "First");
    const s1 = await w.send("a", c1.app, tpl);
    await begin(w.rt2, { token: s1.token });
    await w.rt2.query(`SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify(ANSWERS)]);
    const close1 = w.as("a", "hr", reject, [c1.app]);
    await wait(500);
    await w.rt2.query("COMMIT");
    expect((await close1).error).toBeUndefined();
    const r1 = await w.raw.query(`SELECT a.status::text, p.stage::text FROM form_assignments a JOIN applications p ON p.id = a.application_id WHERE a.id = $1`, [s1.id]);
    expect(r1.rows[0]).toEqual({ status: "SUBMITTED", stage: "REJECTED" });

    // (b) The close holds the application first: the submit waits, then is refused as closed.
    const c2 = await w.candidate("a", "UNDER_REVIEW", "Second");
    const s2 = await w.send("a", c2.app, tpl);
    await begin(w.rt2, "hr");
    await w.rt2.query(reject, [c2.app]);
    const submit2 = w.link(s2.token, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify(ANSWERS)]);
    await wait(500);
    await w.rt2.query("COMMIT");
    const r2 = await submit2;
    expect(r2.error).toMatch(/application_closed/);
    expect(r2.error).not.toMatch(/deadlock/);
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_submissions WHERE assignment_id = $1`, [s2.id])).rows[0].n).toBe(0);
  });

  // Design 5.6: removal locks the candidate FOR UPDATE first; every writer takes it FOR SHARE first.
  describe("removal against an upload and a submit, in both orders", () => {
    // The close and the removal, as HR would do them one after the other, in one transaction on the owner connection.
    const removalSql = (c: { app: string; oc: string }) => `BEGIN;
      UPDATE applications SET stage = 'REJECTED', stage_changed_at = now() WHERE id = '${c.app}';
      SELECT * FROM app_remove_candidate_core('${w.o.a.org}', '${w.o.a.user.hr}', '${c.oc}', now(), 'staff');`;
    const writers = {
      upload: (token: string) => upload(token),
      submit: (token: string) => w.link(token, `SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify(ANSWERS)]),
    };

    for (const kind of ["upload", "submit"] as const) {
      it(`${kind} first: it finishes, and the removal then clears what it wrote`, async () => {
        const c = await w.candidate("a", "UNDER_REVIEW", `W${kind}`);
        const s = await w.send("a", c.app, await w.screeningTemplate("a"));
        await begin(w.rt2, { token: s.token });
        if (kind === "upload") {
          await w.rt2.query(`SELECT app_rform_upload('cert', $1, 'c.pdf', 'application/pdf', 100, $2)`, [`screening/2026/${randomUUID()}`, sha(randomUUID())]);
        } else {
          await w.rt2.query(`SELECT * FROM app_rform_submit($1::jsonb, '2026-12-1')`, [JSON.stringify(ANSWERS)]);
        }
        const removal = w.raw.query(`${removalSql(c)} COMMIT;`).then(() => undefined, (e: Error) => e.message);
        await wait(500);
        await w.rt2.query("COMMIT");
        expect(await removal).toBeUndefined();
        const after = (await w.raw.query(`SELECT a.status::text, a.access_token_hash,
            (SELECT count(*)::int FROM form_upload_stage st WHERE st.assignment_id = a.id) AS staged,
            (SELECT jsonb_object_agg(x.field_key, x.value) FROM form_answers x JOIN form_submissions y ON y.id = x.submission_id WHERE y.assignment_id = a.id) AS answers
          FROM form_assignments a WHERE a.id = $1`, [s.id])).rows[0];
        expect(after.access_token_hash).toBeNull();
        expect(after.staged).toBe(0);
        if (kind === "upload") expect(after.status).toBe("CANCELLED");
        else expect(after).toMatchObject({ status: "SUBMITTED", answers: { permit: true, city: null } });
      });

      it(`removal first: the ${kind} waits, then is refused as removed`, async () => {
        const c = await w.candidate("a", "UNDER_REVIEW", `R${kind}`);
        const s = await w.send("a", c.app, await w.screeningTemplate("a"));
        await w.raw.query(removalSql(c));
        const writer = writers[kind](s.token);
        await wait(500);
        await w.raw.query("COMMIT");
        const r = await writer;
        expect(r.error).toMatch(/candidate_removed/);
        expect(r.error).not.toMatch(/deadlock/);
        expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_upload_stage WHERE assignment_id = $1`, [s.id])).rows[0].n).toBe(0);
        expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_submissions WHERE assignment_id = $1`, [s.id])).rows[0].n).toBe(0);
      });
    }
  });
});
