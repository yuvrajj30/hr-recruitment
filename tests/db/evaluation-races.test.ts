// Form Builder, step 5: feedback and evaluation writes under concurrency (one lock order, plan 2026-12-05 Global
// constraints), against the DISPOSABLE test database only. Two app connections race; the owner connection lines them up.
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enabled, EvalWorld } from "./evaluation-helper";
import { pgSessionToken } from "./session-helper";

const FEEDBACK = JSON.stringify({ overallRating: 4, recommendation: "RECOMMEND" });
const EVAL = JSON.stringify({ skill: 4, hire: true });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DRAFT = `SELECT app_save_feedback_draft($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)`;
const SUBMIT = `SELECT app_submit_feedback($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)::text AS id`;
// The interview cancel as the app does it (cancelInterview): the application FOR UPDATE, then the interview.
const CANCEL = [`SELECT 1 FROM applications WHERE id = $1 FOR UPDATE`, `UPDATE interviews SET status = 'CANCELLED', cancel_reason = 'Clash' WHERE id = $1`];

describe.skipIf(!enabled)("feedback and evaluation races (test database)", { timeout: 120_000 }, () => {
  const w = new EvalWorld();
  beforeAll(() => w.setup("evalrace"), 120_000);
  afterAll(() => w.teardown());

  // An open transaction on `c` as `who` of organisation a; the caller commits.
  async function begin(c: Client, who: "hr" | "sa") {
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [await pgSessionToken(w.raw, w.o.a.user[who], w.o.a.org)]);
  }
  const setup = async () => {
    const c = await w.candidate("a", "UNDER_REVIEW", "Race");
    const t = await w.rawEvalTemplate("a");
    const iv = await w.rawInterview("a", c, { template: t.template });
    return { c, iv };
  };
  const hold = async (app: string) => { await w.raw.query("BEGIN"); await w.raw.query(`SELECT 1 FROM applications WHERE id = $1 FOR UPDATE`, [app]); };
  // One statement as the HR Manager of organisation a, with a session made BEFORE the owner connection opens its hold
  // (a session written inside that open transaction would be invisible to the app connections).
  async function asHr(c: Client, token: string, sql: string, params: unknown[]): Promise<{ error?: string }> {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [token]);
      await c.query(sql, params);
      await c.query("COMMIT");
      return {};
    } catch (e) {
      await c.query("ROLLBACK");
      return { error: (e as Error).message };
    }
  }
  const hrToken = () => pgSessionToken(w.raw, w.o.a.user.hr, w.o.a.org);

  it("two first drafts at once from two windows: both succeed in turn, with no unique-key error (R3)", async () => {
    const { c, iv } = await setup();
    const [t1, t2] = [await hrToken(), await hrToken()];
    await hold(c.app); // both queue behind this lock, then race for the participant row
    const one = asHr(w.rt, t1, DRAFT, [iv.id, FEEDBACK, JSON.stringify({ skill: 1 })]);
    const two = asHr(w.rt2, t2, DRAFT, [iv.id, FEEDBACK, JSON.stringify({ skill: 2 })]);
    await wait(500);
    await w.raw.query("COMMIT");
    const results = await Promise.all([one, two]);
    expect(results.map((r) => r.error)).toEqual([undefined, undefined]);
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM interview_feedback WHERE participant_id = $1`, [iv.seat.hr])).rows[0].n).toBe(1);
  });

  it("two submits at once: one wins, the other is told it is submitted; one evaluation", async () => {
    const { c, iv } = await setup();
    const [t1, t2] = [await hrToken(), await hrToken()];
    await hold(c.app);
    const one = asHr(w.rt, t1, SUBMIT, [iv.id, FEEDBACK, EVAL]);
    const two = asHr(w.rt2, t2, SUBMIT, [iv.id, FEEDBACK, EVAL]);
    await wait(500);
    await w.raw.query("COMMIT");
    const errors = (await Promise.all([one, two])).map((r) => r.error).filter(Boolean);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/feedback_submitted/);
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_submissions WHERE interview_participant_id = $1`, [iv.seat.hr])).rows[0].n).toBe(1);
  });

  it("submit first, then an interview cancel: the submit finishes and the cancel waits for it; no deadlock", async () => {
    const { c, iv } = await setup();
    await begin(w.rt2, "hr");
    await w.rt2.query(SUBMIT, [iv.id, FEEDBACK, EVAL]);
    const cancel = (async () => {
      await begin(w.rt, "sa");
      try {
        await w.rt.query(CANCEL[0]!, [c.app]);
        await w.rt.query(CANCEL[1]!, [iv.id]);
        await w.rt.query("COMMIT");
        return undefined;
      } catch (e) {
        await w.rt.query("ROLLBACK");
        return (e as Error).message;
      }
    })();
    await wait(500);
    await w.rt2.query("COMMIT");
    expect(await cancel).toBeUndefined();
    const r = (await w.raw.query(`SELECT i.status::text AS status, f.submitted_at IS NOT NULL AS submitted FROM interviews i JOIN interview_feedback f ON f.participant_id = $2 WHERE i.id = $1`, [iv.id, iv.seat.hr])).rows[0];
    expect(r).toEqual({ status: "CANCELLED", submitted: true });
  });

  it("an interview cancel first: the submit waits, then is refused as not open; no deadlock", async () => {
    const { c, iv } = await setup();
    await begin(w.rt2, "sa");
    await w.rt2.query(CANCEL[0]!, [c.app]);
    await w.rt2.query(CANCEL[1]!, [iv.id]);
    const submit = w.run(w.rt, { k: "a", who: "hr" }, SUBMIT, [iv.id, FEEDBACK, EVAL]);
    await wait(500);
    await w.rt2.query("COMMIT");
    const r = await submit;
    expect(r.error).toMatch(/feedback_not_open/);
    expect(r.error).not.toMatch(/deadlock/);
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_submissions WHERE interview_participant_id = $1`, [iv.seat.hr])).rows[0].n).toBe(0);
  });
});
