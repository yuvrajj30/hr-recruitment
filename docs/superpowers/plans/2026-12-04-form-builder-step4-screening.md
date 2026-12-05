# Form Builder, step 4: candidate screening forms (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HR builds a screening form, sends a candidate a private link from the application page, and the candidate fills it in, with photos or PDFs, without an account. HR reads the answers on the application. When the application closes, the link stops working. When the candidate is removed, only the yes/no answers survive, anonymised (§5.5, confirmed by the owner 4 Dec 2026).

**Architecture:**
- The builder gains the RECRUITMENT family for three candidate-filled purposes: `TECHNICAL_SCREENING`, `HR_SCREENING` and `ADDITIONAL_INFORMATION`. `INITIAL_APPLICATION` stays refused (D15), and so does `INTERVIEW_EVALUATION` (step 5).
- Records stay in the existing `form_assignments`, `form_submissions` and `form_answers` tables. These gain:
  - pinned versions, composite FKs and an immutability trigger;
  - policies that replace `hr_same_org`;
  - a staged-upload table and a rate-limit table.
- A new database mode, `candidate_form`, has no table policy anywhere. The page `/f/<token>` passes the raw token in `app.form_token`, and three definer functions do everything: `app_rform_open`, `app_rform_upload` and `app_rform_submit`.
- Closing an application cancels its links, through a trigger on `applications`, because stage moves are direct DML today.
- `app_remove_candidate_core` is extended: a verbatim copy plus one block. Housekeeping gets a recruitment step.

**Tech Stack:** Next.js 16 App Router, Prisma 7 with PostgreSQL row-level security, pure parsers, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-form-builder-design.md`. This plan covers §10 step 4:
- §5.1 (screening rows only);
- §5.2;
- §5.4 (screening rows);
- §5.5;
- §5.6 (all paths except evaluation);
- §7 and §8 for recruitment;
- §9;
- D6, D7, D13 and D15;
- the §11 tests that apply.

Evaluation forms, `draft_answers` and the `filler` column wait for step 5 (Ruling R1).

## Global Constraints
- **Branch `milestone-6-step4`, cut from `31c8a11`, in this worktree. Test database only** (`hr_recruitment_test`, migrated with the scratchpad `migrate-test.mjs`, which refuses any database not ending in `_test`).
  - No real DB, and no commit or push without the owner's OK.
  - Applied migrations are never edited; new migrations are named `20261204000N00_screening_*`.
- **Authorisation by permission key only**, in the app and in SQL:
  - `form:manage`: build;
  - `form:read`: see templates and answers;
  - `form:assign`: send and cancel links;
  - `document:read`: download the files, through the existing `/api/documents`.

  No new keys. Recruiter scoping (`applicationScope`) is checked in the app before every read and send, as for documents.
- **Definer function rules, the same as Steps 2 and 3:**
  - fixed `search_path`; `REVOKE … FROM PUBLIC`; EXECUTE for `hr_runtime` on `app_*` entry points only;
  - the organisation and user come from the session; a foreign or missing id gives `not_found`.
  - Every `CREATE OR REPLACE` of an existing function is a verbatim copy of its **live** definition (`pg_get_functiondef` on the test DB) plus the described branch. Its header comment names the migration it copies.
- **Lock order (§5.6), exact:**
  - removal: `organization_candidates` FOR UPDATE first;
  - candidate upload and submit: `organization_candidates` FOR SHARE → application FOR SHARE → assignment FOR UPDATE;
  - closing an application: the application row (held by the UPDATE) → its assignments;
  - HR cancels a link: application FOR SHARE → assignment FOR UPDATE.

  Every writer re-checks "candidate not removed" after its locks. No file I/O happens while locks are held.
- **Links:**
  - the token is 32 random bytes, base64url (43 characters); the database stores only its SHA-256 hex;
  - expiry is 1–30 days, default 7 (D7);
  - single use;
  - an expired link counts as expired at read time (`token_expires_at <= now()`), and housekeeping later sets `EXPIRED`;
  - the token hash is erased once a link ends (submitted, cancelled or expired).
- **Files (§8, D7, D11):**
  - photos (JPEG, PNG, WebP, HEIC) and PDF, detected by magic bytes (`checkEvidence`);
  - 5 MB per file; at most `maxFiles` (≤ 3) per field; 15 MB per link;
  - one file per request; storage folder `screening/`.
  - On submit they become `candidate_documents` of kind `ADDITIONAL`, with the application set and `original_name` = the safe name.
- **Rate limits (in SQL, `form_link_rate_events`, HMAC'd keys as `applyRateKeys`).** Over the limit, the function returns `rate_limited` and nothing is counted.

  | Action | Per address, per 10 minutes | Per link, per hour |
  |---|---|---|
  | open | 30 | 60 |
  | upload | 20 | 20 |
  | submit | 5 | 5 |

  When the address is unknown, all such visitors share one bucket with 5× the per-address numbers.
- **Candidate-filled templates (D6, §4.3):**
  - no `RATING`, `RESUME_UPLOAD` or `AMOUNT` field (Ruling R2);
  - no voucher roles;
  - no sensitive question. A label, description or option label matching `SENSITIVE_TERMS` is refused, in the app and in SQL, at save and at publish.
- **`SENSITIVE_TERMS`:** case-insensitive whole-word matches of: `date of birth`, `birth date`, `birthdate`, `dob`, `aadhaar`, `aadhar`, `pan card`, `pan number`, `passport`, `voter id`, `identity number`, `id number`, `national id`, `health`, `medical`, `illness`, `disease`, `disability`, `pregnant`, `pregnancy`.
- **Privacy notice:** `PRIVACY_NOTICE_VERSION` becomes `"2026-12-1"`. The careers privacy page adds screening forms, their answers and files, who sees them (HR only), and the same retention and removal promise. Each assignment and submission stores the notice version. **The new wording needs the owner's or a legal review before release; say so in the report.**
- **Text never leaves the database in logs:** audit lines, history and server logs carry ids, counts and statuses only.

## Rulings made while planning
- **R1.** Evaluation columns (`filler`, `interview_participant_id`, `draft_answers`) and the evaluation policies come with step 5, which owns them. Every step 4 row is candidate-filled.
- **R2.** `AMOUNT` is refused on candidate forms, as well as RATING and RESUME_UPLOAD. A candidate has no money to claim, and a kept value must not be a number about the person. Since RATING cannot appear on a candidate form, the only screening values kept after removal are `YES_NO`.
- **R3.** A FILE_UPLOAD answer is stored as one `form_answers` row per file, with a new `file_index` (0–2). The table has a single `document_id`. Uniqueness is `(submission_id, field_key, file_index)`, which stays true after removal clears `document_id`.
- **R4.** Recruitment answers are checked by a new `rform_check_answers(p_fields, p_answers, p_assignment)`, a copy of `iform_check_answers` whose file check reads `form_upload_stage`. A DB test runs one table of answers through both, so they cannot drift.
- **R5.** Closing an application cancels its links through an `AFTER UPDATE OF stage` trigger on `applications` (SECURITY DEFINER). `moveApplicationStage` is direct DML, and a trigger cannot be skipped by a future caller.
- **R6.** Disk orphans: only the new `screening/` folder is swept, which cannot touch résumés or other documents. A file there older than 24 hours is deleted when no `form_upload_stage` or `candidate_documents` row names it.
- **R7.** JOINED counts as closed for links, alongside the three removable stages: the person is hired, and their data now belongs to the employee record.

## Review Focus
1. **The candidate submits from two tabs at once, or double-clicks.** One submission; the other gets "already submitted"; no duplicate documents. *(Task 4: two connections.)*
2. **The candidate uploads, then HR rejects the application before the submit.** The submit is refused as closed; HR never sees the staged file; housekeeping deletes it after 24 hours. *(Tasks 4 and 5.)*
3. **HR republishes (v2) or archives the template after sending the link.** The candidate still sees and fills v1; the answers are checked against v1. *(Task 4.)*
4. **A token that is wrong:** a wrong character, another organisation's token, a used, cancelled or expired one, or junk of the wrong length. Each shows "not available", "expired" or "already submitted", is counted against the address limit, and reveals no organisation or job. *(Tasks 4 and 6.)*
5. **A file that lies about its type** (an `.exe` renamed `.pdf`), one over 5 MB, a 4th file for a field, or a total over 15 MB. Refused, and nothing stays on disk. *(Task 6.)*

---

### Task 1: Pure screening rules and the notice version

**Files:**
- Modify: `src/lib/forms/fields.ts`, `src/lib/recruitment/privacy-rules.ts`
- Create: `src/lib/forms/screening-rules.ts`
- Test: `tests/forms/screening-rules.test.ts`, `tests/forms/fields.test.ts`

**Interfaces:**
- Produces, in `src/lib/forms/fields.ts`:
  - `RECRUITMENT_PURPOSES = ["TECHNICAL_SCREENING", "HR_SCREENING", "ADDITIONAL_INFORMATION"] as const` and `RecruitmentPurpose`;
  - labels in `PURPOSE_LABELS`, now `Record<InternalPurpose | RecruitmentPurpose, string>`;
  - `parseTemplateInput` accepts `family`; a recruitment template has `starter`, `subject` and `review` set to null;
  - `publishProblems(fields, purpose, publishedTypes, review?)` adds, for recruitment purposes, the candidate-form rules of the Global Constraints, with messages.
- Produces, in `src/lib/forms/screening-rules.ts`:
  - `SENSITIVE_TERMS: readonly string[]`;
  - `sensitiveProblem(field: FieldDef): string | null`: "Candidate forms can't ask about date of birth, identity numbers or health.";
  - `LINK_DAYS = { min: 1, max: 30, default: 7 }`;
  - `LINK_LIMITS`, the rate-limit table;
  - `newLinkToken(): { token: string; hash: string }`;
  - `hashLinkToken(token: string): string | null` (null unless `/^[A-Za-z0-9_-]{43}$/`);
  - `linkState(a: { status; tokenExpiresAt: Date }, now: Date): "open" | "expired" | "submitted" | "cancelled"`.
- `PRIVACY_NOTICE_VERSION = "2026-12-1"`.

- [ ] **Step 1: Write the failing tests:**
  - `"refuses rating, résumé, amount and voucher roles on candidate forms"`;
  - `"finds sensitive questions by whole word in labels, descriptions and options"`: "Date of birth", "Aadhaar no." and "Any health issues?" are refused; "Passport-size photo" is refused (accepted cost); "Update your address" and "Shealth" are allowed;
  - `"a link token is 43 base64url characters and hashes to sha256 hex; a bad token hashes to null"`;
  - `"link state: open, expired at exactly the expiry time, submitted, cancelled"`;
  - `"recruitment templates parse with no starter, subject or review"`.
- [ ] **Step 2: Run `npx vitest run tests/forms` and confirm the new tests fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npx vitest run tests/forms tests/recruitment` and confirm they pass.** Tests that pinned `"2026-11-2"` are updated to the constant.
- [ ] **Step 5: Commit** "Screening forms: pure rules (candidate form checks, sensitive questions, links)".

### Task 2: Tables, trigger, policies and grants

**Files:**
- Create: `prisma/migrations/20261204000000_screening_tables/migration.sql`
- Modify: `prisma/schema.prisma` (exact models from `prisma db pull --print`; `migrate diff` must be empty), `prisma/sql/m1-02-runtime-privileges.sql` (repeat the revokes)
- Test: `tests/db/screening-forms.test.ts` (new; set up like `tests/db/internal-forms.test.ts`)

**Interfaces:**
- Produces:
  - **`form_assignments`** gains:
    - `version_id UUID NOT NULL`;
    - `token_expires_at TIMESTAMPTZ NOT NULL`;
    - `notice_version TEXT NOT NULL`;
    - `cancelled_at`, `cancelled_by_id`;
    - unique `(organization_id, application_id, template_id, id)`;
    - FK `(organization_id, template_id, version_id)` → `form_template_versions (organization_id, template_id, id)`.

    CHECK: status PENDING ⇒ `access_token_hash ~ '^[0-9a-f]{64}$'`; status SUBMITTED, CANCELLED or EXPIRED ⇒ the hash may be NULL. The table holds no rows today; the migration asserts that first.
  - **`form_submissions`** gains `version_id UUID NOT NULL` and `notice_version TEXT NOT NULL`.
    - Composite FK `(organization_id, application_id, template_id, assignment_id)` → the assignment's unique key; FK to the version, including the template.
    - `assignment_id` becomes NOT NULL and UNIQUE (screening only).
  - **`form_answers`** gains `version_id UUID NOT NULL` and `file_index SMALLINT NOT NULL DEFAULT 0 CHECK (file_index BETWEEN 0 AND 2)`, with unique `(submission_id, field_key, file_index)`.
  - **`form_upload_stage`** (new):
    - columns: `id`, `organization_id`, `assignment_id`, `field_key`, `storage_key` (unique, `^screening/`), `safe_name`, `mime_type`, `size_bytes` (1..5242880), `sha256` (64 hex), `created_at`;
    - composite FK to the assignment, ON DELETE CASCADE;
    - RLS on, no policy, no grant.
  - **`form_link_rate_events`** (new): `bucket` (`address`, `unknown_address`, `link`), `action` (`open`, `upload`, `submit`), `key_hash`, `created_at`. RLS on, no policy, no grant.
  - **Trigger `block_screening_changes`** on `form_submissions` and `form_answers`:
    - no UPDATE, except clearing `form_answers.value` and/or `document_id` to NULL with every other column unchanged;
    - no DELETE except by cascade (`pg_trigger_depth() > 1`, as `block_internal_form_changes`);
    - no TRUNCATE.
  - **Policies.** Drop `hr_same_org` on the three tables. Create `screening_read` FOR SELECT: same organisation, `app_has_permission('form:read')`, and the application's `organization_candidates.removed_at IS NULL`. Answers and submissions reach it through their assignment.
  - **Grants:** `hr_runtime` keeps SELECT only on the three tables, and gets nothing on the two new tables.

- [ ] **Step 1: Write the failing tests:**
  - `"gives the app account SELECT only on screening tables, and nothing on the stage and rate tables"`;
  - `"keeps submitted screening answers unchangeable except clearing values and files, even for the owner"`;
  - `"shows screening rows to form:read holders of the organisation only, never to employees or another organisation"`;
  - `"hides every screening row once the candidate is removed"` (owner sets `removed_at`);
  - `"refuses an assignment whose version belongs to another template"`.
- [ ] **Step 2: Run `npx vitest run tests/db/screening-forms.test.ts` and confirm it fails.**
- [ ] **Step 3: Write the migration, the models and the m1-02 lines.**
- [ ] **Step 4: Apply with `node <scratchpad>/migrate-test.mjs deploy`, run `npx prisma generate`, check `migrate diff` is empty, and re-run. It should pass.**
- [ ] **Step 5: Commit.**

### Task 3: The builder takes screening templates

**Files:**
- Create: `prisma/migrations/20261204000100_screening_builder/migration.sql`
- Modify: `src/lib/forms/templates.ts`, `src/lib/forms/messages.ts`, `src/app/(app)/forms/new/page.tsx`, `src/app/(app)/forms/page.tsx`, `src/components/forms/template-forms.tsx`
- Test: `tests/db/screening-forms.test.ts`, `tests/db/form-templates-service.test.ts`

**Interfaces:**
- Produces (SQL, `CREATE OR REPLACE` verbatim plus a branch):
  - `form_lock`: allows a RECRUITMENT template whose purpose is one of the three screening purposes. Any other recruitment purpose stays `form_family_not_available`.
  - `app_form_create_template`: accepts `p_family = 'RECRUITMENT'` with a screening purpose and NULL settings.
  - `form_check_settings`: a recruitment purpose needs all three settings NULL.
  - `form_check_publish` (copy of its definition in `20261203000000`): for RECRUITMENT, refuses RATING, RESUME_UPLOAD and AMOUNT fields (`form_field_not_allowed`) and sensitive labels (`form_sensitive_question`).
  - `app_form_save_fields`: refuses sensitive labels on RECRUITMENT templates at save.
  - new helper `form_is_sensitive(p TEXT) RETURNS BOOLEAN`, with the same terms as `SENSITIVE_TERMS` (regex `\m…\M`, case-insensitive).
- Produces (TS): `listTemplates` and `getTemplate` cover both families, and list items carry `family`. `createTemplate` takes `family`. New-form page: "Who fills it in?", with Staff (internal) or Candidate (screening), then the purpose.

- [ ] **Step 1: Write the failing tests:**
  - `"HR builds, saves and publishes a screening form"`;
  - `"refuses initial-application and interview-evaluation templates for now"`;
  - `"refuses rating, résumé, amount and sensitive questions on a screening form, in the database even when the app is bypassed"`;
  - `"the database and SENSITIVE_TERMS agree"`: every sample label of Task 1 gives the same answer from `form_is_sensitive` and `sensitiveProblem`;
  - `"internal templates behave as before"`, by re-running `tests/db/form-builder.test.ts`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Write the migration and the service and screen changes.**
- [ ] **Step 4: Apply, and re-run with `tests/db/form-builder.test.ts`, `tests/db/internal-forms.test.ts` and `tests/db/vouchers*.test.ts`.**
- [ ] **Step 5: Commit.**

### Task 4: Links: send, cancel, close, open, upload, submit

**Files:**
- Create: `prisma/migrations/20261204000200_screening_links/migration.sql`
- Modify: `tests/db/security-hardening.test.ts` (definer list)
- Test: `tests/db/screening-forms.test.ts`, `tests/db/screening-races.test.ts` (two connections)

**Interfaces:**
- Produces (staff mode):
  - `app_rform_send(p_application UUID, p_template UUID, p_token_hash TEXT, p_days INTEGER, p_notice_version TEXT) RETURNS UUID`:
    - `form:assign`;
    - a PUBLISHED screening template, pinned to `current_version_id`;
    - the application is open (stage not REJECTED, WITHDRAWN, OFFER_DECLINED or JOINED; Ruling R7) and its candidate not removed;
    - locks the application FOR SHARE;
    - days 1–30;
    - writes an audit line.
  - `app_rform_cancel(p_assignment UUID) RETURNS void`: `form:assign`; application FOR SHARE → assignment FOR UPDATE; only PENDING; erases the hash.
  - Trigger `cancel_screening_links` AFTER UPDATE OF `stage` ON `applications`: entering REJECTED, WITHDRAWN, OFFER_DECLINED or JOINED cancels PENDING links and erases their hashes.
- Produces (`candidate_form` mode; the token comes from `current_setting('app.form_token')`; no organisation setting is read):
  - `app_rform_open(p_address_hash TEXT) RETURNS TABLE (state TEXT, organization_name TEXT, job_title TEXT, form_title TEXT, fields JSONB, privacy_path TEXT, staged JSONB)`:
    - `state` is `open`, `expired`, `submitted`, `unavailable` or `rate_limited`;
    - every column but `state` is NULL unless the state is `open`;
    - `staged` lists this link's staged files (id, field key, safe name, size).
  - `app_rform_upload(p_address_hash TEXT, p_field_key TEXT, p_storage_key TEXT, p_safe_name TEXT, p_mime TEXT, p_size INTEGER, p_sha256 TEXT) RETURNS UUID`:
    - lock order of §5.6;
    - the field is a FILE_UPLOAD of the pinned version whose `kinds` allow the mime;
    - per-field `maxFiles` and 15 MB per link, counted in SQL.
  - `app_rform_unstage(p_address_hash TEXT, p_stage_id UUID) RETURNS TEXT` (storage key): the candidate removes a staged file before submitting.
  - `app_rform_submit(p_address_hash TEXT, p_answers JSONB) RETURNS TABLE (leftover_keys TEXT[])`: the eight steps of §5.2.5 in that order.
    - FILE_UPLOAD answers are arrays of stage ids, turned into `candidate_documents` (`ADDITIONAL`) and one answer row per file (R3).
    - Unused staged files of the link are deleted, and their storage keys returned as `leftover_keys`, so the app removes them from disk.
    - Writes an audit line with counts only.
  - Helper `rform_check_answers(p_fields JSONB, p_answers JSONB, p_assignment UUID)` (R4), not granted.
  - Refusal codes: `form_link_unavailable`, `form_link_expired`, `form_link_used`, `application_closed`, `candidate_removed`, `rate_limited`, `form_answer_invalid`, `form_file_limit`, `form_file_kind`.
- `app_mode()` is unchanged: `candidate_form` is just a value of `app.mode`. Existing policies already require 'staff' or 'public_apply', so the new mode sees no table. A test proves it.

- [ ] **Step 1: Write the failing tests:**
  - `"HR sends a link; the candidate opens, uploads and submits; HR reads the answers and the file is a candidate document of the application"`;
  - `"the candidate_form mode reads no table at all"` (select from every public table, each returns 0 rows or is refused);
  - `"a link works for its own assignment only, and returns nothing about another"`;
  - `"expired, used, cancelled and malformed tokens"` (Review Focus 4);
  - `"rate limits per address and per link; an unknown address shares a bucket"`;
  - `"upload limits: kinds, 3 per field, 15 MB per link"`;
  - `"a republished or archived template: the link keeps its version"` (Review Focus 3);
  - `"rejecting the application cancels its links; a submit after that is refused as closed"` (Review Focus 2);
  - `"HR cancels a link; send needs form:assign and an open application; employees can do neither"`;
  - `"rform_check_answers and iform_check_answers agree on a shared answer table"` (R4);
  - in `screening-races.test.ts`:
    - `"two submits of one link at once: one wins, the other is told it is used"` (Review Focus 1);
    - `"closing an application against a submit: the submit finishes first or is refused as closed; no deadlock"`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Apply, and re-run with `tests/db/security-hardening.test.ts`.**
- [ ] **Step 5: Commit.**

### Task 5: Removal, retention and housekeeping

**Files:**
- Create:
  - `prisma/migrations/20261204000300_screening_removal/migration.sql`;
  - `tests/db/fixtures/remove-candidate-core-live.sql` (the live definition from the test DB before this migration, taken with `pg_get_functiondef`).
- Modify: `src/lib/forms/housekeeping.ts`, `src/lib/recruitment/storage.ts` (`newStorageKey` folder `"screening"`; `FileStorage.listOlder(folder: string, before: Date): Promise<string[]>`)
- Test: `tests/db/screening-removal.test.ts`, `tests/db/screening-races.test.ts`, `tests/recruitment/storage.test.ts`

**Interfaces:**
- Produces:
  - **`app_remove_candidate_core`**: a verbatim copy plus one block after the existing statements. For the candidate's applications in this organisation, the block:
    - cancels PENDING links and erases all token hashes;
    - deletes staged rows, adding their keys to `v_keys`;
    - sets `form_answers.value = NULL` except where `field_type = 'YES_NO'` (RATING kept too, for step 5);
    - sets `document_id = NULL` on every answer.

    Form documents are candidate documents and are already in `v_keys` through the existing statements.
  - **`app_rform_housekeeping() RETURNS TABLE (storage_key TEXT)`**, as `hr_maintenance` (mode `maintenance`) only:
    - PENDING links past expiry become EXPIRED with the hash erased;
    - staged rows older than 24 hours are deleted and their keys returned;
    - rate events older than 1 hour are deleted.
  - **`app_rform_keys_in_use(p_keys TEXT[]) RETURNS TEXT[]`** (maintenance only), for the R6 disk sweep.
  - `hr_maintenance` gets EXECUTE on both, making 10 functions.
  - **`runFormHousekeeping`** also runs the recruitment step and the `screening/` sweep. It returns `{ filesRemoved: number }`, now counting both steps, or null when neither function exists.

- [ ] **Step 1: Write the failing tests:**
  - `"removal keeps yes/no answers and clears every other type, and every file link"`, with one answer of each allowed type;
  - `"the same for removal by the retention job, and for a detached profile"`;
  - `"removal cancels open links and deletes staged uploads"`;
  - `"kept values are unreadable through every policy after removal"`;
  - `"the removal core is the live definition plus the new block"` (strip the block and compare with the fixture, whitespace-normalised);
  - `"housekeeping expires old links, deletes day-old staged uploads and is refused outside maintenance"`;
  - `"hr_maintenance runs exactly its 10 functions"` (update the existing count test);
  - in `screening-races.test.ts`, with the removal held open at its first lock, against an upload and against a submit, each started in both orders: the writer finishes first and its values are then cleared per §5.5, or it is refused as removed; never 40P01;
  - `"listOlder finds only files in that folder older than the cutoff"`.
- [ ] **Step 2: Capture the fixture from the test DB, then run the tests and confirm they fail.**
- [ ] **Step 3: Write the migration and the TS changes.**
- [ ] **Step 4: Apply, and re-run with `tests/db/retention-and-limits.test.ts`.**
- [ ] **Step 5: Commit.**

### Task 6: Services and the candidate-form database context

**Files:**
- Create: `src/lib/forms/screening.ts` (staff), `src/lib/forms/candidate-link.ts` (anonymous)
- Modify:
  - `src/lib/db-context.ts`: `DbContext` gains `{ mode: "candidate_form"; formToken: string }`, and `candidateFormDb(db, token)` sets `app.mode` and `app.form_token` only;
  - `src/lib/forms/messages.ts`: every new code;
  - `src/lib/recruitment/applications.ts`: `getApplication` returns nothing new; the screening panel loads separately.
- Test: `tests/db/screening-service.test.ts` (includes the `candidateFormDb` context)

**Interfaces:**
- Produces, in `src/lib/forms/screening.ts`:
  - `sendScreeningForm(deps, ctx, input: { applicationId: string; templateId: string; days: number }): Promise<{ assignmentId: string; link: string }>`: checks `applicationScope`, creates the token with `newLinkToken`, and returns `${APP_ORIGIN}/f/${token}` once. The token is never stored or logged.
  - `cancelScreeningLink(deps, ctx, assignmentId: string): Promise<void>`;
  - `applicationScreening(db, ctx, applicationId: string): Promise<ScreeningItem[]>`, where `ScreeningItem = { assignmentId, title, version, state, sentAt, expiresAt, submittedAt, answers: { key, label, type, value, documentId }[] | null }`;
  - `screeningTemplates(db, ctx): Promise<{ id: string; title: string }[]>` (published screening templates).
- Produces, in `src/lib/forms/candidate-link.ts`:
  - `openLink(deps, token, ipAddress): Promise<LinkView>`. `LinkView` is `{ state: "open"; …fields } | { state: "expired" | "submitted" | "unavailable" | "rate_limited" }`, with the address hashed by HMAC with the auth secret.
  - `uploadToLink(deps, token, ipAddress, fieldKey, file: Upload): Promise<string>`: `checkEvidence` first, then the store, then the function. On any refusal, the stored file is removed again.
  - `unstageFromLink(deps, token, ipAddress, stageId): Promise<void>`;
  - `submitLink(deps, token, ipAddress, answers): Promise<SubmitResult>`: `validateAnswers` first, for per-question messages; removes leftover keys afterwards.

- [ ] **Step 1: Write the failing tests:**
  - `"sendScreeningForm returns a link once; the database holds only its hash"`;
  - `"a recruiter limited to assigned applications cannot send or read for others"`;
  - `"an upload refused by the database leaves no file on disk"`, including the Review Focus 5 cases: a renamed `.exe`, a 5 MB + 1 byte file, a 4th file, and over 15 MB;
  - `"submitLink gives per-question messages before the database is asked"`;
  - `"no answer text in audit_logs after a full send-open-upload-submit"`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them, plus `npx tsc --noEmit` and `npm run lint`. All should pass.**
- [ ] **Step 5: Commit.**

### Task 7: Screens

**Files:**
- Create:
  - `src/app/f/[token]/page.tsx`: the candidate page (organisation, job, form, notice link, renderer, uploads, trap field, signed time stamp via `issueFormToken(secret, "form:" + hash, now)`), plus pages for expired, submitted and unavailable;
  - `src/app/f/[token]/actions.ts`: `uploadAction`, `unstageAction`, `submitAction`, all reading the client address as `src/app/careers/actions.ts` does;
  - `src/components/forms/candidate-form.tsx`;
  - `src/components/recruitment/screening-panel.tsx`: send (template, days), the link shown once with a copy button, the list with states, cancel, and answers with file links to `/api/documents/[id]`.
- Modify:
  - `src/lib/auth/proxy-gate.ts`: `/f/` is public, as the whole first folder;
  - `next.config.ts`: a `/f/:path*` header entry after the global one, with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`;
  - `src/app/(app)/recruitment/applications/[applicationId]/page.tsx`: the screening panel (`form:read`; send and cancel with `form:assign`);
  - `src/app/careers/[orgSlug]/privacy/page.tsx`: the new notice wording;
  - `src/components/forms/form-renderer.tsx`: export what the candidate form reuses; no behaviour change for staff.
- Test: `tests/auth/proxy-gate.test.ts`, `tests/security/headers.test.ts`, and the browser check.

- [ ] **Step 1: Write the failing tests:**
  - `"/f/<token> is public; /fx and /forms stay protected"`;
  - `"the form link pages send no-referrer and no-store"`.
- [ ] **Step 2: Build the pages, actions and components.** The candidate page renders with `metadata.robots` noindex and `referrer: "no-referrer"`, as `/invite` does.
- [ ] **Step 3: Run `npx vitest run`, `npx tsc --noEmit` and `npm run lint`. All should pass.**
- [ ] **Step 4: Browser check on the test site (port 3001):**
  - the HR Manager builds "HR screening" (yes/no "Do you have a work permit?", short text, a PDF upload) and publishes it;
  - adding "Date of birth" is refused;
  - on an open application, HR sends it and copies the link;
  - in a fresh tab without a session, the link shows the form and the notice link; the candidate uploads a PDF and submits;
  - opening the link again says it was already submitted;
  - HR sees the answers and downloads the file;
  - HR sends another link, then rejects the application; that link now says it is not available;
  - no server or console errors from the new code.
- [ ] **Step 5: Commit.**

### Task 8: Whole-step check

- [ ] **Step 1:** Run the full suite twice, plus `npx tsc --noEmit`, `npm run lint` and `migrate diff` (empty).
- [ ] **Step 2:** Run a fresh review of the whole step against this plan and the spec, focusing on:
  - the token context;
  - removal and lock order;
  - the verbatim copies;
  - file handling;
  - the anti-goals in §1.

  Fix the confirmed important findings, each with a failing-then-passing test.
- [ ] **Step 3:** Report to the owner:
  - results, rulings and deferred minors;
  - that the new privacy wording needs their or a legal review before release;
  - that the release scripts need the 4 migrations and the 10 maintenance functions;
  - the commit question.
