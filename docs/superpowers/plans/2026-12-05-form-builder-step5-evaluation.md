# Form Builder, step 5: interview evaluation forms (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HR builds an interview evaluation form and attaches it to an interview. Each interviewer fills it in on their own feedback, saves drafts with it, and submits feedback and evaluation together in one submit. The existing feedback rules stay exactly as they are:
- feedback is hidden from a colleague until they have submitted their own;
- it is locked once submitted;
- only its author writes it;
- only Super Admins and HR Managers take part.

When the candidate is removed, only RATING and YES_NO evaluation values survive, and no screen ever shows them (§5.5).

**Architecture:**
- The builder gains the `INTERVIEW_EVALUATION` purpose in the RECRUITMENT family.
- `interviews` gains the attached template and its pinned version. A trigger fills in the version, so the app sends only the template id.
- **Feedback writes move into two SECURITY DEFINER functions**, `app_save_feedback_draft` and `app_submit_feedback`. The app account loses INSERT and UPDATE on `interview_feedback`, and its two write policies are dropped.
- A submitted evaluation is one immutable `form_submissions` row, with `interview_participant_id` set and no assignment, plus its `form_answers`. Both are written in the same transaction that sets `interview_feedback.submitted_at` (D8).
- Drafts are not answer rows (§5.1). See Ruling R1 for where the draft lives.
- `app_remove_candidate_core` gets one more block: a verbatim copy of the live definition plus a block that clears evaluation drafts. Submitted evaluation answers are already handled by the step 4 block, which keeps only YES_NO and RATING for every submission of the application.

**Tech stack:** Next.js 16 App Router, Prisma 7 with PostgreSQL row-level security, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-form-builder-design.md`, §10 step 5:
- §5.1 (evaluation rows);
- §5.3;
- §5.4 (evaluation rows);
- §5.5;
- §5.6 (the evaluation path);
- §9;
- D8 and D13;
- the §11 tests that apply.

## Global constraints
- **Where:** branch `milestone-6-step5`, cut from `origin/main` 50068f9, in this worktree.
  - Test database only (`hr_recruitment_test`), through the scratchpad `migrate-test.mjs`, which refuses any database whose name doesn't end in `_test`.
  - **Each migration is applied only after the owner's OK.**
  - No real DB, and no commit, push or PR without the owner's OK.
- **Migrations:** `20261205010000_evaluation_tables`, `…010100_evaluation_builder`, `…010200_feedback_functions` and `…010300_evaluation_removal`. Applied migrations are never edited.
- **Authorisation by permission key only, in the app and in SQL.** No new keys.
  - `form:manage`: build evaluation templates.
  - `interview:schedule` or `interview:update`: attach one to an interview. The app checks `form:read` to list them.
  - `feedback:submit`: write your own feedback and evaluation.
  - `feedback:read`: read colleagues' submitted ones, subject to `app_feedback_visible`.
  - The existing `interview_feedback` policies keep `app_is_hr()` unchanged. All new SQL uses `app_has_permission`.
- **Definer function rules, as in steps 2–4:**
  - fixed `search_path`; `REVOKE … FROM PUBLIC`; EXECUTE for `hr_runtime` on `app_*` entry points only;
  - the organisation and user come from the session; a foreign id gives `not_found`.
  - Every `CREATE OR REPLACE` of an existing function is a verbatim copy of its **live** definition (`pg_get_functiondef` on the test DB) plus the described branch. Its header names the migration it copies.
- **One lock order for every path that touches interviews (§5.6, extended).** The rows are always locked in this order:
  1. `organization_candidates`
  2. `applications`
  3. `interviews`
  4. `interview_participants`
  5. `interview_feedback`
  6. form rows

  A path may skip a level. It may never lock an earlier level once it holds a later one.

  | Path | Locks, in order |
  |---|---|
  | Removal (`app_remove_candidate_core`, by HR or the retention job) | candidate FOR UPDATE → its applications, interviews and feedback (the live order, unchanged) → the screening block → the new draft block |
  | Feedback draft save and submit (new functions) | an unlocked lookup of interview → application → candidate; then candidate FOR SHARE → application FOR SHARE → interview FOR SHARE → the caller's participant FOR UPDATE (R3) → feedback FOR UPDATE, if it exists → (on submit) the new form rows |
  | Cancel, complete or no-show an interview (existing, unchanged) | application FOR UPDATE (`lockApplication`) → interview (the UPDATE) |
  | Editing an interview before its start (existing, unchanged) | interview (the UPDATE) → participants |

  - Every value from the unlocked lookup is checked again once the locks are held.
  - After its locks, a writer re-checks that the candidate is not removed, the interview is SCHEDULED or COMPLETED and has started, and the feedback is not submitted. So a writer that waited for a removal or a cancel is refused, and never writes after one.
  - Writers do no file I/O while holding locks.
- **Audit:** `feedback.submitted`, with empty metadata as today (a colleague must learn nothing from it). Answer text never reaches audit logs or server logs.

## Rulings to confirm (owner)
- **R1. The evaluation draft lives on the feedback row, in a new `interview_feedback.evaluation_draft JSONB`, not on a `form_submissions` row.**
  - The spec (§5.1) puts `draft_answers` "on the submission". But `form_submissions` is immutable (trigger `block_screening_changes`), and a draft submission row would need that trigger loosened and a second "own draft" policy.
  - The feedback row is already the participant's private, mutable draft:
    - the author-only read policy already hides it from colleagues;
    - §5.6 already locks it;
    - removal already clears its text.
  - So the draft gets the same privacy without new rules, and `form_submissions` stays insert-only.
  - On submit, the draft is checked, written as the immutable submission and answers, and cleared.
- **R2. An evaluation form may not contain FILE_UPLOAD, RESUME_UPLOAD, AMOUNT, voucher roles or sensitive questions** (the same `SENSITIVE_TERMS` as candidate forms). RATING and YES_NO are allowed, and so is every other type.
  - Interviewer uploads would need a staff staging path that nobody has asked for.
  - An interviewer has no reason to ask about health or identity numbers.
  - The database enforces this at save and at publish.
- **R3. The participant row is the per-person lock.** The feedback row may not exist yet on the first save, and the participant row always does. Locking it FOR UPDATE serialises two windows saving a first draft, which today can end in a unique-key clash.
  - This adds one row to the §5.6 evaluation path: `interview FOR SHARE → participant FOR UPDATE → feedback FOR UPDATE`.
  - It cannot deadlock with removal: removal never locks participants, and every writer holds the candidate FOR SHARE first.
- **R4. The version is pinned when HR attaches the form to the interview, not when each interviewer opens it.**
  - Every interviewer of one interview then answers the same questions, even if HR republishes in between.
  - The attachment can change only while the interview is editable (before it starts, as today). No evaluation can exist before the start.
  - A participant added later gets the same version (§5.3).
- **R5 (revised 5 Dec, owner). The candidate privacy notice gets a new version, `2026-12-2`, which explains how interview evaluations about the candidate are used and kept.**
  - **What the candidate notice says, and only about the candidate:**
    - the people who interview them write feedback and an evaluation about them;
    - only the organisation's HR staff can see it;
    - it is used only to decide on their application;
    - it is removed with the rest of the application;
    - afterwards only yes/no answers and interview ratings remain, for counts, with nothing that identifies them.
  - **Staff privacy stays separate.** The candidate notice says nothing about the interviewers. Information for staff, such as the fact that their name is kept with the feedback they write and how long it is kept, belongs in an employee privacy notice. CafeOS has none today, and this step adds none. The hand-over report lists it as an open item for the owner.
  - Step 4 (notice `2026-12-1`) is not released, so the owner or legal reviews the `2026-12-2` wording once, for both steps, **before any production release**. The report says so.
- **R6 (revised 5 Dec, owner). Each evaluation keeps the candidate notice version that applies to that candidate's interview, not the version current when the interviewer submits.**
  - When HR attaches an evaluation form to an interview, the interview records `evaluation_notice_version`: the candidate notice version in force for that interview, which the app passes in.
    - It is stored together with the pinned template version.
    - It is fixed with it: it can change only while the attachment can change, before the interview starts.
  - `app_submit_feedback` takes no version from the app. It copies the interview's `evaluation_notice_version` into `form_submissions.notice_version`.
  - So every interviewer's evaluation of one interview records the same notice, whenever they submit.
  - A CHECK requires all three interview columns to be set together, or none.

**Safeguards on R1–R4 (owner, 5 Dec):**
- **Evaluation drafts are visible only to their author.** The draft lives on the feedback row, and `hr_reads_feedback` shows a row with `submitted_at IS NULL` only to its `interviewer_id`.
  - Nothing outside that row reads the draft: no view, no audit line, no other function.
  - A test reads it as a colleague with `feedback:read`, and as a Super Admin who is not a participant: both see nothing.
- **Drafts are size-limited:**
  - in the database, by a CHECK on `evaluation_draft` (an object, at most the §4.2 answers cap) and in `app_save_feedback_draft`;
  - in the app, before the call.
- **Drafts are cleared on submit, and on candidate removal** (Task 4), by HR or by the retention job.
- **One lock order** (Global constraints), tested with two connections for:
  - draft against draft;
  - submit against submit;
  - submit against an interview cancel, both orders;
  - removal against a draft save and against a submit, both orders.

  No run may end in 40P01.

## Review focus
1. **Independence.** An interviewer who has not submitted sees no colleague's feedback or evaluation answers, through any table. After they submit, they see both. *(Tasks 1 and 3.)*
2. **One submit.** Feedback and evaluation are never in different states. An invalid evaluation refuses the whole submit and leaves the feedback a draft. Two windows submitting at once produce one submission. *(Task 3, two connections.)*
3. **Removal racing a draft save and a submit,** each started in both orders. The writer finishes first, and its text and draft are then cleared per §5.5, or it is refused as removed. Never 40P01. *(Task 4.)*
4. **Kept RATING and YES_NO values are unreadable** through every policy once the candidate is removed, and no screen shows them. *(Tasks 1 and 4.)*
5. **The app can't write feedback directly any more**, and every rule of `guard_interview_feedback` still holds through the functions. *(Task 3: the old tests are kept and run against the new path.)*

---

### Task 1: Tables, interview attachment, policies and grants
**Files:**
- Create: `prisma/migrations/20261205010000_evaluation_tables/migration.sql`
- Modify: `prisma/schema.prisma` (from `prisma db pull --print`; `migrate diff` must be empty), and `prisma/sql/m1-02-runtime-privileges.sql` (comment only; it refuses to run anyway)
- Test: `tests/db/evaluation-forms.test.ts` (new)

**Produces:**
- **`interviews`** gains:
  - `evaluation_template_id UUID NULL`, `evaluation_version_id UUID NULL` and `evaluation_notice_version TEXT NULL` (R6);
  - CHECK: all three are null or all three are set, and the notice version is 1–40 characters;
  - FK `(organization_id, evaluation_template_id, evaluation_version_id)` → `form_template_versions (organization_id, template_id, id)`.
- **Trigger `pin_interview_evaluation`** (SECURITY DEFINER), BEFORE INSERT OR UPDATE OF `evaluation_template_id`:
  - the template must be a PUBLISHED RECRUITMENT `INTERVIEW_EVALUATION` template of the same organisation;
  - it sets `evaluation_version_id` to the template's `current_version_id`;
  - on UPDATE, it refuses a change to any of the three columns once any feedback exists for the interview (`evaluation_locked`);
  - a NULL template clears all three.
  - The app sets the template id and the notice version (`PRIVACY_NOTICE_VERSION` when HR attaches the form) in the same `interviews` write.
- **`form_submissions`:**
  - `assignment_id` becomes NULLable;
  - it gains `interview_participant_id UUID NULL` (unique) and `submitted_by_user_id UUID NULL`;
  - CHECK: exactly one of `assignment_id` and `interview_participant_id` is set, and `submitted_by_user_id` is set exactly when `interview_participant_id` is;
  - FK `(organization_id, interview_participant_id)` → `interview_participants (organization_id, id)` ON DELETE CASCADE.
  - The existing composite assignment FK is MATCH SIMPLE, so it is not checked when `assignment_id` is NULL.
- **`interview_feedback.evaluation_draft JSONB NULL`**, with CHECK `pg_column_size` within the answers size cap of §4.2.
- **Policies.**
  - New `evaluation_read` on `form_submissions` (FOR SELECT):
    - same organisation;
    - `interview_participant_id IS NOT NULL`;
    - the application's candidate is not removed;
    - and either your own (`submitted_by_user_id = app_user_id()` and `app_has_permission('feedback:submit')`) or `app_has_permission('feedback:read') AND app_feedback_visible(interview_participant_id)`.
  - New `evaluation_read` on `form_answers`: same organisation, and EXISTS a visible evaluation submission. The subquery is itself filtered by row-level security.
  - `screening_read` is unchanged. It never matches an evaluation row, because `assignment_id` is NULL.
- **Grants:** `hr_runtime` keeps SELECT only on the three form tables.

- [ ] **Step 1: Write the failing tests:**
  - `"an interview takes a published evaluation template and pins its current version; a screening or internal template, a draft or archived one, or another organisation's is refused"`;
  - `"the attachment cannot change once feedback exists"`;
  - `"a submission is either a screening one or an evaluation one, never both or neither"` (as the owner);
  - `"evaluation rows: yours always; a colleague's only when submitted, visible and with feedback:read; never to employees or another organisation"`;
  - `"no evaluation row is readable once the candidate is removed"`;
  - `"the app account has SELECT only on form tables"` (extends the existing grant test).
- [ ] **Step 2: Run `npx vitest run tests/db/evaluation-forms.test.ts` and confirm it fails.**
- [ ] **Step 3: Write the migration and the schema.** Ask the owner, then apply with `migrate-test.mjs deploy` and run `npx prisma generate`. Check that `migrate diff` is empty.
- [ ] **Step 4: Re-run with `tests/db/interviews.test.ts` and `tests/db/screening-forms.test.ts`. All should pass.**

### Task 2: The builder takes evaluation templates
**Files:**
- Create: `prisma/migrations/20261205010100_evaluation_builder/migration.sql`
- Modify:
  - `src/lib/forms/fields.ts`: `RECRUITMENT_PURPOSES` gains `INTERVIEW_EVALUATION`, plus `CANDIDATE_PURPOSES` and `isCandidateFilled(purpose)`; `publishProblems` applies the R2 rules for evaluation purposes;
  - `src/lib/forms/messages.ts`;
  - `src/app/(app)/forms/new/page.tsx` and `src/components/forms/template-forms.tsx`: "Who fills it in?" gains "Interviewer".
- Test: `tests/forms/fields.test.ts`, `tests/db/evaluation-forms.test.ts`, `tests/db/form-templates-service.test.ts`

**Produces (SQL, each a verbatim copy of the live definition plus a branch):**
- `form_lock`, `app_form_create_template` and `form_check_settings` accept `INTERVIEW_EVALUATION` in the RECRUITMENT family. `INITIAL_APPLICATION` stays refused (D15).
- `form_check_publish` and `app_form_save_fields`: an evaluation form refuses FILE_UPLOAD, RESUME_UPLOAD, AMOUNT and voucher roles (`form_field_not_allowed`), and sensitive labels (`form_sensitive_question`). It allows RATING.
- Screening templates can't be attached to interviews (Task 1 trigger), and evaluation templates can't be sent as candidate links: `app_rform_send` already requires a screening purpose. A test proves it.

- [ ] **Step 1: Write the failing tests:**
  - `"HR builds and publishes an evaluation form with ratings and yes/no"`;
  - `"an evaluation form refuses file, résumé, amount and sensitive questions, in the database even when the app is bypassed"`;
  - `"an evaluation template cannot be sent as a candidate link"`;
  - `"initial-application templates stay refused"`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Write the migration and the TS changes.** Ask, then apply. Re-run with `tests/db/form-builder.test.ts`, `tests/db/internal-forms.test.ts`, `tests/db/screening-forms.test.ts` and `tests/db/vouchers*.test.ts`.

### Task 3: Feedback writes move into functions, with one submit
**Files:**
- Create: `prisma/migrations/20261205010200_feedback_functions/migration.sql`
- Modify:
  - `src/lib/interviews/interviews.ts`: `saveFeedback` calls the functions and keeps its signature, adding `evaluation?: Record<string, unknown>`. `getInterview` returns the evaluation fields, my draft, and visible colleagues' answers. `scheduleInterview` and `updateInterview` take `evaluationTemplateId`.
  - `src/lib/interviews/rules.ts` (parse `evaluationTemplateId`) and `tests/db/security-hardening.test.ts` (definer list).
- Test: `tests/db/interviews.test.ts` (all existing feedback tests stay and must pass unchanged in meaning), `tests/db/evaluation-forms.test.ts`, `tests/db/evaluation-races.test.ts` (new, two connections)

**Produces:**
- **`app_save_feedback_draft(p_interview UUID, p_feedback JSONB, p_evaluation JSONB) RETURNS void`:**
  - `feedback:submit`; the caller is a participant (`participant_not_found` otherwise); the lock order of the Global Constraints.
  - Refusals: `feedback_not_open`, `candidate_removed`, `feedback_submitted`.
  - Upserts the feedback columns from `p_feedback` (ratings, texts, recommendation; existing CHECKs apply).
  - `evaluation_draft` takes `p_evaluation`: any shape within the size cap, keys limited to the pinned version's field keys. It must be NULL when the interview has no evaluation form.
- **`app_submit_feedback(p_interview UUID, p_feedback JSONB, p_evaluation JSONB) RETURNS UUID`** (no notice version from the app: it copies the interview's `evaluation_notice_version`, per R6) (the evaluation submission id, or NULL when the interview has no evaluation form). It works as the draft save, then, in the same transaction:
  - checks `p_evaluation` against the pinned version with `rform_check_answers` (no file fields can occur, per R2), and refuses with `form_answer_invalid` without changing anything;
  - writes the `form_submissions` row (`interview_participant_id`, `submitted_by_user_id`, `version_id`, `notice_version`) and one `form_answers` row per answered field;
  - sets `submitted_at` and clears `evaluation_draft`;
  - writes the `feedback.submitted` audit line.
- **Grants:** REVOKE INSERT, UPDATE ON `interview_feedback` FROM `hr_runtime`. DROP POLICY `interviewer_writes_own` and `interviewer_edits_own_draft`. `guard_interview_feedback` stays: it still guards any direct write by `hr_runtime`, should a grant ever come back.

- [ ] **Step 1: Write the failing tests:**
  - `"the app account can no longer insert or update interview_feedback"`;
  - `"draft then submit: feedback and evaluation are submitted together and locked"`;
  - `"an invalid evaluation refuses the whole submit; the feedback stays a draft"`;
  - `"a colleague's draft evaluation is never readable; their submitted one is, after I submit"` (Review Focus 1);
  - `"only participants write, only once started, never after cancel or no-show, never for a removed candidate"`;
  - `"an interview without an evaluation form works as before"`;
  - `"no answer text in audit_logs"`;
  - `"an evaluation keeps the interview's notice version, not the one current at submit"` (R6);
  - `"a colleague with feedback:read, and a Super Admin who is not a participant, cannot read my draft or its evaluation_draft"`;
  - `"an oversized or non-object draft is refused by the database"`;
  - in `evaluation-races.test.ts`, each pair also started in the other order, and never 40P01:
    - `"two submits from two windows: one wins, the other is told it is submitted; one submission"`;
    - `"two first drafts at once: no unique-key error"` (R3);
    - `"a submit against an interview cancel: the submit finishes first, or is refused as not open"`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Write the migration and the service changes.** Ask, then apply. Re-run `tests/db/interviews.test.ts` in full.

### Task 4: Removal clears evaluation drafts
**Files:**
- Create:
  - `prisma/migrations/20261205010300_evaluation_removal/migration.sql`;
  - `tests/db/fixtures/remove-candidate-core-live-step5.sql`, the live definition captured before this migration.
- Modify: `tests/db/screening-removal.test.ts` (the diff test strips both blocks)
- Test: `tests/db/evaluation-removal.test.ts` (new), `tests/db/evaluation-races.test.ts`

**Produces:** `app_remove_candidate_core` as a verbatim copy, plus one block after the screening block. The block sets `interview_feedback.evaluation_draft = NULL` for the candidate's applications in this organisation.

- [ ] **Step 1: Write the failing tests:**
  - `"removal keeps RATING and YES_NO evaluation values and clears every other type"`;
  - `"removal clears evaluation drafts"`;
  - `"the same for removal by the retention job"`;
  - `"the removal core is the live definition plus the new block"`;
  - with the removal held open at its first lock, against a draft save and against a submit, each started in both orders: the writer finishes first and its values are then cleared, or it is refused as removed; never 40P01 (Review Focus 3).
- [ ] **Step 2: Capture the fixture, then run and confirm the tests fail.**
- [ ] **Step 3: Write the migration.** Ask, then apply. Re-run with `tests/db/retention-and-limits.test.ts` and `tests/db/screening-removal.test.ts`.

### Task 5: Screens and the notice
**Files:**
- Modify:
  - `src/components/interviews/schedule-form.tsx` and `src/app/(app)/interviews/new/page.tsx`, plus the edit page: an optional "Evaluation form" select listing published evaluation templates (`form:read`);
  - `src/components/interviews/interview-controls.tsx`: the feedback form renders the evaluation fields below the fixed feedback (reusing `form-renderer.tsx`), and one Save draft and one Submit;
  - `src/app/(app)/interviews/[interviewId]/page.tsx`: colleagues' submitted evaluations under their feedback;
  - `src/app/(app)/interviews/actions.ts`;
  - `src/lib/recruitment/privacy-rules.ts` (`2026-12-2`) and `src/app/careers/[orgSlug]/privacy/page.tsx` (the R5 wording: candidate-facing only, nothing about the interviewers). The report notes that the wording needs review before any production release, and that an employee notice is an open item.
- Test: `tests/interviews/rules.test.ts`, plus the browser check.

- [ ] **Step 1:** Parsing tests for the evaluation template id and the evaluation answers in the action. Confirm they fail, then implement.
- [ ] **Step 2: Browser check on the test site (port 3001):**
  - the HR Manager builds "Interview evaluation" (a rating, a yes/no, a short text) and publishes it;
  - a file field is refused;
  - they schedule an interview with two interviewers and the form;
  - after the start, interviewer A saves a draft, then submits;
  - interviewer B sees nothing of A's until B submits, then sees both;
  - a submitted form can't be changed;
  - no server or console errors.

### Task 6: Whole-step check and hand-back
- [ ] Run the full `npm test` twice, plus `npx tsc --noEmit`, `npm run lint` and an empty `prisma migrate diff`.
- [ ] Run a fresh read-only review (cafeos-reviewer) against this plan and the spec. Fix each Critical and Important finding with a test that fails first.
- [ ] Update the hand-over report (§0, §2, §7) and the memory file `form-builder-milestone.md`. The release scripts need the 4 new migrations; `hr_maintenance` stays at 10 functions.
- [ ] Check Codex's activity (`git reflog`, `git status`, `~/.codex/sessions/`), then ask the owner before any commit, push or PR.
