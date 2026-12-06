// Form Builder, step 5: the interview services with an evaluation form (choosing it when scheduling, saving and
// submitting it with the feedback, and reading it back), called as the app's restricted account with real sessions,
// against the DISPOSABLE test database only. The database rules themselves are tested in evaluation-forms.test.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "@/lib/auth/context";
import { ForbiddenError } from "@/lib/auth/errors";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import {
  getInterview,
  type InterviewDeps,
  listEvaluationTemplates,
  saveFeedback,
  scheduleInterview,
  updateInterview,
} from "@/lib/interviews/interviews";
import type { FeedbackInput, ScheduleInput } from "@/lib/interviews/rules";
import { PRIVACY_NOTICE_VERSION } from "@/lib/recruitment/privacy-rules";
import { enabled, EvalWorld } from "./evaluation-helper";
import { runtimeUrl, type K, type Who } from "./screening-helper";
import { giveSession } from "./session-helper";

const HOUR = 3_600_000;
const feedback = (over: Partial<FeedbackInput> = {}): FeedbackInput => ({
  ratings: { communication: 4, overallRating: 4 },
  strengths: "Steady during the rush.",
  weaknesses: null,
  notes: null,
  recommendation: "RECOMMEND",
  ...over,
});

describe.skipIf(!enabled)("interview services with an evaluation form (test database)", { timeout: 120_000 }, () => {
  const w = new EvalWorld();
  let db: Db;
  const ctxs = new Map<string, AuthContext>();
  beforeAll(async () => {
    await w.setup("evalsvc");
    db = createDb(runtimeUrl!, { max: 4 });
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect();
    await w.teardown();
  });

  const KEYS: Record<Who, RoleKey> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE" };
  async function as(k: K, who: Who): Promise<AuthContext> {
    const id = `${k}:${who}`;
    if (!ctxs.has(id)) {
      const userId = w.o[k].user[who];
      ctxs.set(id, await giveSession(w.owner, {
        sessionId: "00000000-0000-0000-0000-000000000000",
        user: { id: userId, email: `${who}@evalsvc.example.test`, name: `${who.toUpperCase()} ${k}`, isPlatformAdmin: false },
        organization: { id: w.o[k].org, name: `Screening ${k}`, slug: "x" },
        memberId: null,
        expiresAt: new Date(),
        absoluteExpiresAt: new Date(),
        roleKeys: [KEYS[who]],
        permissions: new Set(ROLE_PERMISSIONS[KEYS[who]]),
      }));
    }
    return ctxs.get(id)!;
  }
  const deps = (): InterviewDeps => ({ db, now: new Date(), writeAudit: async () => undefined, client: { ipAddress: null, userAgent: null } });
  const slot = (k: K, over: Partial<ScheduleInput> = {}): ScheduleInput => {
    const start = new Date(Date.now() + 48 * HOUR);
    return {
      type: "IN_PERSON", start, end: new Date(start.getTime() + 45 * 60_000), roundName: null, meetingLink: null, location: "Outlet", instructions: null,
      participantIds: [w.o[k].user.hr, w.o[k].user.sa], evaluationTemplateId: null, ...over,
    };
  };
  // Moves an interview into the past (owner account: the app cannot).
  const started = (id: string) => w.raw.query(`UPDATE interviews SET scheduled_start = now() - interval '2 hours', scheduled_end = now() - interval '1 hour' WHERE id = $1`, [id]);
  // An interview of a new candidate with the evaluation form attached by HR through the service, then started.
  async function evaluated() {
    const c = await w.candidate("a", "SHORTLISTED", "Svc");
    const t = await w.rawEvalTemplate("a");
    const { id } = await scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a", { evaluationTemplateId: t.template }));
    await started(id);
    return { c, t, id };
  }

  it("lists only this organisation's published evaluation forms, to people who may read forms", async () => {
    const mine = await w.rawEvalTemplate("a");
    const draft = await w.rawEvalTemplate("a", { status: "DRAFT" });
    const screening = await w.rawTemplate("a");
    const theirs = await w.rawEvalTemplate("b");
    const ids = (await listEvaluationTemplates(db, await as("a", "hr"))).map((t) => t.id);
    expect(ids).toContain(mine.template);
    for (const other of [draft.template, screening.template, theirs.template]) expect(ids).not.toContain(other);
    await expect(listEvaluationTemplates(db, await as("a", "emp"))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("scheduling with a form pins its current version and the candidate notice in force", async () => {
    const c = await w.candidate("a", "SHORTLISTED", "Pin");
    const t = await w.rawEvalTemplate("a");
    const { id } = await scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a", { evaluationTemplateId: t.template }));
    const row = (await w.raw.query(`SELECT evaluation_template_id::text AS t, evaluation_version_id::text AS v, evaluation_notice_version AS n FROM interviews WHERE id = $1`, [id])).rows[0];
    expect(row).toEqual({ t: t.template, v: t.version, n: PRIVACY_NOTICE_VERSION });
  });

  it("refuses a form that is not a published evaluation form of this organisation, with a message on the field", async () => {
    const c = await w.candidate("a", "SHORTLISTED", "Refuse");
    for (const bad of [(await w.rawTemplate("a")).template, (await w.rawEvalTemplate("b")).template, (await w.rawEvalTemplate("a", { status: "DRAFT" })).template]) {
      await expect(scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a", { evaluationTemplateId: bad })))
        .rejects.toMatchObject({ code: "invalid", fieldErrors: { evaluationTemplateId: expect.any(String) } });
    }
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM interviews WHERE application_id = $1`, [c.app])).rows[0].n).toBe(0);
  });

  it("an edit before the start can change or take away the form", async () => {
    const c = await w.candidate("a", "SHORTLISTED", "Edit");
    const [t1, t2] = [await w.rawEvalTemplate("a"), await w.rawEvalTemplate("a")];
    const { id } = await scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a", { evaluationTemplateId: t1.template }));
    const read = async () => (await w.raw.query(`SELECT evaluation_template_id::text AS t, evaluation_version_id::text AS v, evaluation_notice_version AS n FROM interviews WHERE id = $1`, [id])).rows[0];
    const keep = slot("a", { evaluationTemplateId: t2.template });
    const start = (await w.raw.query(`SELECT scheduled_start AS s, scheduled_end AS e FROM interviews WHERE id = $1`, [id])).rows[0];
    await updateInterview(deps(), await as("a", "hr"), id, { ...keep, start: start.s, end: start.e });
    expect(await read()).toEqual({ t: t2.template, v: t2.version, n: PRIVACY_NOTICE_VERSION });
    await updateInterview(deps(), await as("a", "hr"), id, { ...keep, start: start.s, end: start.e, evaluationTemplateId: null });
    expect(await read()).toEqual({ t: null, v: null, n: null });
  });

  it("an edit that keeps the form keeps the notice pinned when the form was attached (review M1)", async () => {
    const c = await w.candidate("a", "SHORTLISTED", "Keep");
    const t = await w.rawEvalTemplate("a");
    const { id } = await scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a", { evaluationTemplateId: t.template }));
    // As if the form had been attached under an earlier notice.
    await w.raw.query(`UPDATE interviews SET evaluation_notice_version = '2026-12-1' WHERE id = $1`, [id]);
    const s = slot("a", { evaluationTemplateId: t.template, location: "Back room" });
    await updateInterview(deps(), await as("a", "hr"), id, { ...s, start: new Date(s.start.getTime() + HOUR), end: new Date(s.end.getTime() + HOUR) });
    const row = (await w.raw.query(`SELECT evaluation_template_id::text AS t, evaluation_version_id::text AS v, evaluation_notice_version AS n, location FROM interviews WHERE id = $1`, [id])).rows[0];
    expect(row).toEqual({ t: t.template, v: t.version, n: "2026-12-1", location: "Back room" });
  });

  it("choosing or changing a form needs form:read; keeping the current one does not (review note 2)", async () => {
    const hr = await as("a", "hr");
    // The HR Manager's own session, but an app-side context without form:read.
    const noForms = await giveSession(w.owner, {
      sessionId: "00000000-0000-0000-0000-000000000000",
      user: hr.user,
      organization: hr.organization,
      memberId: null,
      expiresAt: new Date(),
      absoluteExpiresAt: new Date(),
      roleKeys: ["HR_MANAGER"],
      permissions: new Set(ROLE_PERMISSIONS.HR_MANAGER.filter((p) => p !== "form:read")),
    });
    const t = await w.rawEvalTemplate("a");
    const c = await w.candidate("a", "SHORTLISTED", "NoRead");
    await expect(scheduleInterview(deps(), noForms, c.app, slot("a", { evaluationTemplateId: t.template }))).rejects.toBeInstanceOf(ForbiddenError);
    expect((await w.raw.query(`SELECT count(*)::int AS n FROM interviews WHERE application_id = $1`, [c.app])).rows[0].n).toBe(0);
    // Scheduling without a form still works without form:read.
    const { id } = await scheduleInterview(deps(), noForms, c.app, slot("a"));
    const start = (await w.raw.query(`SELECT scheduled_start AS s, scheduled_end AS e FROM interviews WHERE id = $1`, [id])).rows[0];
    const edit = (over: Partial<ScheduleInput>) => updateInterview(deps(), noForms, id, { ...slot("a", over), start: start.s, end: start.e });
    await expect(edit({ evaluationTemplateId: t.template })).rejects.toBeInstanceOf(ForbiddenError);
    // With the form attached by someone who may read forms, an edit that keeps it goes through without form:read.
    await updateInterview(deps(), hr, id, { ...slot("a", { evaluationTemplateId: t.template }), start: start.s, end: start.e });
    await edit({ evaluationTemplateId: t.template, location: "Kept form" });
    expect((await w.raw.query(`SELECT evaluation_template_id::text AS t, location FROM interviews WHERE id = $1`, [id])).rows[0]).toEqual({ t: t.template, location: "Kept form" });
  });

  it("shows the form's questions, and my draft answers only to me", async () => {
    const { t, id } = await evaluated();
    await saveFeedback(deps(), await as("a", "hr"), id, feedback(), "draft", { skill: 3, summary: "So far so good" });
    const mine = await getInterview(db, await as("a", "hr"), id);
    expect(mine.evaluation).toMatchObject({ templateId: t.template, versionNumber: 1 });
    expect(mine.evaluation!.fields.map((f) => f.key)).toEqual(["intro", "skill", "hire", "summary", "detail", "years", "shift"]);
    expect(mine.myFeedbackRow).toMatchObject({ evaluationDraft: { skill: 3, summary: "So far so good" }, evaluation: null });
    // The other interviewer (a Super Admin, with feedback:read) sees nothing of it.
    const theirs = await getInterview(db, await as("a", "sa"), id);
    expect(theirs.otherFeedback).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain("So far so good");
  });

  it("a draft save without the evaluation keeps the saved evaluation draft; an empty one clears it (review M3)", async () => {
    const { id } = await evaluated();
    const hr = await as("a", "hr");
    await saveFeedback(deps(), hr, id, feedback(), "draft", { skill: 3, summary: "Kept" });
    await saveFeedback(deps(), hr, id, feedback({ strengths: "Changed only the feedback." }), "draft");
    const kept = (await getInterview(db, hr, id)).myFeedbackRow!;
    expect(kept).toMatchObject({ strengths: "Changed only the feedback.", evaluationDraft: { skill: 3, summary: "Kept" } });
    // Clearing every answer on purpose sends an empty object, which is saved as such.
    await saveFeedback(deps(), hr, id, feedback(), "draft", {});
    expect((await getInterview(db, hr, id)).myFeedbackRow!.evaluationDraft).toEqual({});
  });

  it("app_save_feedback_draft is the step 5 body plus only the marked keep-draft change (review M3)", async () => {
    // The function body between its dollar quotes ($$ in the migration, $function$ from pg_get_functiondef).
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const live = (await w.raw.query(`SELECT pg_get_functiondef('app_save_feedback_draft(uuid, jsonb, jsonb, text, text)'::regprocedure) AS d`)).rows[0].d as string;
    const block = /[ \t]*-- BEGIN keep-draft change[\s\S]*?-- END keep-draft change[^\n]*\n/;
    expect(live).toMatch(block);
    const original = `  PERFORM "feedback_write"(o."org", o."participant_id", o."feedback_id", p_feedback, p_evaluation, NULL);\n`;
    const step5 = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", "20261205010200_feedback_functions", "migration.sql"), "utf8");
    const step5Fn = step5.slice(step5.indexOf(`CREATE FUNCTION "app_save_feedback_draft"`));
    expect(norm(body(live.replace(block, original)))).toBe(norm(body(step5Fn)));
  });

  it("submits feedback and evaluation together; colleagues see the answers only after submitting their own", async () => {
    const { id } = await evaluated();
    await saveFeedback(deps(), await as("a", "hr"), id, feedback(), "submit", { skill: 4, hire: true, summary: "Hire her" });
    const mine = (await getInterview(db, await as("a", "hr"), id)).myFeedbackRow!;
    expect(mine.submittedAt).not.toBeNull();
    expect(mine.evaluationDraft).toBeNull();
    expect(Object.fromEntries(mine.evaluation!.map((a) => [a.key, a.value]))).toEqual({ skill: 4, hire: true, summary: "Hire her" });
    expect((await getInterview(db, await as("a", "sa"), id)).otherFeedback).toEqual([]);
    await saveFeedback(deps(), await as("a", "sa"), id, feedback(), "submit", { skill: 2, hire: false });
    const other = (await getInterview(db, await as("a", "sa"), id)).otherFeedback;
    expect(other).toHaveLength(1);
    expect(Object.fromEntries(other[0]!.evaluation!.map((a) => [a.key, a.value]))).toEqual({ skill: 4, hire: true, summary: "Hire her" });
    // An Employee gets nothing (no interview:read).
    await expect(getInterview(db, await as("a", "emp"), id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("an incomplete or wrong evaluation is refused with a message per question, and nothing is submitted", async () => {
    const { id } = await evaluated();
    await expect(saveFeedback(deps(), await as("a", "hr"), id, feedback(), "submit", { skill: 9 }))
      .rejects.toMatchObject({ code: "invalid", fieldErrors: { "evaluation.skill": expect.any(String), "evaluation.hire": "Answer this question." } });
    await expect(saveFeedback(deps(), await as("a", "hr"), id, feedback(), "draft", { notAQuestion: 1 }))
      .rejects.toMatchObject({ code: "invalid", fieldErrors: { "evaluation.notAQuestion": expect.any(String) } });
    expect((await getInterview(db, await as("a", "hr"), id)).myFeedback).toBe("none");
  });

  it("an interview without a form takes no evaluation, and works as before without one", async () => {
    const c = await w.candidate("a", "SHORTLISTED", "Plain");
    const { id } = await scheduleInterview(deps(), await as("a", "hr"), c.app, slot("a"));
    await started(id);
    await expect(saveFeedback(deps(), await as("a", "hr"), id, feedback(), "draft", { skill: 3 })).rejects.toMatchObject({ code: "invalid" });
    await saveFeedback(deps(), await as("a", "hr"), id, feedback(), "submit");
    const view = await getInterview(db, await as("a", "hr"), id);
    expect(view.evaluation).toBeNull();
    expect(view.myFeedbackRow).toMatchObject({ evaluation: null, evaluationDraft: null });
  });
});
