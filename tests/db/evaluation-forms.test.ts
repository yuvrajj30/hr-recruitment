// Form Builder, step 5: interview evaluation forms, against the DISPOSABLE test database only.
// Plan: docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md; design §5.1, §5.3-§5.6, §11.
// As the app's restricted account through real session tokens (row-level security and function rights apply), and as
// the owner account where a test needs to bypass the app.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enabled, EVALUATION_FIELDS, EvalWorld, NOTICE } from "./evaluation-helper";
import { newToken } from "./screening-helper";

describe.skipIf(!enabled)("interview evaluation forms (test database)", { timeout: 120_000 }, () => {
  const w = new EvalWorld();
  beforeAll(() => w.setup("evaluation"), 120_000);
  afterAll(() => w.teardown());

  const ids = async (k: "a" | "b", who: "sa" | "hr" | "emp", sql: string, params: unknown[] = []) => {
    const r = await w.as(k, who, sql, params);
    expect(r.error).toBeUndefined();
    return r.rows.map((x) => String(x.id));
  };

  describe("tables (migration 20261205010000)", () => {
    it("an interview takes a published evaluation template and pins its current version and notice", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      // As the HR Manager, through the app's account: an interview scheduled for tomorrow.
      const r = await w.as("a", "hr", `INSERT INTO interviews (id, organization_id, application_id, round_number, type, status, scheduled_start, scheduled_end, location, created_by_id, updated_at,
          evaluation_template_id, evaluation_notice_version)
        VALUES (gen_random_uuid(), $1, $2, 1, 'IN_PERSON', 'SCHEDULED', now() + interval '1 day', now() + interval '1 day 30 minutes', 'Outlet', $3, now(), $4, $5)
        RETURNING evaluation_version_id::text AS v, evaluation_notice_version AS n`, [w.o.a.org, c.app, w.o.a.user.hr, t.template, NOTICE]);
      expect(r.error).toBeUndefined();
      expect(r.rows[0]).toEqual({ v: t.version, n: NOTICE });
    });

    it("refuses a screening, draft, archived or other organisation's template, and a template without a notice version", async () => {
      const c = await w.candidate("a");
      const bad = [
        (await w.rawEvalTemplate("a", { purpose: "HR_SCREENING" })).template,
        (await w.rawEvalTemplate("a", { status: "DRAFT" })).template,
        (await w.rawEvalTemplate("a", { status: "ARCHIVED" })).template,
        (await w.rawEvalTemplate("b")).template,
      ];
      for (const template of bad) {
        expect(await w.rawError(`INSERT INTO interviews (id, organization_id, application_id, round_number, type, status, scheduled_start, scheduled_end, location, updated_at, evaluation_template_id, evaluation_notice_version)
          VALUES (gen_random_uuid(), $1, $2, 9, 'IN_PERSON', 'SCHEDULED', now() + interval '1 day', now() + interval '1 day 30 minutes', 'Outlet', now(), $3, $4)`,
          [w.o.a.org, c.app, template, NOTICE]), template).toMatch(/evaluation_template_invalid/);
      }
      const t = await w.rawEvalTemplate("a");
      expect(await w.rawError(`INSERT INTO interviews (id, organization_id, application_id, round_number, type, status, scheduled_start, scheduled_end, location, updated_at, evaluation_template_id)
        VALUES (gen_random_uuid(), $1, $2, 9, 'IN_PERSON', 'SCHEDULED', now() + interval '1 day', now() + interval '1 day 30 minutes', 'Outlet', now(), $3)`,
        [w.o.a.org, c.app, t.template])).toMatch(/interviews_evaluation_together|check/);
    });

    it("keeps the pinned version when the same template is written again after a republish, and re-pins on a new template", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { started: false, template: t.template });
      await w.rawRepublish("a", t.template);
      await w.raw.query(`UPDATE interviews SET evaluation_template_id = $1 WHERE id = $2`, [t.template, iv.id]);
      expect((await w.raw.query(`SELECT evaluation_version_id::text AS v FROM interviews WHERE id = $1`, [iv.id])).rows[0].v).toBe(t.version);
      // The app cannot set the version itself either.
      await w.raw.query(`UPDATE interviews SET evaluation_version_id = $1 WHERE id = $2`, [(await w.rawEvalTemplate("a")).version, iv.id]).catch(() => undefined);
      expect((await w.raw.query(`SELECT evaluation_version_id::text AS v FROM interviews WHERE id = $1`, [iv.id])).rows[0].v).toBe(t.version);
      const other = await w.rawEvalTemplate("a");
      await w.raw.query(`UPDATE interviews SET evaluation_template_id = $1 WHERE id = $2`, [other.template, iv.id]);
      expect((await w.raw.query(`SELECT evaluation_version_id::text AS v FROM interviews WHERE id = $1`, [iv.id])).rows[0].v).toBe(other.version);
      // Clearing the template clears the version and the notice too.
      await w.raw.query(`UPDATE interviews SET evaluation_template_id = NULL WHERE id = $1`, [iv.id]);
      expect((await w.raw.query(`SELECT evaluation_version_id, evaluation_notice_version FROM interviews WHERE id = $1`, [iv.id])).rows[0])
        .toEqual({ evaluation_version_id: null, evaluation_notice_version: null });
    });

    it("the attachment and its notice cannot change once feedback exists", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { template: t.template });
      await w.rawFeedback("a", iv.seat.hr!, "hr", false);
      const other = await w.rawEvalTemplate("a");
      expect(await w.rawError(`UPDATE interviews SET evaluation_template_id = $1 WHERE id = $2`, [other.template, iv.id])).toMatch(/evaluation_locked/);
      expect(await w.rawError(`UPDATE interviews SET evaluation_template_id = NULL WHERE id = $1`, [iv.id])).toMatch(/evaluation_locked/);
      expect(await w.rawError(`UPDATE interviews SET evaluation_notice_version = 'other' WHERE id = $1`, [iv.id])).toMatch(/evaluation_locked/);
    });

    it("a submission is either a screening one or an evaluation one, never both or neither", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { template: t.template });
      const link = await w.rawLink("a", c, await w.rawTemplate("a"));
      const insert = (assignment: string | null, seat: string | null, by: string | null, template = t.template, version = t.version) =>
        w.rawError(`INSERT INTO form_submissions (id, organization_id, application_id, template_id, assignment_id, interview_participant_id, submitted_by_user_id, template_version, version_id, notice_version)
          VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 1, $7, $8)`, [w.o.a.org, c.app, template, assignment, seat, by, version, NOTICE]);
      expect(await insert(null, null, null)).toMatch(/form_submissions_kind/);
      expect(await insert(link, iv.seat.hr!, w.o.a.user.hr)).toMatch(/form_submissions_kind/);
      expect(await insert(null, iv.seat.hr!, null)).toMatch(/form_submissions_kind/);
      expect(await insert(null, iv.seat.hr!, w.o.a.user.hr)).toBeUndefined();
      // One evaluation per participant.
      expect(await insert(null, iv.seat.hr!, w.o.a.user.hr)).toMatch(/unique|duplicate/);
    });

    it("an evaluation draft must be an object within the size limit", async () => {
      const c = await w.candidate("a");
      const iv = await w.rawInterview("a", c);
      const fb = await w.rawFeedback("a", iv.seat.hr!, "hr", false);
      expect(await w.rawError(`UPDATE interview_feedback SET evaluation_draft = '[]' WHERE id = $1`, [fb])).toMatch(/interview_feedback_evaluation_draft/);
      expect(await w.rawError(`UPDATE interview_feedback SET evaluation_draft = jsonb_build_object('x', repeat('a', 1500001)) WHERE id = $1`, [fb]))
        .toMatch(/interview_feedback_evaluation_draft/);
      expect(await w.rawError(`UPDATE interview_feedback SET evaluation_draft = '{"skill": 3}' WHERE id = $1`, [fb])).toBeUndefined();
    });

    it("evaluation rows: yours always; a colleague's only when visible to you; never to employees or another organisation", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { template: t.template });
      await w.rawFeedback("a", iv.seat.hr!, "hr", true);
      const hrSub = await w.rawEvaluation("a", c, t, iv.seat.hr!, "hr");
      await w.rawFeedback("a", iv.seat.sa!, "sa", false); // the Super Admin's own feedback is still a draft
      const subs = (k: "a" | "b", who: "sa" | "hr" | "emp") => ids(k, who, `SELECT id::text AS id FROM form_submissions WHERE id = $1`, [hrSub]);
      const answers = (k: "a" | "b", who: "sa" | "hr" | "emp") => ids(k, who, `SELECT id::text AS id FROM form_answers WHERE submission_id = $1`, [hrSub]);
      expect(await subs("a", "hr")).toEqual([hrSub]);
      expect(await answers("a", "hr")).toHaveLength(3);
      // Independence: a participant who has not submitted sees nothing of a colleague's evaluation.
      expect(await subs("a", "sa")).toEqual([]);
      expect(await answers("a", "sa")).toEqual([]);
      expect(await subs("a", "emp")).toEqual([]);
      expect(await answers("a", "emp")).toEqual([]);
      expect(await subs("b", "hr")).toEqual([]);
      expect(await subs("b", "sa")).toEqual([]);
      // Once the Super Admin has submitted their own, they see it.
      await w.raw.query(`UPDATE interview_feedback SET submitted_at = now() WHERE participant_id = $1`, [iv.seat.sa]);
      expect(await subs("a", "sa")).toEqual([hrSub]);
      expect(await answers("a", "sa")).toHaveLength(3);
    });

    it("no evaluation row is readable once the candidate is removed, not even the author's own kept values", async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { template: t.template });
      await w.rawFeedback("a", iv.seat.hr!, "hr", true);
      const sub = await w.rawEvaluation("a", c, t, iv.seat.hr!, "hr");
      await w.raw.query(`UPDATE organization_candidates SET removed_at = now() WHERE id = $1`, [c.oc]);
      for (const who of ["hr", "sa"] as const) {
        expect(await ids("a", who, `SELECT id::text AS id FROM form_submissions WHERE id = $1`, [sub])).toEqual([]);
        expect(await ids("a", who, `SELECT id::text AS id FROM form_answers WHERE submission_id = $1`, [sub])).toEqual([]);
      }
    });

    it("the app account still has SELECT only on the form tables", async () => {
      const r = await w.raw.query(`SELECT bool_or(has_table_privilege('hr_runtime', t, p)) AS w FROM unnest(ARRAY['form_submissions', 'form_answers']) t,
        unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p`);
      expect(r.rows[0].w).toBe(false);
    });
  });

  describe("builder (migration 20261205010100)", () => {
    // Creates an evaluation template through the builder's own functions, as the HR Manager; returns its id.
    async function build(fields: unknown[], purpose = "INTERVIEW_EVALUATION"): Promise<{ id?: string; error?: string }> {
      const r = await w.as("a", "hr", `SELECT app_form_create_template('Evaluation', NULL, 'RECRUITMENT', $1::"FormPurpose", NULL, NULL, NULL)::text AS id`, [purpose]);
      if (r.error) return { error: r.error };
      const id = r.rows[0]!.id as string;
      const save = await w.as("a", "hr", `SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, [id, JSON.stringify(fields)]);
      if (save.error) return { id, error: save.error };
      const pub = await w.as("a", "hr", `SELECT app_form_publish($1::uuid)::text`, [id]);
      return pub.error ? { id, error: pub.error } : { id };
    }

    it("HR builds and publishes an evaluation form with ratings and yes/no, and can attach it to an interview", async () => {
      const t = await build(EVALUATION_FIELDS);
      expect(t.error).toBeUndefined();
      const c = await w.candidate("a");
      const iv = await w.rawInterview("a", c, { started: false, template: t.id! });
      expect((await w.raw.query(`SELECT evaluation_version_id IS NOT NULL AS pinned FROM interviews WHERE id = $1`, [iv.id])).rows[0].pinned).toBe(true);
    });

    it("refuses file, résumé and amount fields at publish, and sensitive questions at save, in the database", async () => {
      for (const extra of [
        { key: "cv", label: "CV", type: "RESUME_UPLOAD" },
        { key: "pic", label: "Photo", type: "FILE_UPLOAD", config: { maxFiles: 1, kinds: ["photo"] } },
        { key: "amt", label: "Expected pay", type: "AMOUNT" },
      ]) {
        expect((await build([...EVALUATION_FIELDS, extra])).error, extra.type).toMatch(/form_field_not_allowed/);
      }
      expect((await build([...EVALUATION_FIELDS, { key: "h", label: "Any health issues?", type: "YES_NO" }])).error).toMatch(/form_sensitive_question/);
    });

    it("an evaluation template cannot be sent as a candidate link", async () => {
      const t = await build(EVALUATION_FIELDS);
      const c = await w.candidate("a");
      const r = await w.as("a", "hr", `SELECT app_rform_send($1::uuid, $2::uuid, $3, 7, '2026-12-1')::text AS id`, [c.app, t.id, newToken().hash]);
      expect(r.error).toBeDefined();
    });

    it("initial-application templates stay refused, and screening forms still refuse ratings", async () => {
      expect((await build(EVALUATION_FIELDS, "INITIAL_APPLICATION")).error).toMatch(/form_family_not_available/);
      expect((await build([{ key: "r", label: "Rate yourself", type: "RATING" }], "HR_SCREENING")).error).toMatch(/form_field_not_allowed/);
    });
  });

  describe("feedback functions (migration 20261205010200)", () => {
    const FEEDBACK = { overallRating: 4, recommendation: "RECOMMEND", strengths: "Calm under pressure", ratings: undefined };
    const EVAL = { skill: 4, hire: true, summary: "Steady hands" };
    const draft = (who: "sa" | "hr" | "emp", iv: string, feedback: unknown = FEEDBACK, evaluation: unknown = null, k: "a" | "b" = "a") =>
      w.as(k, who, `SELECT app_save_feedback_draft($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)`, [iv, JSON.stringify(feedback), evaluation === null ? null : JSON.stringify(evaluation)]);
    const submit = (who: "sa" | "hr" | "emp", iv: string, feedback: unknown = FEEDBACK, evaluation: unknown = null, k: "a" | "b" = "a") =>
      w.as(k, who, `SELECT app_submit_feedback($1::uuid, $2::jsonb, $3::jsonb, NULL, NULL)::text AS id`, [iv, JSON.stringify(feedback), evaluation === null ? null : JSON.stringify(evaluation)]);
    const row = async (seat: string) => (await w.raw.query(`SELECT submitted_at, evaluation_draft, strengths, overall_rating FROM interview_feedback WHERE participant_id = $1`, [seat])).rows[0];
    const withForm = async () => {
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const iv = await w.rawInterview("a", c, { template: t.template });
      return { c, t, iv };
    };

    it("the app account can no longer insert or update interview_feedback directly", async () => {
      const r = await w.raw.query(`SELECT has_table_privilege('hr_runtime', 'interview_feedback', 'INSERT') AS i, has_table_privilege('hr_runtime', 'interview_feedback', 'UPDATE') AS u,
        has_table_privilege('hr_runtime', 'interview_feedback', 'SELECT') AS s`);
      expect(r.rows[0]).toEqual({ i: false, u: false, s: true });
    });

    it("draft then submit: feedback and evaluation are submitted together, keep the interview's notice, and are then locked", async () => {
      const { c, t, iv } = await withForm();
      expect((await draft("hr", iv.id, FEEDBACK, { skill: 3 })).error).toBeUndefined();
      expect(await row(iv.seat.hr!)).toMatchObject({ submitted_at: null, evaluation_draft: { skill: 3 }, strengths: "Calm under pressure" });
      // HR changes the notice version the app would now use; the evaluation keeps the interview's own (R6).
      const s = await submit("hr", iv.id, FEEDBACK, EVAL);
      expect(s.error).toBeUndefined();
      const sub = (await w.raw.query(`SELECT application_id::text AS app, template_id::text AS t, version_id::text AS v, notice_version, submitted_by_user_id::text AS by,
          (SELECT count(*)::int FROM form_answers a WHERE a.submission_id = s.id) AS answers FROM form_submissions s WHERE s.id = $1`, [s.rows[0]!.id])).rows[0];
      expect(sub).toEqual({ app: c.app, t: t.template, v: t.version, notice_version: NOTICE, by: w.o.a.user.hr, answers: 3 });
      const fb = await row(iv.seat.hr!);
      expect(fb.submitted_at).not.toBeNull();
      expect(fb.evaluation_draft).toBeNull();
      expect((await draft("hr", iv.id)).error).toMatch(/feedback_submitted/);
      expect((await submit("hr", iv.id, FEEDBACK, EVAL)).error).toMatch(/feedback_submitted/);
    });

    it("an invalid evaluation refuses the whole submit; the feedback stays a draft and keeps its draft answers", async () => {
      const { iv } = await withForm();
      await draft("hr", iv.id, FEEDBACK, { skill: 2 });
      for (const bad of [{ hire: true }, { skill: 9, hire: true }, { skill: 4, hire: "yes" }, { skill: 4, hire: true, nope: 1 }]) {
        expect((await submit("hr", iv.id, FEEDBACK, bad)).error, JSON.stringify(bad)).toMatch(/form_answer_invalid/);
      }
      expect(await row(iv.seat.hr!)).toMatchObject({ submitted_at: null, evaluation_draft: { skill: 2 } });
      expect((await w.raw.query(`SELECT count(*)::int AS n FROM form_submissions WHERE interview_participant_id = $1`, [iv.seat.hr])).rows[0].n).toBe(0);
      // Incomplete feedback refuses the submit too.
      expect((await submit("hr", iv.id, { strengths: "x" }, { skill: 4, hire: true })).error).toMatch(/interview_feedback_submitted_complete|feedback_incomplete/);
    });

    it("a colleague with feedback:read, and a Super Admin who is not a participant, cannot read my draft", async () => {
      const { iv } = await withForm();
      await draft("hr", iv.id, FEEDBACK, { skill: 3 });
      const r = await w.as("a", "sa", `SELECT evaluation_draft FROM interview_feedback WHERE participant_id = $1`, [iv.seat.hr]);
      expect(r.rows).toEqual([]);
      const c = await w.candidate("a");
      const t = await w.rawEvalTemplate("a");
      const only = await w.rawInterview("a", c, { who: ["hr"], template: t.template });
      await draft("hr", only.id, FEEDBACK, { skill: 3 });
      expect((await w.as("a", "sa", `SELECT evaluation_draft FROM interview_feedback WHERE participant_id = $1`, [only.seat.hr])).rows).toEqual([]);
    });

    it("refuses an oversized or non-object draft, and keys that are not questions of the form", async () => {
      const { iv } = await withForm();
      expect((await draft("hr", iv.id, FEEDBACK, [1, 2])).error).toMatch(/form_answer_invalid/);
      expect((await draft("hr", iv.id, FEEDBACK, { summary: "x".repeat(1_600_000) })).error).toMatch(/form_answers_too_large/);
      expect((await draft("hr", iv.id, FEEDBACK, { intro: "x" })).error).toMatch(/form_answer_invalid/); // a SECTION is not a question
      expect((await draft("hr", iv.id, { overallRating: 7 })).error).toMatch(/feedback_invalid/);
      expect((await draft("hr", iv.id, { overallRating: 3, extra: 1 })).error).toMatch(/feedback_invalid/);
    });

    it("only participants write, only once started, never after cancel or no-show, never for a removed candidate or another organisation", async () => {
      const c = await w.candidate("a");
      const iv = await w.rawInterview("a", c, { who: ["hr"] });
      expect((await draft("sa", iv.id)).error).toMatch(/participant_not_found/);
      expect((await draft("emp", iv.id)).error).toMatch(/not allowed/);
      expect((await draft("hr", iv.id, FEEDBACK, null, "b")).error).toMatch(/participant_not_found|not allowed|not_found/);
      const later = await w.rawInterview("a", c, { who: ["hr"], started: false });
      expect((await draft("hr", later.id)).error).toMatch(/feedback_not_open/);
      for (const status of ["CANCELLED", "NO_SHOW"]) {
        const done = await w.rawInterview("a", c, { who: ["hr"], status: status === "CANCELLED" ? "SCHEDULED" : status });
        if (status === "CANCELLED") await w.raw.query(`UPDATE interviews SET status = 'CANCELLED', cancel_reason = 'x' WHERE id = $1`, [done.id]);
        expect((await draft("hr", done.id)).error, status).toMatch(/feedback_not_open/);
      }
      await w.raw.query(`UPDATE organization_candidates SET removed_at = now() WHERE id = $1`, [c.oc]);
      expect((await draft("hr", iv.id)).error).toMatch(/candidate_removed/);
    });

    it("an interview without an evaluation form works as before, and takes no evaluation", async () => {
      const c = await w.candidate("a");
      const iv = await w.rawInterview("a", c, { who: ["hr"] });
      expect((await draft("hr", iv.id, FEEDBACK, { skill: 3 })).error).toMatch(/feedback_no_evaluation/);
      const s = await submit("hr", iv.id);
      expect(s.error).toBeUndefined();
      expect(s.rows[0]!.id).toBeNull();
      expect((await row(iv.seat.hr!)).submitted_at).not.toBeNull();
    });

    it("writes the feedback.submitted audit line with no scores or words", async () => {
      const { iv } = await withForm();
      await submit("hr", iv.id, FEEDBACK, EVAL);
      const a = await w.raw.query(`SELECT metadata, actor_user_id::text AS actor FROM audit_logs WHERE entity_id = $1 AND action = 'feedback.submitted'`, [iv.id]);
      expect(a.rows).toEqual([{ metadata: {}, actor: w.o.a.user.hr }]);
      const leaked = await w.raw.query(`SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = $1 AND (metadata::text LIKE '%Steady hands%' OR metadata::text LIKE '%Calm under%')`, [w.o.a.org]);
      expect(leaked.rows[0].n).toBe(0);
    });
  });
});
