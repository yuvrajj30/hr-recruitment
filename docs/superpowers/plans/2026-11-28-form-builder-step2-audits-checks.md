# Form Builder, step 2 part 2: outlet audits and supervision checks (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HR assigns a published outlet audit, supervision check or general form to an employee. The employee fills it in from "My forms", with photos and PDFs, saves drafts and submits it. HR then reviews it, or asks for changes and gets a new revision. Every record is numbered (`AUD-2026-0001`), append-only and visible only to the people who should see it.

**Architecture:**
- New internal-family tables: `internal_form_assignments`, `internal_form_submissions`, `internal_form_revisions`, `internal_form_files`, `internal_form_events` and `form_counters`. The app account can only SELECT them. Every change goes through `app_iform_*` SECURITY DEFINER functions, which check `form:review` or `self:form` in SQL and write the event history themselves.
- Answers are checked twice:
  - the full rules in `src/lib/forms/fields.ts` (`validateAnswer`);
  - the structure, again in SQL at submit (`iform_check_answers`, design §4.2).
- Files are stored one per request under `forms/YYYY/uuid`, with the Tasks module's magic-byte checks, and downloaded through `/api/form-files/[id]`.
- Screens:
  - `/forms/inbox`: "My forms", for staff;
  - `/forms/submissions`: records, for HR;
  - an "Assign" action on a published template.

**Tech Stack:** Next.js 16 App Router (server components, Server Actions), Prisma 7 with PostgreSQL 17 RLS, pure parsers, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-form-builder-design.md`, approved 28 Nov 2026 and amended in `7b8e769` and `863fcc9`. This plan covers the rest of §10 step 2, building on the submit gate (`6ec346f`, `c5aff3e`):
- §6.1–§6.3 and §6.5, for audits, checks and general forms;
- §7 (families kept apart);
- §8 (internal files);
- §9 (security checklist);
- the §11 tests that apply.

Vouchers (§6.4, `voucher:*`, `voucher_approvals`, the amount and date columns on revisions) are step 3. Recruitment is steps 4–5.

## Global Constraints
- **Test database only** (`hr_recruitment_test`). **Ask the owner before applying each migration to the test DB.** Apply migrations with the scratchpad `migrate-test.mjs`, which refuses any database not ending in `_test`. Branch `milestone-6-step2`. No real DB, and no commit or push without the owner's OK.
- **Applied migrations are never edited.** Enum `ADD VALUE` statements go in their own migration, outside a transaction; SQL that uses the new values comes in a later migration.
- **Authorisation by permission key only**, in the app and in SQL (`app_has_permission`). The new keys are:
  - `form:review` ("Assign, review and cancel internal forms"): Super Admin and HR Manager;
  - `self:form` ("Fill in my forms"): all three roles, in SELF_SERVICE.

  `form:assign` keeps its recruitment meaning.
- **Every definer function** follows these rules:
  - `SET search_path = pg_catalog, public, pg_temp`;
  - `REVOKE ALL … FROM PUBLIC`; `GRANT EXECUTE` to `hr_runtime` for `app_iform_*` entry points only, and to `hr_maintenance` for the housekeeping function only;
  - organisation and user from the session;
  - a foreign or missing id gives `not_found`;
  - lock the row before changing state;
  - write an `internal_form_events` row.
- **Lock order (internal):** the template FOR SHARE, then the assignment FOR UPDATE, then the submission FOR UPDATE. Never in the other direction.
- **Grants discipline:** every migration that creates a table ends with `REVOKE INSERT, UPDATE, DELETE, TRUNCATE … FROM hr_runtime`. `prisma/sql/m1-02-runtime-privileges.sql` repeats these revokes.
- **Purposes in this step:** `OUTLET_AUDIT` (subject OUTLET), `SUPERVISION_CHECK` (subject EMPLOYEE or OUTLET_AND_EMPLOYEE) and `GENERAL` (any subject). `VOUCHER` is refused by every `app_iform_*` function with `form_voucher_not_available` until step 3.
- **Numbering:**
  - assigned at the first submit, never to a draft;
  - prefixes: `OUTLET_AUDIT` → `AUD`, `SUPERVISION_CHECK` → `SUP`, `GENERAL` → `FRM`, `VOUCHER` → `VCH`;
  - format `PREFIX-YYYY-NNNN`: at least 4 digits, zero-padded, more after 9999;
  - the year is the submit date in the organisation's time zone;
  - unique per (organisation, purpose, number).
- **Files (design §8):**
  - photos (JPEG, PNG, WebP, HEIC) and PDF;
  - 5 MB per file; at most the field's `maxFiles` (≤ 3) per field; 15 MB per submission;
  - each file in its own request;
  - kinds per field `config.kinds`, detected by magic bytes;
  - keys `forms/YYYY/<uuid>`;
  - downloads attachment-only, with `nosniff` and a sandbox CSP.

  The SQL limits are the same as the app's.
- **The size gate:** `form_check_answers_size` (≤ 1,500,000 bytes) on every draft save and submit. NUMBER answers must be within ±1e15 (`form_number_in_range`).
- **Who sees what (design §6.2 and §6.5):**
  - `form:review` holders: everything internal in their organisation;
  - a filler: their own assignments and the submissions they raised;
  - the subject employee of a check sees nothing about it (D5);
  - outlet staff see nothing about an audit (D6);
  - non-HR people never read employees or outlets beyond today's policies: screens show the `subject_label` snapshot.
- **Self-review (D9):** the reviewer must differ from the raiser and from the subject employee's linked user. If no other reviewer exists, the item stays SUBMITTED. Unknown identity means refuse.
- **No answer text** in audit logs, notifications, events or server logs. Event notes (request changes, cancel reason) are typed by people and shown only to those who can see the record.
- **Retention:** no automatic deletion in this step (D11: only after the owner confirms the periods).

## Decisions this plan makes (owner to confirm when reviewing)
1. **"Unattached file" (§6.1, §8 clean-up).** Read as: a file no draft and no revision refers to, older than 24 hours. A photo uploaded into a draft therefore survives until the draft is submitted or cancelled. The literal "not yet in a revision" would delete long-lived drafts' photos.
2. **Reassigning a FILLER_UNAVAILABLE assignment** cancels the old filler's draft, if any (event `REASSIGNED`). The new filler starts fresh on the same pinned version.
3. **GENERAL forms** use the same machinery: HR assigns them (`HR_ASSIGNS`), or staff start them (`STAFF_STARTS`, for any non-voucher purpose).
4. **Notifications:** four new types. `FORM_ASSIGNED` stays recruitment-only.
   - `IFORM_ASSIGNED` goes to the filler;
   - `IFORM_SUBMITTED` goes to `form:review` holders other than the submitter;
   - `IFORM_CHANGES_REQUESTED` and `IFORM_REVIEWED` go to the submitter.

   Bodies carry the number and the template title only.
5. **Daily housekeeping:** `app_iform_housekeeping()` runs as `hr_maintenance`. It marks OPEN assignments of fillers who left as FILLER_UNAVAILABLE, and deletes unattached file rows. The disk clean-up runs in Node, after the function returns the keys. Adding it to the scheduled "CafeOS daily housekeeping" task waits for the release.

## Review Focus
1. **A filler leaves between opening and submitting.** The submit is refused with a clear message, the draft stays visible to HR, and HR can cancel or reassign. *(Test in Task 4.)*
2. **Two HR users act on the same submission at once** (review vs request changes), or a double click. One wins; the other gets "This changed since you opened it" (`stale_revision`). *(Test in Task 5.)*
3. **The template is edited and republished while an assignment is open.** The filler still sees and submits the version pinned at assignment. Answers are checked against that version, not the new one. *(Test in Task 4.)*
4. **A file field's file is removed from the draft and the draft submitted.** The revision lists only the files still in the answers. The orphan is cleaned by housekeeping after 24 hours, not before. *(Test in Task 6.)*
5. **A supervision check's subject is also an HR reviewer.** That person can neither see the check in the inbox nor review it, but still sees it in `/forms/submissions` as HR. The self-review rule refuses them as reviewer. *(Test in Task 5.)*

---

### Task 1: Permission keys and enum values

**Files:**
- Modify: `src/lib/auth/permission-keys.ts`, `src/lib/auth/roles.ts` (`self:form` in SELF_SERVICE), `prisma/seed.ts`, `prisma/schema.prisma` (enums)
- Create: `prisma/migrations/20261129000000_internal_forms_enums/migration.sql`. It is enum-only and outside a transaction:
  - `NotificationType` gains `IFORM_ASSIGNED`, `IFORM_SUBMITTED`, `IFORM_CHANGES_REQUESTED` and `IFORM_REVIEWED`;
  - new enums `InternalAssignmentStatus` (OPEN, SUBMITTED, CANCELLED, FILLER_UNAVAILABLE), `InternalSubmissionStatus` (DRAFT, SUBMITTED, CHANGES_REQUESTED, REVIEWED, CANCELLED) and `InternalEventKind` (ASSIGNED, SUBMITTED, CHANGES_REQUESTED, REVIEWED, CANCELLED, REASSIGNED, FILLER_UNAVAILABLE).
- Create: `prisma/migrations/20261129000100_internal_forms_permissions/migration.sql`. It inserts `form:review` and `self:form` and grants them to roles in every organisation, as `20261124000000_tasks` lines 19–27 do.
- Test: `tests/auth/roles.test.ts` (existing comparison), `tests/db/internal-forms.test.ts` (new)

**Interfaces:**
- Produces: the permission keys `"form:review"` and `"self:form"`; the enum types above.

- [ ] **Step 1: Write the failing tests.** In `tests/db/internal-forms.test.ts`, test `"knows the internal form enums and permissions"`. It expects the enum labels above, and that `role_permissions` give `form:review` to SUPER_ADMIN and HR_MANAGER only and `self:form` to all three roles. The existing roles-vs-database test then fails until the seed and the migration agree.
- [ ] **Step 2: Run `npx vitest run tests/db/internal-forms.test.ts tests/auth` and confirm they fail.**
- [ ] **Step 3: Add the keys, the roles entry, the seed and both migrations.**
- [ ] **Step 4: Ask the owner, apply both migrations to the test DB, run `npx prisma generate`, and re-run. They should pass.**

### Task 2: Internal tables, policies and grants

**Files:**
- Create: `prisma/migrations/20261129000200_internal_forms_tables/migration.sql`
- Modify: `prisma/schema.prisma` (models `InternalFormAssignment`, `InternalFormSubmission`, `InternalFormRevision`, `InternalFormFile`, `InternalFormEvent`, `FormCounter`; `Notification.internalSubmissionId`), `prisma/sql/m1-02-runtime-privileges.sql`
- Test: `tests/db/internal-forms.test.ts`

**Interfaces:**
- Produces these tables, all with `organization_id` and composite `(organization_id, …)` foreign keys:
  - **`internal_form_assignments`**: `id`, `template_id`, `version_id`, `filler_employee_id`, `subject_outlet_id`, `subject_employee_id`, `subject_label` (text, 1–200), `due_on` (date, nullable), `status`, `assigned_by_user_id`, `created_at`, `closed_at`.
  - **`internal_form_submissions`**: `id`, `template_id`, `version_id`, `purpose` (copied), `assignment_id` (nullable), `number` (text, nullable until first submit), `raised_by_user_id`, `requester_employee_id`, `requester_user_id`, `subject_outlet_id`, `subject_employee_id`, `subject_label`, `draft_answers` (jsonb object), `status`, `current_revision` (int, 0 while a draft), `reviewed_by_user_id`, `reviewed_at`, `created_at`, `updated_at`.
    - `UNIQUE (organization_id, purpose, number)`;
    - a partial unique index: one non-cancelled submission per assignment.
  - **`internal_form_revisions`**: `(submission_id, revision)` primary key, `answers` (jsonb), `submitted_by_user_id`, `submitted_at`. Append-only by trigger.
  - **`internal_form_files`**: `id`, `submission_id`, `field_key`, `storage_key` (`^forms/[0-9]{4}/[0-9a-f-]{36}$`), `original_name`, `mime_type`, `size_bytes` (1..5242880), `sha256`, `uploaded_by_user_id`, `first_revision` (nullable), `created_at`. `first_revision` is set only by a submit.
  - **`internal_form_events`**: `id`, `submission_id` (nullable), `assignment_id` (nullable), `kind`, `note` (≤ 1000), `actor_user_id` (nullable for housekeeping), `created_at`. Append-only by trigger.
  - **`form_counters`**: `(organization_id, purpose, year)` primary key, `last_number`.
  - **`notifications.internal_submission_id`**: nullable, with a composite FK to submissions ON DELETE CASCADE.
- Produces SELECT policies (RLS enabled and forced on every new table):
  - **`form:review`:** all rows of the organisation;
  - **filler:** assignments where `filler_employee_id = app_my_employee_id()`;
  - **raiser:** submissions where `raised_by_user_id = app_user_id()`, or whose assignment is theirs as filler;
  - **revisions, files, events:** through their submission, or assignment, being visible.
- Produces the trigger guards `block_internal_form_changes` (revisions and events: no UPDATE or DELETE except by cascade) and the truncate guards.

- [ ] **Step 1: Write the failing tests** in `tests/db/internal-forms.test.ts`:
  - `"gives the app account SELECT only on every internal form table"`: scan `information_schema.table_privileges` for the six tables plus the step-1 form tables;
  - `"keeps revisions and events append-only, even for the owner account"`;
  - `"shows a filler only their own assignments and submissions, HR everything, and other organisations nothing"`: rows inserted with the owner account, read as `hr_runtime` with real sessions, as `tests/db/form-builder.test.ts` does;
  - `"does not show a supervision check to its subject employee, or an audit to the outlet's staff"` (D5, D6).
- [ ] **Step 2: Run the tests and confirm they fail** (missing tables).
- [ ] **Step 3: Write the migration, schema models and privileges script.**
- [ ] **Step 4: Ask the owner, apply, run `npx prisma generate`, check `npx prisma migrate diff` shows no difference, and re-run. They should pass.**

### Task 3: Pure rules: lifecycle, numbering and answers

**Files:**
- Create: `src/lib/forms/internal-rules.ts`
- Modify: `src/lib/forms/fields.ts` (export `validateAnswers(fields: FieldDef[], answers: Record<string, unknown>, fileCounts: Record<string, number>): Record<string, string>`)
- Test: `tests/forms/internal-rules.test.ts`

**Interfaces:**
- Produces:
  - `formNumber(purpose: InternalPurpose, year: number, n: number): string`, e.g. `formNumber("OUTLET_AUDIT", 2026, 12) === "AUD-2026-0012"` and `formNumber("GENERAL", 2026, 10000) === "FRM-2026-10000"`;
  - `nextStatus(review: Review, from: SubmissionStatus, action: "submit" | "review" | "request_changes" | "cancel"): SubmissionStatus | null`, following the §6.3 diagram for HR_REVIEW and NONE;
  - `canAct(status, role: "filler" | "hr", action): boolean`;
  - `subjectAllowed(purpose: InternalPurpose, subject: Subject): boolean` (Global Constraints);
  - `validateAnswers` (above): field key → message, empty when valid. It ignores SECTION, refuses unknown keys, and checks FILE_UPLOAD counts against `config.maxFiles`.

- [ ] **Step 1: Write the failing tests:**
  - every transition in the §6.3 diagram, plus 4 refused ones (REVIEWED → submit, CANCELLED → review, DRAFT → review, SUBMITTED → submit);
  - `formNumber` at n = 1, 9999 and 10000;
  - `validateAnswers` with an unknown key, a missing required field, a 4th file on a `maxFiles: 3` field, and NUMBER 1e16.
- [ ] **Step 2: Run `npx vitest run tests/forms/internal-rules.test.ts` and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it again and confirm it passes.**

### Task 4: Assign, start, save draft, upload and submit (SQL)

**Files:**
- Create: `prisma/migrations/20261129000300_internal_forms_functions/migration.sql`
- Test: `tests/db/internal-forms.test.ts`

**Interfaces:**
- Consumes: Task 2's tables; `form_check_answers_size`, `form_number_in_range` and `form_is_day` from step 2 part 1; `task_owner_login(org, employee)` for a filler's login; `app_my_employee_id()`.
- Produces these entry points (EXECUTE granted to `hr_runtime`):
  - `app_iform_assign(p_template UUID, p_filler UUID, p_subject_outlet UUID, p_subject_employee UUID, p_due_on DATE) RETURNS UUID`. Needs `form:review`. The template must be INTERNAL, PUBLISHED and not VOUCHER, with `starter = 'HR_ASSIGNS'`. It pins `current_version_id`. The filler needs a linked active login (else `employee_no_login`). The subject must match the template's `subject` (else `form_bad_subject`). It writes `subject_label`: the outlet name, and/or the employee's full name and code. It sends `IFORM_ASSIGNED`.
  - `app_iform_start(p_assignment UUID) RETURNS UUID`: the filler only. It returns the existing non-cancelled submission if one exists (idempotent); otherwise it creates a DRAFT on the pinned version. An assignment whose template was archived afterwards can still be started and submitted (§6.3: started work finishes on its pinned version).
  - `app_iform_start_own(p_template UUID, p_subject_outlet UUID, p_subject_employee UUID) RETURNS UUID`: `self:form`, for `STAFF_STARTS` templates. The raiser is the requester.
  - `app_iform_save_draft(p_submission UUID, p_answers JSONB) RETURNS void`: the raiser, while DRAFT or CHANGES_REQUESTED; `form_check_answers_size`.
  - `app_iform_add_file(p_submission UUID, p_field_key TEXT, p_storage_key TEXT, p_name TEXT, p_mime TEXT, p_size INTEGER, p_sha256 TEXT) RETURNS UUID`. The raiser, while editable. The field must be a FILE_UPLOAD of the pinned version, and the MIME type within its `kinds`. Unattached files count against `maxFiles` × 2 per field, and the submission's files against 15 MB.
  - `app_iform_remove_file(p_file UUID) RETURNS void`: the uploader, only while `first_revision IS NULL`.
  - `app_iform_submit(p_submission UUID, p_expected_revision INTEGER) RETURNS TEXT`:
    - locks in the Global Constraints order;
    - refuses with `filler_unavailable` if the filler has no login, or the employee has EXITED;
    - checks the answers against the pinned version with `iform_check_answers(p_fields JSONB, p_answers JSONB, p_submission UUID)` (§4.2 structure: key in version, value shape, required, lengths, number range, file ids belong to this submission and field, counts ≤ `maxFiles`);
    - writes revision `current_revision + 1` and sets `first_revision` on newly referenced files;
    - assigns the number on the first submit through `form_counters` (row lock);
    - moves to the next status (SUBMITTED, or SUBMITTED-final for review NONE), closes the assignment (SUBMITTED), writes the event and notifies reviewers other than the submitter;
    - returns the number.
- Produces these helpers (not granted): `iform_require(p_key TEXT)`, `iform_lock_submission(UUID)`, `iform_check_answers(...)`, `iform_next_number(p_org UUID, p_purpose "FormPurpose", p_year INT) RETURNS TEXT`, `iform_event(...)`, `iform_notify(...)`, `iform_reviewers(p_org UUID, p_except_users UUID[]) RETURNS SETOF UUID`.

- [ ] **Step 1: Write the failing tests:**
  - `"HR assigns an audit; the filler fills it in, attaches a photo and submits it as AUD-YYYY-0001"`;
  - `"numbers stay gap-free: drafts have none, and two submits at the same moment get 0001 and 0002"` (two connections);
  - `"refuses a voucher template, an archived template, a recruitment template, a subject that does not fit, and a filler without a login"`;
  - `"answers are checked against the version pinned at assignment, even after the template is republished"` (Review Focus 3);
  - `"the database refuses answers the app would refuse: unknown key, missing required, too long, 1e16, someone else's file id, a 4th file"`;
  - `"a filler who left cannot submit, and HR still sees the draft"` (Review Focus 1);
  - `"nobody but the raiser can save, upload or submit"`;
  - `"an assignment made before the template was archived can still be started and submitted; a new assignment cannot be made"` (§6.3, §11).
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Ask the owner, apply, and re-run. They should pass, including all of `tests/db/security-hardening.test.ts`, with the new definer functions added to its `DEFINER_FUNCTIONS` list.**

### Task 5: Review, request changes, cancel, reassign and housekeeping (SQL)

**Files:**
- Create: `prisma/migrations/20261129000400_internal_forms_review/migration.sql`
- The `hr_maintenance` grant for `app_iform_housekeeping` is in this migration, following `20261127000000_maintenance_identity`, and `tests/db` checks it there.
- Test: `tests/db/internal-forms.test.ts`

**Interfaces:**
- Produces:
  - `app_iform_review(p_submission UUID, p_expected_revision INTEGER) RETURNS void`: `form:review`; SUBMITTED → REVIEWED; self-review rule (D9) with `own_form`; `stale_revision`; sends `IFORM_REVIEWED`.
  - `app_iform_request_changes(p_submission UUID, p_expected_revision INTEGER, p_note TEXT) RETURNS void`: note 1–1000 characters (else `reason_required`); the same rules; sends `IFORM_CHANGES_REQUESTED`.
  - `app_iform_cancel(p_submission UUID, p_reason TEXT) RETURNS void`:
    - the raiser while DRAFT or CHANGES_REQUESTED;
    - HR at any non-final state, with a reason;
    - also closes the assignment as CANCELLED.
  - `app_iform_cancel_assignment(p_assignment UUID, p_reason TEXT) RETURNS void`: HR.
  - `app_iform_reassign(p_assignment UUID, p_filler UUID) RETURNS void`: HR, from OPEN or FILLER_UNAVAILABLE; cancels the old draft (Decision 2); sends `IFORM_ASSIGNED`.
  - `app_iform_housekeeping() RETURNS TABLE(storage_key TEXT)`: maintenance mode only. It marks OPEN assignments of exited or login-less fillers FILLER_UNAVAILABLE (with an event), deletes file rows no draft or revision refers to that are older than 24 hours, and returns their keys.

- [ ] **Step 1: Write the failing tests:**
  - `"HR reviews a submitted audit; a stale revision is refused"`;
  - `"request changes, resubmit as revision 2, review"`;
  - `"two reviewers at the same moment: one review wins, the other gets stale_revision"` (Review Focus 2, two connections);
  - `"the submitter and the check's subject cannot review it; with no other reviewer it stays SUBMITTED"` (Review Focus 5);
  - `"the filler cancels a draft; HR cancels a submitted check with a reason; nobody cancels a reviewed one"`;
  - `"housekeeping marks a departed filler's open assignment unavailable; HR reassigns it and the old draft is cancelled"`;
  - `"housekeeping removes only unreferenced files older than 24 hours"` (Review Focus 4);
  - `"notifications carry the number and title only, never answer text"`.
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Ask the owner, apply, and re-run. They should pass.**

### Task 6: Services, file storage and the download route

**Files:**
- Create: `src/lib/forms/internal.ts` (service), `src/lib/forms/internal-files.ts` (upload checks), `src/app/api/form-files/[fileId]/route.ts`, `src/lib/forms/housekeeping.ts`
- Test: `tests/db/internal-forms-service.test.ts`

**Interfaces:**
- Consumes: Task 4–5 functions; `checkEvidence` and `detectEvidenceKind` from `src/lib/tasks/evidence.ts`, refactored to take an allowed-kinds list; `newStorageKey("forms", now)` from `src/lib/recruitment/storage`.
- Produces, in `src/lib/forms/internal.ts` (all taking `deps: FormDeps & { storage: AppDeps["storage"] }`, with `AppDeps` from `src/lib/recruitment/applications.ts`, and `ctx: AuthContext`; each wraps the matching `app_iform_*` and writes an audit line with ids and counts only):
  - `assignForm(deps, ctx, input: { templateId: string; fillerEmployeeId: string; subjectOutletId: string | null; subjectEmployeeId: string | null; dueOn: string | null }): Promise<string>`;
  - `startAssignment(deps, ctx, assignmentId: string): Promise<string>` and `startOwn(deps, ctx, templateId: string, subject: {...}): Promise<string>`;
  - `saveDraft(deps, ctx, submissionId: string, answers: Record<string, unknown>): Promise<void>`;
  - `uploadFile(deps, ctx, submissionId: string, fieldKey: string, file: Upload): Promise<string>`. It writes the file, calls `app_iform_add_file`, and deletes the file from disk if the call fails;
  - `submitForm(deps, ctx, submissionId: string, expectedRevision: number): Promise<string>`;
  - `reviewForm`, `requestChanges`, `cancelForm`, `cancelAssignment` and `reassign`, with the obvious signatures;
  - `myForms(deps, ctx)`, `internalSubmissions(deps, ctx, filter: { purpose?; status?; outletId? })` and `submissionDetail(deps, ctx, id)`. These are reads through `staffDb`, returning `subject_label`, never joined employee or outlet rows for non-HR.
- Produces, in `src/lib/forms/housekeeping.ts`: `runFormHousekeeping(db, storage): Promise<{ marked: number; filesRemoved: number }>`, through `maintenanceDb`. It deletes the returned keys from disk, plus files under `forms/` older than 24 hours with no row (design §8).
- Route `GET /api/form-files/[fileId]`:
  - 401 when signed out; 404 for an id that isn't visible (RLS) or isn't a UUID; both checked before any disk read;
  - otherwise the file, with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox` and `Cache-Control: no-store`;
  - writes an audit line `form.file.download` with the file id only.

- [ ] **Step 1: Write the failing tests:**
  - `"uploads a photo into a draft, refuses an EXE renamed .jpg and a PDF on a photo-only field, and leaves no file on disk after a refused upload"`;
  - `"the download route answers 401, 404 for another organisation's file and for a filler's colleague, and serves the file with the right headers to the filler and HR"` (the exported `GET` called directly, as `tests/security/reports-route.test.ts` does);
  - `"housekeeping deletes unreferenced files from disk too"`.
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests, `npx tsc --noEmit` and `npm run lint`. All should pass.**

### Task 7: Screens

**Files:**
- Create:
  - `src/app/(app)/forms/inbox/page.tsx`: "My forms": open assignments, drafts, changes requested, submitted, and "Start a form" for STAFF_STARTS templates.
  - `src/app/(app)/forms/inbox/[submissionId]/page.tsx`: fill in, using the existing `form-renderer.tsx` with file inputs; save draft; submit; a read-only view after submitting; the change-request note shown.
  - `src/app/(app)/forms/submissions/page.tsx`: HR list with filters (purpose, status, outlet), the number, the subject label and "needs another reviewer".
  - `src/app/(app)/forms/submissions/[submissionId]/page.tsx`: answers per revision, files, events, and the review, request changes, cancel and reassign actions.
  - `src/app/(app)/forms/[templateId]/assign/page.tsx`: assign a published template.
  - `src/app/(app)/forms/internal-actions.ts`: Server Actions, all starting with `signedInAction()` and returning `actionFailure()` messages.
- Modify:
  - `src/lib/navigation.ts`: "My forms" (`self:form`) and "Form records" (`form:review`);
  - `src/lib/forms/messages.ts`: messages for every new refusal code (`form_voucher_not_available`, `form_bad_subject`, `filler_unavailable`, `stale_revision`, `own_form`, `reason_required`, `form_file_not_allowed`, `form_files_too_many`, `form_files_too_large`, `employee_no_login`);
  - `tests/auth/navigation.test.ts`.
- Test: `tests/auth/navigation.test.ts`, `tests/forms/fields.test.ts` (every new code has a message), plus the browser check below.

- [ ] **Step 1: Write the failing navigation and message tests.**
- [ ] **Step 2: Build the pages and actions.**
- [ ] **Step 3: Run `npx vitest run`, `npx tsc --noEmit` and `npm run lint`. All should pass.**
- [ ] **Step 4: Browser check on the test site (port 3001):**
  - HR assigns "Opening checklist" to an employee;
  - the employee (test account) sees it in My forms, saves a draft with a photo, and submits it;
  - HR requests changes, the employee resubmits, and HR reviews;
  - the employee cannot open `/forms/submissions`;
  - a colleague cannot download the photo by URL;
  - no server or console errors from the new code.

### Task 8: Whole-step check

- [ ] **Step 1:** Run the full suite (`npx vitest run`) twice, plus `npx tsc --noEmit`, `npm run lint` and `npx prisma migrate diff` (no difference).
- [ ] **Step 2:** Run a fresh review of the whole branch diff against this plan and the spec. Fix the confirmed important findings, each with a failing-then-passing test.
- [ ] **Step 3:** Report to the owner: results, deferred minors, and the commit question (nothing is committed without the OK).
