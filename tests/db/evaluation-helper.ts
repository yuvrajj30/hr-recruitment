// Shared set-up for the interview evaluation tests (Form Builder step 5), against the DISPOSABLE test database only.
// Builds on the screening World: two organisations, each with a Super Admin, an HR Manager and an Employee.
// Plan: docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md.
import { randomUUID } from "node:crypto";
import { type Candidate, type K, World } from "./screening-helper";

export { enabled } from "./screening-helper";

// One of each type an evaluation form may hold (Ruling R2: no file, résumé or amount fields).
export const EVALUATION_FIELDS = [
  { key: "intro", label: "How to score", type: "SECTION" },
  { key: "skill", label: "Coffee knowledge", type: "RATING", required: true, config: { scale: 5 } },
  { key: "hire", label: "Would you work with them?", type: "YES_NO", required: true },
  { key: "summary", label: "Summary", type: "SHORT_TEXT" },
  { key: "detail", label: "Detail", type: "LONG_TEXT", config: { maxLength: 1000 } },
  { key: "years", label: "Years behind a bar", type: "NUMBER", config: { min: 0, max: 50, integer: true } },
  { key: "shift", label: "Best shift", type: "DROPDOWN", options: [{ key: "am", label: "Morning" }, { key: "pm", label: "Evening" }] },
];

export const NOTICE = "2026-12-2";

export class EvalWorld extends World {
  // A RECRUITMENT template written by the owner account, in any purpose and status, with one version.
  async rawEvalTemplate(k: K, opts: { purpose?: string; status?: string; fields?: unknown[] } = {}): Promise<{ template: string; version: string }> {
    const { raw } = this;
    const template = randomUUID();
    const version = randomUUID();
    await raw.query(`INSERT INTO form_templates (id, organization_id, title, purpose, family, status, created_by_id, updated_at)
      VALUES ($1, $2, 'Evaluation', $3::"FormPurpose", 'RECRUITMENT', 'PUBLISHED', $4, now())`,
      [template, this.o[k].org, opts.purpose ?? "INTERVIEW_EVALUATION", this.o[k].user.hr]);
    await raw.query(`INSERT INTO form_template_versions (id, organization_id, template_id, number, fields, published_by_id, published_at)
      VALUES ($1, $2, $3, 1, $4::jsonb, $5, now())`, [version, this.o[k].org, template, JSON.stringify(opts.fields ?? EVALUATION_FIELDS), this.o[k].user.hr]);
    await raw.query(`UPDATE form_templates SET current_version_id = $1, status = $3::"FormStatus" WHERE id = $2`,
      [version, template, opts.status ?? "PUBLISHED"]);
    return { template, version };
  }

  // Publishes a second version of a template (owner account), as a republish would.
  async rawRepublish(k: K, template: string): Promise<string> {
    const version = randomUUID();
    await this.raw.query(`INSERT INTO form_template_versions (id, organization_id, template_id, number, fields, published_by_id, published_at)
      VALUES ($1, $2, $3, 2, $4::jsonb, $5, now())`, [version, this.o[k].org, template, JSON.stringify(EVALUATION_FIELDS), this.o[k].user.hr]);
    await this.raw.query(`UPDATE form_templates SET current_version_id = $1 WHERE id = $2`, [version, template]);
    return version;
  }

  // An interview of `c` written by the owner account: started an hour ago (or starting tomorrow), with participants.
  async rawInterview(k: K, c: Candidate, opts: { who?: ("sa" | "hr")[]; started?: boolean; status?: string; template?: string | null } = {}) {
    const { raw } = this;
    const started = opts.started ?? true;
    const id = (await raw.query(`INSERT INTO interviews (id, organization_id, application_id, round_number, type, status, scheduled_start, scheduled_end, location, created_by_id, updated_at,
        evaluation_template_id, evaluation_notice_version)
      VALUES (gen_random_uuid(), $1, $2, (SELECT COALESCE(max(round_number), 0) + 1 FROM interviews WHERE application_id = $2), 'IN_PERSON', $3::"InterviewStatus",
        now() + $4::interval, now() + $4::interval + interval '30 minutes', 'Outlet', $5, now(), $6, $7) RETURNING id`,
      [this.o[k].org, c.app, opts.status ?? "SCHEDULED", started ? "-1 hour" : "1 day", this.o[k].user.hr, opts.template ?? null, opts.template ? NOTICE : null])).rows[0].id as string;
    const seat: Record<string, string> = {};
    for (const who of opts.who ?? ["hr", "sa"]) {
      seat[who] = (await raw.query(`INSERT INTO interview_participants (id, organization_id, interview_id, interviewer_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
        [this.o[k].org, id, this.o[k].user[who]])).rows[0].id as string;
    }
    return { id, seat };
  }

  // A feedback row of `who` (owner account), submitted or a draft.
  async rawFeedback(k: K, seat: string, who: "sa" | "hr", submitted: boolean): Promise<string> {
    return (await this.raw.query(`INSERT INTO interview_feedback (id, organization_id, participant_id, interviewer_id, overall_rating, recommendation, strengths, submitted_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, 4, 'RECOMMEND', 'Calm under pressure', $4, now()) RETURNING id`,
      [this.o[k].org, seat, this.o[k].user[who], submitted ? new Date() : null])).rows[0].id as string;
  }

  // A submitted evaluation of `who` with a rating, a yes/no and a text answer (owner account).
  async rawEvaluation(k: K, c: Candidate, t: { template: string; version: string }, seat: string, who: "sa" | "hr"): Promise<string> {
    const { raw } = this;
    const sub = (await raw.query(`INSERT INTO form_submissions (id, organization_id, application_id, template_id, interview_participant_id, submitted_by_user_id, template_version, version_id, notice_version)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 1, $6, $7) RETURNING id`, [this.o[k].org, c.app, t.template, seat, this.o[k].user[who], t.version, NOTICE])).rows[0].id as string;
    for (const [key, type, value] of [["skill", "RATING", "4"], ["hire", "YES_NO", "true"], ["summary", "SHORT_TEXT", '"Steady hands"']] as const) {
      await raw.query(`INSERT INTO form_answers (id, organization_id, submission_id, field_key, field_label, field_type, value, version_id)
        VALUES (gen_random_uuid(), $1, $2, $3, $3, $4::"FieldType", $5::jsonb, $6)`, [this.o[k].org, sub, key, type, value, t.version]);
    }
    return sub;
  }
}
