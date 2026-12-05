# Form Builder (CafeOS Milestone 6): design

Status: **APPROVED by the owner on 28 Nov 2026 ("Accept all defaults"): every decision D1–D15 in §13 takes its proposed default, shown in brackets.** Building starts with step 1 of §10, on the test database.
- v2 includes the findings of an independent three-lens check (security and database, recruitment and privacy, builder and approvals). Each finding is fixed below or listed as an owner decision in §13.

## 1. Intent

HR builds forms in CafeOS without code, and one builder serves two separate worlds:

1. **Recruitment forms**, linked to an application or an interview:
   - screening and extra-information forms, filled in by the candidate;
   - interview evaluation forms, filled in by the interviewer.
2. **Internal CafeOS forms**, linked to the organisation, an outlet and/or an employee:
   - outlet audits;
   - supervision checks;
   - vouchers that need approval.

**Requirements**
- Answers are stored in our database.
- Uploaded files are private.
- Access is limited by organisation and by permission. The three roles stay as they are.

**Goals**
- One builder: fields, versions, preview, publish.
- Two record families whose data and access rules never mix.
- A voucher approval step that cannot be self-approved.
- The rules are enforced in PostgreSQL as well as in the app, like the rest of CafeOS.

**Non-goals for this milestone**
- Payment or accounting integration, and Petpooja.
- Public anonymous forms other than candidate links.
- Conditional logic, calculations and multi-page forms.
- Recurring or scheduled audits (§13 D14).
- Charts of form results; HR Reports can add these later.
- Sending email (CafeOS does not send email yet).

**Anti-goals: if any of these happens, the milestone has failed even if it "works"**
- An employee reads a candidate's answers, or a recruitment screen shows an internal record (or the other way round).
- Any candidate answer or file survives their removal or retention deletion other than the ratings and yes/no values D13 keeps (§5.5), including answers submitted at the same moment as the removal.
- Anyone approves or marks as paid a voucher they raised, requested or already approved.
- A published form changes under submissions made with it.
- Answer text appears in audit logs, notifications, history notes or server logs.

## 2. What exists today (inspected 28 Nov)

**Five dormant tables from the first migration.** Nothing in `src/` uses them, and they hold no rows.
- `form_templates`: the purpose is one of five recruitment values. Also `suggested_stage`, a status (DRAFT/PUBLISHED/ARCHIVED), an integer `version` and `published_at`.
- `form_fields`: 14 field types; options and config are JSON.
- `form_assignments`: `application_id` NOT NULL, `access_token_hash`, `due_at`, and a status (PENDING/SUBMITTED/CANCELLED/EXPIRED).
- `form_submissions`: `application_id` NOT NULL and `template_version`. No submitter, status or review columns.
- `form_answers`: snapshot of each field's key, label and type; a JSON value; a `document_id` pointing at `candidate_documents`.
- `job_openings.application_form_id`: an optional link to a template. There is no check that the template is a recruitment one.

**Access**
- Row-level security on all five tables is the single `hr_same_org` policy (Super Admin or HR Manager of the same organisation).
- Employees and the careers context see nothing.
- `hr_runtime` holds full DML on these tables through `ALTER DEFAULT PRIVILEGES` in the manual script `prisma/sql/m1-02-runtime-privileges.sql`. That script also re-grants DML on all tables whenever it is re-run.

**Permission keys**
- `form:read`, `form:manage` and `form:assign` exist, for Super Admin and HR Manager. `form:assign` is described as "Send forms to candidates".
- `app_has_permission(key)` is available in SQL.

**Gaps**
- *Privacy.* `app_remove_candidate_core` (last defined in `20261120000000_shared_limits_and_retention`) touches no form table.
- *Integrity.*
  - The FK from submission to assignment and the FK from answer to field are single-column.
  - Published templates are not frozen.
  - Answers can be edited after submission.
- *Candidates.*
  - Candidates cannot sign in; the candidate account tables have no policies and no code.
  - Nothing issues or checks `access_token_hash`.
- *The published candidate privacy notice* (`PRIVACY_NOTICE_VERSION = "2026-11-2"`) lists the data collected as a closed list. It does not cover form answers or form files.
- *Interview feedback* is the fixed table `interview_feedback`, written by direct DML. Visibility comes from `app_feedback_visible`: you see colleagues' feedback only after you submit your own.

**Patterns to reuse (Tasks, Leave, Interviews)**
- The app account reads only; every write is an `app_*` SECURITY DEFINER function.
- Append-only history.
- A private file store, files checked by magic bytes, downloads through audited attachment-only routes.
- Four-eyes decisions.
- Housekeeping runs as `hr_maintenance`.

## 3. Approaches considered

| | A. One record store with a family column | **B. Shared builder, separate record tables (recommended)** | C. Two builders |
|---|---|---|---|
| Templates, versions, fields | shared | **shared** | duplicated |
| Submissions and answers | one set; CHECK that exactly one target is set; policies per family | **recruitment keeps the existing `form_*` record tables; internal forms get new `internal_form_*` tables** | separate |
| Risk of mixing | one wrong policy or query leaks across | **different tables: a query or policy on one cannot return the other** | none |
| Fit | `application_id` must become nullable, which weakens recruitment guarantees | **recruitment keeps `application_id` NOT NULL and candidate removal; internal forms get their own policies, files and retention** | — |
| Cost | lowest | moderate | highest; the two drift apart |

**Recommendation: B.**
- *Shared:* the form definition (template, versions, fields), field types, the answer-checking module, the builder screens and the renderer.
- *Separate:* where answers live, who sees them, file storage and deletion.

## 4. Shared form definitions

### 4.1 Tables and versioning

**`form_templates`** (existing table, extended)
- `family`: `RECRUITMENT` or `INTERNAL`. It is fixed when the template is created, and a trigger blocks any change to it.
- `purpose`: the enum gains `OUTLET_AUDIT`, `SUPERVISION_CHECK`, `VOUCHER` and `GENERAL`. A CHECK ties each purpose to its family.
- `status`: DRAFT, PUBLISHED or ARCHIVED, meaning whether the form can be used. Alongside it, `has_unpublished_changes`: whether the working copy differs from the current version.
- `current_version_id`: the version that new assignments and new starts use. Assignments and starts never use the working copy.
- Options for internal templates:
  - `starter`: `HR_ASSIGNS` or `STAFF_STARTS`.
  - `subject`: `OUTLET`, `EMPLOYEE`, `OUTLET_AND_EMPLOYEE` or `NONE`.
  - `review`: `NONE`, `HR_REVIEW` or `APPROVAL`. `APPROVAL` is required for, and only allowed on, VOUCHER.
- The old `version` and `published_at` columns are no longer used. A later clean-up migration drops them.

**`form_template_versions`** (new)
- Unique on `(organization_id, template_id, number)` and on `(organization_id, template_id, id)`.
- `fields` is the JSONB snapshot of the published fields. Also `published_by` and `published_at`.
- No PII. A trigger blocks every UPDATE and DELETE except cascaded organisation deletes, used by test teardown.

**`form_fields`** (existing table) is the **working copy**.
- HR edits it.
- Publish:
  1. locks the template row FOR UPDATE;
  2. validates the fields;
  3. writes version `max + 1`;
  4. clears `has_unpublished_changes`.
- Concurrent publishes therefore queue rather than fail.
- Field keys are kept across versions. A key can't be reused for a different type once it has been published.

**Answers identify their field by `(version_id, field_key)`**, checked against the snapshot. `field_id` becomes an optional, informational column.

### 4.2 Field types: what is stored and what is checked
- One pure module, `src/lib/forms/fields.ts`, holds the full rules, and the screens use it.
- The SQL submit functions re-check the structure:
  - the key exists in the version;
  - the value has the right shape for its type;
  - required fields are present;
  - lengths, numbers and file counts are within limits;
  - AMOUNT is a valid amount.

  The full rules are not duplicated in SQL.

| Type | Stored value | Config keys |
|---|---|---|
| SHORT_TEXT / LONG_TEXT | string (max 200 / 4000) | `maxLength` |
| EMAIL, PHONE, URL | string, format-checked | — |
| NUMBER | number | `min`, `max`, `integer` |
| DATE | `"YYYY-MM-DD"` | `minDate`, `maxDate` |
| YES_NO | boolean | — |
| DROPDOWN / RADIO | one option key | `options: [{key,label}]` |
| CHECKBOXES | array of option keys | `options`, `minChoices`, `maxChoices` |
| RATING | integer | `scale` (5 by default) |
| FILE_UPLOAD | array of file ids | `maxFiles` (≤ 3), `kinds` (photo, pdf) |
| RESUME_UPLOAD | recruitment only | — |
| **AMOUNT** (new) | string `"1234.50"`, 2 decimals, > 0, ≤ 10,00,000 | — |
| **SECTION** (new) | none: a heading or instruction | — |

**Voucher role markers.** A field can carry `config.role`: `voucher_amount`, `voucher_date`, `voucher_description`, `voucher_category` or `voucher_receipt`. Publish requires `voucher_amount` and `voucher_date`; the other roles follow D12.

**Limits per form:** at most 60 fields and at most 5 file fields.

**Required before any form can be submitted (owner, 28 Nov; gate for step 2).** Step 1 left two gaps, deferred from its review. Step 2 must close both, in a new migration with DB tests, before any submit function exists:
1. **Field config is checked in the database.** `form_check_fields` today checks keys, labels, types and options, but not `config`. The database must refuse a field whose config is wrong for its type, using the same rules and `FORM_LIMITS` as `src/lib/forms/fields.ts`:
   - only the config keys of the table above are allowed for each type, and NUMBER `min`/`max` must be finite;
   - `maxLength` is an integer from 1 up to the type's limit (200 / 4000);
   - `min` and `max` are numbers with `min` ≤ `max`, and `integer` is a boolean;
   - `minDate` and `maxDate` are `YYYY-MM-DD` dates with `minDate` ≤ `maxDate`;
   - `minChoices` and `maxChoices` are integers with 0 ≤ `minChoices` ≤ `maxChoices` ≤ the number of options;
   - `scale` is an integer from 3 to 10 (5 when absent);
   - `maxFiles` is an integer from 1 to 3, and `kinds` is a non-empty subset of photo and pdf;
   - `role` appears only on a voucher form and only with an allowed value.
   The submit functions then rely on config values being valid.
2. **Size limits agree end to end.** Today the app refuses a fields request over 200,000 characters (`src/app/(app)/forms/actions.ts`), while a form that is legal under the limits above can be larger, and the database has no total cap. The step must:
   - derive one maximum size from the per-form limits (60 fields, label 200, description 500, 30 options of 100 characters each, config), so every legal form fits;
   - use that same maximum in the app and in the database (`form_check_fields`);
   - add a matching maximum for a submission's answers, checked by the submit functions, alongside the per-field limits and the file limits of §8.
   Tests: a form at every limit saves and publishes, and one step over any limit is refused by the database even when the app check is bypassed.

### 4.3 Template lifecycle
```
DRAFT --publish--> PUBLISHED v1
PUBLISHED --edit--> PUBLISHED v1 + has_unpublished_changes (assignments still use v1) --publish--> PUBLISHED v2
PUBLISHED --archive--> ARCHIVED   (no new assignments or starts; open assignments, drafts and changes-requested items
                                    continue on their own pinned version)
ARCHIVED --restore--> PUBLISHED   (the working copy is kept as it is)
```
**Publish checks**
- At least one answerable field; unique keys; valid options.
- VOUCHER: the role markers required in §4.2.
- A candidate-filled form: no RATING field and no RESUME_UPLOAD (the résumé comes from the application).

**Delete:** only a template that has never been published.

**Family guard:** `job_openings.application_form_id` may point only at a RECRUITMENT template. A trigger is added now, although the careers page does not use the link yet (D11).

## 5. Recruitment family

### 5.1 Records and integrity
- **`form_assignments`**
  - Adds: `version_id`, `filler` (`CANDIDATE` or `INTERVIEWER`), `token_expires_at`, `notice_version`, and unique `(organization_id, application_id, template_id, id)`.
  - Source of truth: `status` plus `token_expires_at`, enforced by a CHECK. "Expired" is computed at read time inside the functions. Housekeeping erases the token hash of every link that has ended (submitted, cancelled or expired).
- **`form_submissions`**
  - Adds: `version_id`, `submitted_by_user_id` (null for a candidate), `interview_participant_id` (evaluations), `notice_version` and a status.
  - FKs:
    - the composite FK to the assignment includes the application and the template;
    - the FK to the version includes the template.
- **`form_answers`**
  - Adds: `version_id` and `field_key`.
  - The answer's document must be a `candidate_document` of the same application. The submit function checks this.
  - Files are candidate documents of kind ADDITIONAL or OTHER, so the existing download route, audit, `deleted_at` removal and storage job cover them.
- **Drafts are not answer rows.** An interviewer's draft lives in a mutable `draft_answers` JSONB on the submission. Answer rows are written only when the form is submitted.

**Immutability trigger**
- Submitted submissions and answers allow no UPDATE, except clearing answer values and document links to NULL with every other column unchanged. That exception exists for the removal core.
- Cascaded deletes stay possible for organisation and test teardown.
- The app account holds no DML at all.

**Policies.** `hr_same_org` is **replaced** on `form_assignments`, `form_submissions` and `form_answers`:
- **Screening rows:** readable with `app_has_permission('form:read')`, in the same organisation, where the application's candidate is not removed. The database checks this through a join to `organization_candidates.removed_at`.
- **Evaluation rows:**
  - your own draft and your own submission;
  - other interviewers' rows only when they are submitted and `app_feedback_visible(interview_participant_id)` allows it.
- "Assigned applications only" scoping, where used, stays in the app through `applicationScope`, as for documents. It is tested on every read path.

### 5.2 Candidate screening forms (filled in by the candidate)
1. **Assign.**
   - HR with `form:assign` sends a PUBLISHED recruitment template to an **open** application.
   - The app creates a random token. The database stores only its SHA-256 hash.
   - Expiry defaults to 7 days (D7).
   - HR copies the link and sends it. CafeOS sends no email yet.
2. **Context.** There is a new database mode, `candidate_form`.
   - It has **no table policies at all**. Everything goes through definer functions: `app_form_open`, `app_form_upload` and `app_form_submit`.
   - The app passes the **raw token** in its own setting, `app.form_token`, and leaves `app.org_id` empty. The function hashes the token and finds the assignment itself.
   - It returns only the organisation name, the job title, the form fields and the privacy text.
   - The browser never sends an organisation, application, template or version id.
3. **Page `/f/<token>`.**
   - Headers: `Referrer-Policy: no-referrer` and `no-store`. The token is kept out of server logs.
   - The page has a hidden trap field and a signed time stamp.
   - Rate limits are in the database: per address, plus per assignment for opens, uploads and submits.
4. **Uploads.**
   - Each file is sent in its own request (the 6 MB request limit) into a staged-upload table, `form_upload_stage`: assignment, storage key, size and sha256.
   - The upload function enforces the per-field and per-link limits in SQL (3 files per field, 15 MB per link).
   - The upload function takes the locks of §5.6 (candidate FOR SHARE, then the application, then the assignment) and refuses if the candidate is removed or the link is no longer open. A removal therefore never misses a staged file that is being written.
   - On submit, staged files become candidate documents.
   - The maintenance housekeeping deletes staged files left unsubmitted after 24 hours.
   - HR never sees unsubmitted uploads.
5. **Submit.** The order of steps is fixed and follows the lock order of §5.6:
   1. find the assignment by its token hash, without locking it, to learn its application and candidate;
   2. lock the `organization_candidates` row FOR SHARE;
   3. lock the application row FOR SHARE;
   4. lock the assignment FOR UPDATE, and check again that it is the same assignment, for the same application;
   5. refuse if the candidate is removed, the application is closed, or the link is not PENDING or has expired;
   6. validate the answers against the version;
   7. write the submission, answers and documents, and store `notice_version`;
   8. mark the link SUBMITTED, which makes it single-use, and erase the token hash.
   A submission can't be edited. If HR needs more, they send another form.
6. **Closing and cancelling.**
   - When an application becomes REJECTED, WITHDRAWN or OFFER_DECLINED, its open links are cancelled in the same transaction.
   - HR can cancel any open link.
7. **Removal and retention.**
   - A new migration runs `CREATE OR REPLACE app_remove_candidate_core` as a **verbatim copy of the live definition** (taken with `pg_get_functiondef` and diffed), plus one new block, which:
     - clears answer values per D13, as set out in §5.5;
     - clears interviewer drafts;
     - cancels open links and erases their token hashes;
     - deletes staged uploads.
   - Form files are candidate documents, so the existing `deleted_at` path removes them.
   - Removal already locks the candidate FOR UPDATE before anything else. Every recruitment form write takes that row FOR SHARE first (§5.6), so none can slip past a removal, and none can deadlock with it.
   - Tests:
     - removal by HR and by the retention job, including a "detached" profile;
     - a removal that races a submit, an upload, an evaluation submit and a draft save (§11).
8. **Privacy notice.**
   - The notice gets a new version, adding screening and evaluation forms, their answers and files, who sees them (HR only) and the same retention and removal promise.
   - The form page shows the notice. Each submission stores the notice version.
   - The builder warns, or blocks per D6, on sensitive questions (date of birth, identity numbers, health).
   - The new wording needs the same owner or legal review as the current notice.

### 5.3 Interview evaluation forms (filled in by the interviewer)
- **Choosing the form.** HR can attach a PUBLISHED `INTERVIEW_EVALUATION` template to an interview when scheduling or editing it.
- **Per participant.** Each participant's evaluation is created when they first open their feedback. That includes participants added later.
- **One submit** (D8). `app_submit_feedback` sets `interview_feedback.submitted_at` and writes the evaluation answers in the same transaction, so feedback and evaluation are never in different states.
  - Visibility comes only from `app_feedback_visible`.
  - The submit and every draft save take the locks of §5.6: the candidate FOR SHARE, then the interview FOR SHARE, then the participant's feedback row FOR UPDATE. They refuse if the candidate is removed. A removal therefore never leaves evaluation text, or a draft, written after it ran.
  - The existing rules still apply: the interview must have started, a submitted evaluation is locked, nothing is deleted, and the person must be a participant.
- **Feedback writes move into functions.** Existing feedback is written by direct DML. This change moves feedback writes into definer functions, keeps the current rules, and tests them.
- **Who.** A participant, who must be a Super Admin or HR Manager, holding `interview:read` (existing key).

### 5.4 Who can do what (recruitment)

| Action | Who | Key / check |
|---|---|---|
| Build and publish recruitment templates | Super Admin, HR Manager | `form:manage` |
| View templates | Super Admin, HR Manager | `form:read` |
| Send a screening link, or cancel one | Super Admin, HR Manager | `form:assign` (stays recruitment-only); the application must be open |
| Fill in a screening form | the candidate holding the link | `candidate_form` functions; one assignment only |
| Fill in an evaluation | an interview participant | `interview:read` plus the participant check |
| View answers | Super Admin, HR Manager | `form:read`; candidate not removed; evaluations follow the feedback rule |
| Download files | Super Admin, HR Manager | `document:read` through the existing `/api/documents` |
| Employees | nothing | no policy |

### 5.5 What survives a candidate's removal (D13, reconciled 28 Nov)
This section is the single rule. The anti-goal in §1, step 7 of §5.2 and the tests in §11 all follow it. §5.6 makes it hold when a removal and a write happen at the same moment.

| Recruitment answer | After removal or retention deletion |
|---|---|
| RATING value | **kept** |
| YES_NO value | **kept** |
| All other types: short and long text, email, phone, URL, number, date, dropdown, radio, checkboxes, amount | value cleared to NULL |
| FILE_UPLOAD and RESUME_UPLOAD | document link cleared to NULL; the file is removed through the existing `deleted_at` path |
| Interviewer drafts (`draft_answers`) | cleared |
| Open links | cancelled, token hashes erased |
| Staged uploads | deleted |

- Kept values stay on the anonymised application with their field key and version. The field label shows the question, not who answered it. No name, contact detail or free text of the candidate's remains with them.
- The rule is the same for candidate screening answers and interviewer evaluation answers, and for removal by HR and by the retention job.
- A hired candidate is not removed. Their answers stay with the application, under the same rules as the rest of the application.
- **Nobody sees kept values on a screen.** The §5.1 policies show answers only while the candidate is not removed. Kept values serve only counts and reports, such as how many candidates answered yes or an average rating, never one person's record.
- **Confirmed by the owner on 4 Dec 2026, before step 4:** yes/no and rating answers to the candidate's *own* screening questions, for example "Do you have a work permit?", are kept on the anonymised application, as the D13 default approved on 28 Nov says.

### 5.6 Lock order for recruitment form writes (28 Nov)
Every function that writes recruitment form data locks rows in the same order as the removal core. Removal locks the `organization_candidates` row FOR UPDATE first, then changes documents, applications, interviews and feedback in that order.

| Path | Locks, in this order |
|---|---|
| Removal (`app_remove_candidate_core`, by HR or the retention job) | `organization_candidates` FOR UPDATE, then the rows it changes (live definition, unchanged), then the new block: assignments, submissions and answers, staged uploads |
| Candidate upload (§5.2 step 4) | `organization_candidates` FOR SHARE → application FOR SHARE → assignment FOR UPDATE |
| Candidate submit (§5.2 step 5) | `organization_candidates` FOR SHARE → application FOR SHARE → assignment FOR UPDATE |
| Closing an application, which cancels its links (§5.2 step 6) | application FOR UPDATE → its assignments |
| HR cancels a link | application FOR SHARE → assignment FOR UPDATE |
| Evaluation submit and draft save (§5.3) | `organization_candidates` FOR SHARE → interview FOR SHARE → the participant's `interview_feedback` row FOR UPDATE |

- No path takes a lock that comes earlier in this order once it holds a later one. The only lookup before the first lock is the unlocked read in step 5.1 of §5.2, and every value from it is checked again after the locks are held.
- Each writer checks, after taking its locks, that the candidate is not removed, so a writer that waited for a removal is refused.
- The removal core's new block keeps the live order. It runs after the existing statements, so the verbatim-copy diff test of §5.2 step 7 still holds.
- Waiting stays short: removal holds its locks only for its own transaction, and the writers do no file I/O while holding them. Files are already written to disk before the upload function is called. When the function refuses, for example because a removal won, the route deletes the file it just wrote. Anything still left behind has no row, and the §8 clean-up removes it.

## 6. Internal family (outlet audits, supervision checks, vouchers)

### 6.1 Records
- **`internal_form_assignments`**
  - Columns:
    - org, template, version;
    - `filler_employee_id`: must have a linked, active login;
    - the subject `outlet_id` and/or `employee_id`, **plus a snapshot `subject_label`** (outlet name, employee name and code) written by the function;
    - `due_on`;
    - a status: OPEN, SUBMITTED, CANCELLED, or FILLER_UNAVAILABLE (see §6.3).
- **`internal_form_submissions`**
  - Columns:
    - org, template, version, optional assignment;
    - `number`: assigned **at first submit**, so drafts have no number and leave no gaps;
    - identity: `raised_by_user_id` (always the caller), `requester_employee_id` and `requester_user_id` (null for staff without a login);
    - subject outlet and employee, and `subject_label`;
    - `draft_answers` (JSONB, mutable while DRAFT or CHANGES_REQUESTED);
    - a status (§6.3);
    - `current_revision`.
- **`internal_form_revisions`**
  - One row per submit: `(submission, revision)`.
  - Holds the answers snapshot. For vouchers it also holds `amount` and `spent_on`, which must equal the AMOUNT and DATE answers (CHECK).
  - Append-only.
- **`internal_form_files`**
  - Key under `forms/YYYY/uuid`, file name, MIME type, size and sha256.
  - A file belongs to the submission's draft until a submit attaches it to a revision.
  - Housekeeping removes files left unattached after 24 hours.
- **`internal_form_events`**
  - Append-only: submitted, changes requested, reviewed, approved, rejected, paid, payment corrected, cancelled, reassigned.
  - Each event has actor, time and an optional note. Notes are typed by people, so screens show them only to the people who can see the record.
- **`voucher_approvals`**
  - One row per approval: `(submission, revision, approver_user_id, step)`.
  - Unique per (submission, revision, approver).
  - Ready for the threshold in D2, even if it starts switched off.
- **`form_counters`**
  - `(organization_id, purpose, year, last_number)`, incremented with a row lock inside the submit function.
  - `UNIQUE (organization_id, purpose, number)` on submissions.
  - Prefixes: AUD-, SUP-, VCH-, FRM-, followed by the year, e.g. `VCH-2026-0012`.
- **Grants and constraints.** All internal tables have composite `(organization_id, …)` FKs. The app account gets SELECT only. Writes go through `app_*` definer functions. There are update and truncate guards.

**Grants discipline (applies to the whole milestone)**
- Every migration that creates or reshapes a table ends with `REVOKE INSERT, UPDATE, DELETE, TRUNCATE … FROM hr_runtime`.
- `prisma/sql/m1-02-runtime-privileges.sql` repeats the form revokes, but it is a one-time set-up script and now refuses to run on a migrated database (audit 5 Dec 2026). `db:verify-roles` checks the hardened rights (no password hashes, no direct sessions/roles writes), not every form revoke; the DB test below covers the form tables.
- A DB test scans `information_schema.table_privileges` for every form table.

### 6.2 Who fills them in, and what a filler can see
- **Outlet audit** (subject: outlet): HR assigns it to a person (D4), or fills it in directly.
- **Supervision check** (subject: an employee, often also an outlet): the same.
- **Voucher** (subject: the requester and an outlet):
  - Staff with a login raise their own (`STAFF_STARTS`).
  - HR with `form:review` can raise one **on behalf of** a staff member without a login. The record keeps `raised_by_user_id` = HR.
- **The outlet** is copied onto the voucher when it is raised. It is the requester's outlet by default and can be changed.
- **A non-HR filler sees:**
  - their own assignments and submissions;
  - the `subject_label` snapshot.

  They get **no access to the employees or outlets tables beyond what they have today.** RLS is row-level, so a policy cannot hide another employee's email or phone; the snapshot avoids that.

### 6.3 Submission lifecycle
```
Audits / checks (review = HR_REVIEW):
  DRAFT --submit--> SUBMITTED --review--> REVIEWED
                              --request changes (note)--> CHANGES_REQUESTED --resubmit--> SUBMITTED (revision + 1)
Vouchers (review = APPROVAL):
  DRAFT --submit--> PENDING_APPROVAL --approve--> APPROVED --mark paid--> PAID
                                     --reject (reason)--> REJECTED
                                     --request changes--> CHANGES_REQUESTED --resubmit--> PENDING_APPROVAL (revision + 1;
                                                                                         earlier approvals no longer count)
review = NONE: DRAFT --submit--> SUBMITTED (final)
Cancel: the requester or filler while DRAFT / PENDING / CHANGES_REQUESTED; HR (form:review) at any non-final state, with a reason.
```
**Decisions bind to a revision.** Approve, reject, request changes and review all take `expected_revision`. They fail with "This changed since you opened it" if the locked row has moved on. An approver therefore never approves an amount they did not see.

**Self-review rule (D9).** An audit's or check's reviewer must differ from:
- the submitter;
- the subject employee (matched by linked user).

**When a filler leaves.** If the employee's exit date passes or their login is unlinked:
- their OPEN assignments become FILLER_UNAVAILABLE;
- HR can **reassign** or cancel them;
- their DRAFT and CHANGES_REQUESTED items can be cancelled by HR;
- vouchers already PENDING can still be decided, because the money may be owed (D10).

**Archived templates.** Work already started finishes on its pinned version. Nothing new can start.

### 6.4 Voucher approval
- **Who approves:** holders of `voucher:approve` (D1). An approver may approve, reject or request changes.
- **Who marks paid:** holders of `voucher:pay` (D3). Paid is recorded as `paid_at`, `paid_by_user_id` and a reference.
  - A wrong payment record is fixed with an append-only "payment corrected" event, never by editing.
- **No self-dealing, checked in SQL by user, failing closed.** The caller is refused when they are any of:
  1. the raiser (`raised_by_user_id`);
  2. the requester's linked user;
  3. the person whose employee row is the requester;
  4. a previous approver of the same revision (second step only);
  5. *(dropped)* The approver is **not** refused when marking paid: the owner decided on 4 Dec 2026 that the approver may also pay (D3). Rules 1 to 3 still stop anyone paying a voucher they raised or that is theirs.

  An unknown identity counts as "refuse". **There is no "only approver" exception for money** (D2).
- **Concurrency.** The row is locked FOR UPDATE, then the status and `expected_revision` are checked. A double click or two approvers at once give one decision.
- **The approver checks:** the amount and date (from the revision), the description and category, and the receipt (required by the template per D12).
- **Notifications:**
  - approvers are told when a voucher is submitted;
  - the requester is told of the decision and of payment;
  - new `NotificationType` values;
  - bodies carry the voucher number and amount only.
- **A stuck voucher.** If nobody other than the requester holds `voucher:approve`:
  - the voucher waits;
  - the voucher list shows "needs another approver";
  - the Super Admin's home page shows the same warning.

  The requester may cancel it. D2 decides whether the organisation's owner may ever approve their own voucher, flagged as such.

### 6.5 Who can do what (internal), with proposed defaults

| Action | Default holders | Key |
|---|---|---|
| Build and publish internal templates | Super Admin, HR Manager | `form:manage` |
| Assign audits and checks, reassign, cancel stuck items, raise a voucher on someone's behalf, see all internal submissions, review or request changes | Super Admin, HR Manager | **new** `form:review` |
| Fill in own assignments, start STAFF_STARTS forms (vouchers), see own items | all three roles | **new** `self:form` |
| Approve, reject or request changes on a voucher (never your own) | Super Admin, HR Manager (D1) | **new** `voucher:approve` |
| Mark a voucher paid or correct the payment (never your own) | Super Admin, HR Manager (D3) | **new** `voucher:pay` |
| Download an internal file | whoever can see its submission | RLS plus `/api/form-files/[id]` (audited, attachment, nosniff, sandbox CSP) |
| Subject employee of a supervision check | does not see it by default (D5) | — |
| Staff of an audited outlet | do not see the audit by default (D6) | — |
| Candidates | nothing | no policy |

**Adding the keys follows the project rule** (one change set, checked by the existing test):
- `permission-keys.ts`;
- `roles.ts`:
  - `self:form` goes into SELF_SERVICE;
  - the others are given to HR Manager automatically unless they are added to SUPER_ADMIN_ONLY, which depends on D1 and D3;
- `prisma/seed.ts`;
- one migration that inserts the permissions and their role grants for every existing organisation.

`form:assign` keeps its recruitment meaning ("Send forms to candidates").

## 7. Keeping the families apart
- **Data:** different tables. A template's family is fixed, and every function refuses a template of the wrong family. DB tests cover both directions.
- **Database policies:**
  - Recruitment tables have no employee policy.
  - Internal tables have no candidate access.
  - The `candidate_form` mode has no table policy anywhere.
- **Files:**
  - Recruitment files are candidate documents, served by `/api/documents`.
  - Internal files sit under `forms/…`, served by `/api/form-files`.
  - Neither route serves the other's files.
- **Retention:**
  - recruitment follows candidate removal and the retention job;
  - internal forms follow their own periods (D11).
- **Screens:**
  - `/forms`: the builder, for HR.
  - Application and interview pages: recruitment forms.
  - `/forms/inbox`: "My forms" for staff.
  - `/forms/submissions`: internal records for HR.
  - `/vouchers`: approvals and payments.

## 8. Files (both families)
- **Allowed types and limits (D11):** photos (JPEG, PNG, WebP, HEIC) and PDF; 5 MB per file; 3 per field; 15 MB per submission.
- **Each file goes in its own request**, which fits the 6 MB request limit.
- **The same limits in the app and in SQL.** Unlike Tasks, the SQL limits are not looser.
- **Stored safely:** types are detected by magic bytes; keys are random; no original name is kept on disk; downloads are attachment-only.
- **Malware scanning:** none, the same as today. This is listed for the launch checks.
- **Clean-up:** a new housekeeping step, run by `hr_maintenance` and added to that account's function grants, removes:
  - staged and unattached uploads older than 24 hours;
  - form files on disk older than 24 hours that no row refers to, for example after an upload refused because of a removal (§5.6). Nothing in CafeOS does this today;
  - token hashes of ended links.

## 9. Security checklist
- Every `app_*` function:
  - takes the organisation and user from the session;
  - checks the permission key in SQL with `app_has_permission`, never a role name;
  - answers `not_found` for an id from another organisation;
  - locks the row before changing state;
  - writes the history.
- Helpers are not granted to the app account. Functions use a fixed `search_path` and `REVOKE … FROM PUBLIC`.
- Enum values are added in their own migration, outside a transaction (FormPurpose, FieldType, NotificationType). The schema that uses them comes in a later migration.
- The candidate-link context covers one assignment only.
- Audit lines carry ids, counts and amounts only. Answer text never goes to audit logs, notifications or server logs.

## 10. Delivery order (D14)
1. **Shared builder.** Templates, versions, fields, the builder and preview, the integrity fixes, and the grants clean-up. Internal purposes only.
2. **Internal forms.** First the gate in §4.2 (database checks of field config, one size limit end to end); then audits and supervision checks: assign, fill in, files, review, inbox, numbering, the filler-leaves handling.
3. **Vouchers.** Approval, payment, no self-dealing, notifications.
4. **Recruitment screening.** Starts only after the owner confirms §5.5. Then: the candidate-link context, staged uploads, the removal-core extension, the new privacy notice version.
5. **Interview evaluation forms.** Feedback writes move into functions, with one submit for feedback and evaluation.

Each step:
- runs on the test database first, with its own migrations, DB tests and review;
- is released to the real database separately, with a backup and a rehearsal, as for earlier milestones.

## 11. Tests (outline)
- **Pure rules:**
  - every field type;
  - publish checks, including the voucher role markers;
  - lifecycle transitions;
  - amount parsing;
  - numbering format.
- **Database (as `hr_runtime`):**
  - family separation, both ways;
  - an employee sees only their own items, and the subject only as a label;
  - another organisation's HR sees nothing;
  - versions and submitted answers are immutable, while drafts stay editable;
  - no DML grants, checked on every form table;
  - no self-dealing: on-behalf raising, a user without an employee row, a second approver, the payer equal to the approver;
  - a stale revision is refused;
  - concurrent double approval;
  - concurrent numbering;
  - the token context: one assignment only, expiry, reuse, revocation, the rate limit and the staged-upload limits;
  - removal keeps exactly the values §5.5 keeps (ratings and yes/no) and clears every other answer, draft, link and file, checked for every field type;
  - lock order (§5.6), with two database connections and the removal held open at its first lock:
    - removal against a candidate submit, an upload, an evaluation submit and a draft save, each started in both orders: the writer either finishes before the removal, and its values are then cleared per §5.5, or is refused as removed;
    - no deadlock error (40P01) in any of these runs;
    - closing an application against a candidate submit: the submit either finishes first or is refused as closed;
  - kept values are not readable through any screening or evaluation policy once the candidate is removed;
  - field config and size limits are enforced by the database (§4.2 gate);
  - the removal core still behaves as before (diff test);
  - an evaluation stays hidden until the colleague submits;
  - a filler leaves, and their work is reassigned;
  - an archived template lets started work finish.
- **Routes:**
  - file downloads: 401, 403 or 404 before any read; headers; audit;
  - the `/f/<token>` page: headers, expired, used, rate limit.
- **Browser:**
  - build and publish a form;
  - an employee fills in an audit;
  - a voucher is raised, has changes requested, is resubmitted, approved and paid;
  - a candidate link is filled in;
  - an evaluation is filled in alongside feedback.

## 12. Assumptions I made (correct me if any is wrong)
- A "supervisor" is not a role: it is whoever HR assigns the audit or check to.
- Amounts are in rupees only.
- One template has one family for life. A recruitment and an internal version of "the same" form are two templates.
- HR Managers and Super Admins are also employees when they have an employee row. Without one, they can still review and approve, but can't raise a voucher for themselves.

## 13. Decisions needed from the owner
Listed most important first. The proposed default is in brackets.

- **D1. Voucher approvers.** Who approves vouchers? [Super Admin and HR Manager]
- **D2. When the only possible approver is the requester.** Does the voucher wait, or may the organisation's owner approve their own voucher, flagged as such? Is a second approval needed above an amount? [It waits; the owner can't self-approve; no second approval for now, though the table supports one]
- **D3. Paying.** Should CafeOS record "paid" (date and reference)? Who may do it, and may the approver also mark it paid? [Record it; Super Admin and HR Manager; never the requester; the approver may also be the payer]
- **D4. Who fills in audits and checks.** Can HR assign them to an ordinary employee acting as a supervisor? [Yes, per assignment; no new role]
- **D5. Supervision checks.** Does the checked employee see the result? [No]
- **D6. Audits and sensitive questions.**
  - Can staff at the audited outlet see the result? [No]
  - Should candidate forms block questions on date of birth, identity numbers or health, or only warn? [Block them in candidate forms]
- **D7. Candidate links.**
  - How long is a link valid? [7 days]
  - May candidates upload files? [Yes, photos and PDF]
- **D8. Interview evaluation.** Add structured questions to the existing feedback, submitted together with it, or replace the fixed feedback? [Add to it; one submit]
- **D9. Reviewing audits and checks.**
  - Must the reviewer differ from the submitter and from the person being checked? [Yes, always]
  - What if HR fills one in and is the only reviewer? [It stays SUBMITTED until another reviewer exists]
- **D10. Staff who leave.**
  - What happens to their open forms? [Flagged so HR can reassign or cancel them]
  - Can their pending vouchers still be approved and paid? [Yes]
- **D11. Retention and file types.**
  - How long are internal records kept? [Vouchers 8 years; audits and checks 3 years; automatic deletion only after you confirm these periods]
  - Should employee erasure remove them? [No; vouchers are financial records]
  - Are only photos and PDF allowed? [Yes]
- **D12. What a voucher is in your cafés.** For example a petty-cash expense claim, a supplier purchase or a staff meal. Which fields are mandatory? [An expense claim: date spent, amount, category, description; receipt required]
- **D13. What survives a candidate's removal.** (Reconciled in §5.5.) Which answers are kept? [Only ratings and yes/no answers, as with feedback ratings; all text, contact details, dates, numbers, choices and files are cleared] Do a hired candidate's form answers stay with the application? [Yes, under the same rules as the rest of the application]
- **D14. Order and recurring audits.** Is the §10 order right? Are recurring audits needed now? [As listed; no recurring audits for now]
- **D15. Careers page.** Should it show extra questions from an `INITIAL_APPLICATION` form? [Not in this milestone]

## 14. Left to the builder
- The builder UI layout: a field list with up and down controls, then a preview.
- The wording.
- The exact text limits within §4.2.
