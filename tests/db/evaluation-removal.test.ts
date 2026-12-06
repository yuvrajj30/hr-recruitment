// Form Builder, step 5: what a candidate's removal does to interview evaluations (design 5.5; plan 2026-12-05 Task 4),
// and removal racing an evaluation draft save or submit, against the DISPOSABLE test database only.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enabled, EvalWorld } from "./evaluation-helper";
import type { Candidate } from "./screening-helper";
import { pgSessionToken } from "./session-helper";

const FEEDBACK = JSON.stringify({ overallRating: 4, recommendation: "RECOMMEND", strengths: "Calm with customers" });
const ANSWERS = { skill: 4, hire: true, summary: "Steady hands", detail: "Made six flat whites in four minutes.", years: 3, shift: "pm" };
const DRAFT = `SELECT 1 AS ok FROM app_save_feedback_draft($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)`;
const SUBMIT = `SELECT app_submit_feedback($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)::text AS id`;
const REMOVE = `SELECT profile FROM app_remove_candidate($1::uuid, now())`;
const EVAL_BLOCK = /\n[ \t]*-- BEGIN evaluation block[\s\S]*?-- END evaluation block[^\n]*/;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)("interview evaluations: removal (test database)", { timeout: 120_000 }, () => {
  const w = new EvalWorld();
  beforeAll(() => w.setup("evalrm"), 120_000);
  afterAll(() => w.teardown());

  // A rejected candidate whose completed interview has an evaluation form: the HR Manager has submitted feedback and an
  // evaluation with one answer of each type; the Super Admin has a draft with draft answers.
  async function evaluated(name: string): Promise<{ c: Candidate; iv: { id: string; seat: Record<string, string> } }> {
    const c = await w.candidate("a", "REJECTED", name);
    const t = await w.rawEvalTemplate("a");
    const iv = await w.rawInterview("a", c, { template: t.template, status: "COMPLETED" });
    for (const [who, sql, answers] of [["hr", SUBMIT, ANSWERS], ["sa", DRAFT, { skill: 2, summary: "Not sure yet" }]] as const) {
      const r = await w.as("a", who, sql, [iv.id, FEEDBACK, JSON.stringify(answers)]);
      if (r.error) throw new Error(r.error);
    }
    return { c, iv };
  }
  const answers = async (seat: string) => Object.fromEntries((await w.raw.query(`SELECT fa.field_key AS k, fa.value AS v FROM form_answers fa
      JOIN form_submissions fs ON fs.id = fa.submission_id WHERE fs.interview_participant_id = $1`, [seat])).rows.map((r) => [r.k, r.v]));
  const draftOf = async (seat: string) => (await w.raw.query(`SELECT evaluation_draft AS d FROM interview_feedback WHERE participant_id = $1`, [seat])).rows[0]?.d ?? null;

  it("removal keeps RATING and YES_NO evaluation values, clears every other answer, and clears evaluation drafts", async () => {
    const { c, iv } = await evaluated("Riya");
    expect(await draftOf(iv.seat.sa!)).toEqual({ skill: 2, summary: "Not sure yet" });
    const r = await w.as("a", "sa", REMOVE, [c.oc]);
    expect(r.error).toBeUndefined();
    expect(await answers(iv.seat.hr!)).toEqual({ skill: 4, hire: true, summary: null, detail: null, years: null, shift: null });
    expect(await draftOf(iv.seat.sa!)).toBeNull();
    // And the kept values are unreadable to everyone through the app's account (Review Focus 4).
    for (const who of ["hr", "sa"] as const) {
      expect((await w.as("a", who, `SELECT count(*)::int AS n FROM form_answers fa JOIN form_submissions fs ON fs.id = fa.submission_id
        WHERE fs.interview_participant_id = $1`, [iv.seat.hr])).rows[0]!.n).toBe(0);
    }
  });

  it("the same for removal by the retention job", async () => {
    const { c, iv } = await evaluated("Tara");
    await w.raw.query(`SELECT * FROM app_remove_candidate_core($1, NULL, $2, now(), 'retention')`, [w.o.a.org, c.oc]);
    expect(await answers(iv.seat.hr!)).toEqual({ skill: 4, hire: true, summary: null, detail: null, years: null, shift: null });
    expect(await draftOf(iv.seat.sa!)).toBeNull();
  });

  it("the removal core is the step 4 live definition plus the evaluation block", async () => {
    const live = (await w.raw.query(`SELECT pg_get_functiondef('app_remove_candidate_core(uuid, uuid, uuid, timestamptz, text)'::regprocedure) AS d`)).rows[0].d as string;
    expect(live).toMatch(EVAL_BLOCK);
    const fixture = readFileSync(path.join(__dirname, "fixtures", "remove-candidate-core-live-step5.sql"), "utf8").replace(/;\s*$/, "");
    expect(norm(live.replace(EVAL_BLOCK, ""))).toBe(norm(fixture));
  });

  // ---- Races (Review Focus 3): a removal and an evaluation writer, each started first; never 40P01.

  // `sql` in an open transaction on `c` as `who`; the caller commits or rolls back.
  async function open(c: Client, who: "hr" | "sa", sql: string, params: unknown[]): Promise<void> {
    const token = await pgSessionToken(w.raw, w.o.a.user[who], w.o.a.org);
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [token]);
    await c.query(sql, params);
  }
  // `sql` in its own transaction on `c` as `who`, with the session made before anything waits; the error text or undefined.
  async function later(c: Client, who: "hr" | "sa", sql: string, params: unknown[]): Promise<() => Promise<string | undefined>> {
    const token = await pgSessionToken(w.raw, w.o.a.user[who], w.o.a.org);
    return async () => {
      await c.query("BEGIN");
      try {
        await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [token]);
        await c.query(sql, params);
        await c.query("COMMIT");
        return undefined;
      } catch (e) {
        await c.query("ROLLBACK");
        return (e as Error).message;
      }
    };
  }
  // A candidate like evaluated() but with the Super Admin's feedback not started, so the race writes it.
  async function pending(name: string) {
    const c = await w.candidate("a", "REJECTED", name);
    const t = await w.rawEvalTemplate("a");
    const iv = await w.rawInterview("a", c, { template: t.template, status: "COMPLETED" });
    return { c, iv };
  }

  for (const kind of ["draft", "submit"] as const) {
    const sql = kind === "draft" ? DRAFT : SUBMIT;

    it(`a ${kind} first, then removal: the ${kind} finishes, removal waits and then clears it; no deadlock`, async () => {
      const { c, iv } = await pending(`First${kind}`);
      await open(w.rt2, "sa", sql, [iv.id, FEEDBACK, JSON.stringify(ANSWERS)]);
      const removal = (await later(w.rt, "sa", REMOVE, [c.oc]))();
      await wait(500);
      await w.rt2.query("COMMIT");
      expect(await removal).toBeUndefined();
      expect(await draftOf(iv.seat.sa!)).toBeNull();
      expect((await w.raw.query(`SELECT strengths FROM interview_feedback WHERE participant_id = $1`, [iv.seat.sa])).rows[0].strengths).toBeNull();
      if (kind === "submit") expect(await answers(iv.seat.sa!)).toEqual({ skill: 4, hire: true, summary: null, detail: null, years: null, shift: null });
    });

    it(`removal first, then a ${kind}: the ${kind} waits and is refused as removed; no deadlock`, async () => {
      const { c, iv } = await pending(`Gone${kind}`);
      await open(w.rt2, "sa", REMOVE, [c.oc]);
      const writer = (await later(w.rt, "sa", sql, [iv.id, FEEDBACK, JSON.stringify(ANSWERS)]))();
      await wait(500);
      await w.rt2.query("COMMIT");
      const error = await writer;
      expect(error).toMatch(/candidate_removed/);
      expect(error).not.toMatch(/deadlock/);
      expect((await w.raw.query(`SELECT count(*)::int AS n FROM interview_feedback WHERE participant_id = $1`, [iv.seat.sa])).rows[0].n).toBe(0);
    });
  }
});
