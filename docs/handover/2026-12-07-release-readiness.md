# Release readiness report (Milestone 7)

Plan: `docs/superpowers/plans/2026-12-06-milestone-7-release-readiness.md`. One section per work package.
Everything here was done on the TEST database only.

## WP1. Security pass over the unaudited database code (7 Dec 2026)

Three read-only reviews (attendance and employees; leave, tasks and the maintenance identity; form builder, internal
forms, vouchers and `prisma/extra-constraints.sql`), then the main session checked the findings.

**Result: no Critical finding. 4 Important, 18 Minor** (19 reported; A7 turned out not to be one). No way was found to read or write another organisation's rows,
no function trusts a user, organisation or role from a parameter, and there is no injectable dynamic SQL.

"How checked" below is one of: **test** (a test on the test database shows it), **read** (the main session read the
code and agrees), **reviewer** (the reviewer's trace only; not re-checked yet).

### Important

| # | Finding | Where | How checked | Status |
|---|---|---|---|---|
| A1 | Guard triggers answer questions about another organisation. They are SECURITY DEFINER BEFORE triggers that trust the row's `organization_id`, and they run before the row-level-security check. An HR Manager of organisation A who knows organisation B's internal ids gets a different refusal for "no such employee", "employee has left", "outlet closed" and "manager not active", can find joining and leaving dates by trying dates, and briefly holds B's employee lock. Nothing is read or written across organisations. | `guard_shift` (`20261122000500_standard_shifts_fixes` 31-117), `guard_employee_manager` (`20261121010000_employee_management_fixes` 13-36), `guard_employee_status` (`20261123000100_leave_functions` 616-671, lock and time zone only) | **test**: `tests/db/guard-foreign-organization.test.ts` fails today (4 different answers for shifts, 2 for employees) | **Fixed on the TEST database** (7 Dec), migrations `20261207000000_guard_triggers_own_organization` and `20261207010000_own_organization_first`. See "A1 fix" below |
| A2 | An HR Manager cannot approve their own attendance correction request, but can change, void or add their own attendance through the direct HR functions, which only flag the change as a self-edit. | `app_hr_record_attendance`, `app_hr_correct_attendance`, `app_hr_void_attendance` (`20261122000100_attendance_records` 559-644) | **read**: the flag is written on purpose at lines 581, 616, 639 | Owner decision 7 Dec: block it. **Fixed on the TEST database**, migration `20261207030000_attendance_no_own_direct_edit`: refused with `own_record` unless the person is the only one who manages attendance (then allowed and flagged). Test in `tests/db/attendance.test.ts` |
| L1 | A person with `leave:manage` can add days to their own leave balance. Deciding and recording leave refuse one's own; adjusting does not. The ledger row names who did it. | `app_adjust_leave` (`20261123000100_leave_functions` 359-381) | **read** | **Fixed on the TEST database** (7 Dec), migration `20261207020000_leave_own_balance_and_year_close_lock`: refused with `own_balance` unless nobody else can adjust. Test in `tests/db/leave.test.ts` |
| L2 | The year close does not take the per-employee leave lock. An approval or adjustment committed during the first run on or after 1 February can leave a negative balance or carry over days that were just used. | `app_leave_housekeeping` (`20261123000300_leave_review_fixes` 225-245) | **test**: with an adjustment open on a second connection the close did not wait | **Fixed on the TEST database** (7 Dec), same migration: the close takes the `leave_lock_employee` lock per employee and reads the balance again |

### Minor

| # | Finding | Where | How checked | Proposed |
|---|---|---|---|---|
| A3 | An employee exit and a shift edit (or the rota fill) lock the employee and the shift in opposite order; one side is aborted as a deadlock and the rota fill for that organisation fails for the day. No data is damaged. | `guard_employee_status`, `guard_shift`, `att_sync_standard_shifts` | read | Retry in the daily job; consider one lock order |
| A4 | Correcting an open attendance record to closed can leave a break with no end. | `att_apply_correction` (`20261122000300_attendance_fixes` 80-131) | read | **Fixed on the TEST database** (`20261207050000_wp1_small_fixes`) |
| A5 | `att_snapshot` and `shift_snapshot` are marked IMMUTABLE but their text depends on the session time zone. Consistent today because the app's sessions are UTC. | `20261122000100` 183, `20261122000500` 204 | read | Mark STABLE |
| A6 | HR can move an employee record's login link (`member_id`). The app does write an audit row (`employee.account_linked` / `employee.account_unlinked`, `src/lib/employees/employees.ts` 318), but the row does not say which account, and the database itself keeps no history of the link. Smaller than first reported. | `linkEmployeeAccount`; `employees` UPDATE grant (`20261121000000` 201) | read | Put the member id in the audit row |
| A7 | **Not a finding.** `app_staff_role` takes one role with `LIMIT 1`, but a member can hold only one role row: unique index `organization_member_roles_member_id_key` (`20261115120000_three_roles` 314). | `app_staff_role` | read | None |
| A8 | The policies on `employees`, `outlets`, `designations` and `employee_assignments` use `app_is_hr()` (role names), against the project rule of permission keys. Same result today. | `20261121000000` 183-189 | read (line 187) | Switch to permission keys in a later migration |
| L3 | Approval does not check again that the leave type is still active, or that the person has no attendance on those days. | `leave_approve` (`20261123000300` 61-84) | read | Re-check the type; warn in the preview |
| L4 | A refund or adjustment written into a year that is already closed stays in that year, where it can no longer be used or carried over. | `app_cancel_leave`, exit trigger, `app_adjust_leave` | read (the RESTORED rows use the request's year) | Write it into the current year when the old one is closed |
| L5 | After a task is reassigned, the new owner can read the earlier owner's submissions and evidence, and the earlier owner is not told. | `own_rows` policies (`20261124000000_tasks` 272-279), `app_edit_task` | read | **Decided 7 Dec: intended.** Whoever takes a task over needs its history. No change |
| L6 | A task file key is not tied to the organisation in the database; the app and the download routes do tie it. Defence in depth. | `task_file_ok` | read | Put the organisation id in the key |
| L7 | Cancelling leave runs the rota fill for the whole organisation inside the request. | `app_cancel_leave` (`20261123000500` 89-91) | read | Fill for the one employee only |
| L8 | The housekeeping test date accepts any past date and would write permanent ledger rows for it. Only the maintenance account can call it. | `app_leave_housekeeping` line 186 | read | Refuse a date more than a few days back |
| F1 | An optional date field holding only spaces makes submitting a sign-off voucher fail with a raw database error. | `app_iform_submit` line 207, `check_voucher_revision` line 109 (`20261203000000_voucher_sign_off`) | read | **Fixed on the TEST database** (`20261207050000_wp1_small_fixes`) |
| F2 | People who review forms or approve or pay vouchers can read other people's unsubmitted drafts, and an HR Manager who is the subject of a check can read it. The table comment says otherwise. | `hr_reads`, `voucher_readers` policies | read | **Decided 7 Dec.** Drafts stay readable by reviewers and approvers (no change). A check about the reader is hidden from them: **fixed on the TEST database** (`20261207060000_check_subject_rules`) |
| F3 | `app_iform_remove_file` looks the file up before checking who is calling. Needs direct SQL as the app account and a random file id. | `20261129000300_internal_forms_functions` line 428 | read | **Fixed on the TEST database** (`20261207050000_wp1_small_fixes`) |
| F4 | "Paid once" and the voucher status steps are enforced by the functions only; there is no unique index or status trigger behind them. | `voucher_payments`, `internal_form_submissions` | read | Add a partial unique index and a transition guard |
| F5 | The person filling in a check may be the employee the check is about. | `app_iform_assign`, `app_iform_reassign` | read | **Fixed on the TEST database** (`20261207060000_check_subject_rules`) |
| F6 | `prisma/extra-constraints.sql` is not applied by anything and nothing checks it. It is a copy of the end of the first migration and two of its functions are out of date; running it would undo the candidate-privacy rule on history rows. `CLAUDE.md` describes it as live. | `prisma/extra-constraints.sql`, `CLAUDE.md` line 38, `prisma/schema.prisma` 8, 1536, 1641 | read (no script or test refers to it) | Mark the file as historical and correct `CLAUDE.md`; no migration |
| F7 | An outlet audit or supervision check can be saved and published with a subject it can never be started with. | `form_check_settings` (`20261203000000` 24-36) against `iform_subject_label` (`20261129000300` 62-66) | read | **Fixed on the TEST database** (`20261207050000_wp1_small_fixes`) |

### A1 fix

- A new trigger function `guard_own_organization` (not security definer) fires first on `shifts` and `employees`
  (`shifts_a_own_organization`, `employees_a_own_organization`; triggers fire in name order). Where row-level security
  applies to the caller, the row must belong to the organisation of the live staff session, else one fixed `not_found`,
  before any guard reads or locks anything. The careers mode's organisation is not accepted. The owner account and
  work inside the definer functions (the rota fill, the leave functions) are not subject to it.
- Two migrations, because the first attempt was already applied when its fault showed. `20261207000000` put the check
  inside the three definer guards; there the system's own session-less work could not be told apart from an attacker,
  and the rota fill stopped (9 existing tests failed). `20261207010000` puts the three guards back word for word and
  adds the separate trigger. Both must be released together; the net change is the new trigger only.
- Tests: `tests/db/guard-foreign-organization.test.ts` (8 tests: one fixed refusal whatever is true in the other
  organisation, also with no session and in careers mode; an employee cannot be moved to another organisation; the
  owner and the system rota still pass; the three guards equal their earlier definitions; the new trigger is first and
  not security definer). `tests/db/employees.test.ts` now expects `not_found` for a cross-organisation insert.
  Full suite: 947 of 947.
- This also closes the session-less variant (a raw connection with no session was treated as "the system" by
  `guard_shift`).
- After the leave fix (L1, L2) the test database has 73 migrations; the real database is untouched. Pending for release: 16.
  Full suite after the leave fix: 950 of 950.
- After the attendance fix (A2) the test database has 74 migrations; pending for release: 17. Full suite: 951 of 951.
  All four Important findings are now fixed on the test database.

### Review of the fixes (7 Dec) and A1 on five more tables

An independent read-only review of the four fix migrations found no Critical issue and no defect in them. It found
the A1 weakness on five more tables (six SECURITY DEFINER BEFORE triggers that read by the row's organisation, or by
none, before the row-level-security check):

| Table | Guard | What the refusal could reveal about another organisation |
|---|---|---|
| `interviews` | `guard_interview_changes`, `pin_interview_evaluation` | an application's stage, whether its candidate was removed, whether a template is a published evaluation form |
| `interview_participants` | `guard_interview_participants` | whether an interview is closed or started, whether a user is an active Super Admin or HR Manager there; it also locked the interview |
| `hiring_decisions` | `guard_hiring_decisions` | whether an application has a completed interview |
| `applications` | `guard_application_candidate_removed` | whether a candidate record of any organisation was removed (no organisation filter) |
| `staff_invitations` | `guard_invitation_daily_limit` | whether an email got 5 invitations there in a day |

**Fixed on the TEST database**, migration `20261207040000_own_organization_more_tables`: `guard_own_organization` fires
first on each (INSERT only on `interview_participants`). Tests in `tests/db/guard-foreign-organization.test.ts` (a row
naming another organisation gets exactly `not_found` on each table; the check is the first BEFORE trigger on all seven
tables, not security definer, fixed search path, no public execute). `tests/db/row-level-security.test.ts` now expects
`not_found` for a direct insert into `applications` in careers mode. The probes use made-up ids: they show the new
trigger answers first, not each original leak. Test database: 75 migrations; pending for release: 18. Full suite: 953.

Not oracles (checked by the reviewer): `guard_shift_pattern` reads no table; `guard_leave_type`, `guard_form_template`,
`guard_job_application_form`, `check_application_document_owner`, `guard_attendance_record`, the voucher and `iform_*`
triggers are not security definer, so row-level security applies to what they read; `guard_interview_feedback` only
reaches the caller's own data.

Minor notes from the review, for later work packages:

- **Release (WP7):** `20261207000000` and `20261207010000` must be applied in the same run; stopping between them
  refuses the rota fill. `scripts/ops/release-migrate.cjs` and `release-preflight.cjs` still list the previous
  release's migrations.
- The year close holds each employee's leave lock until the whole close ends; with the maintenance account's
  60-second statement limit a close that waits on several open HR actions could time out and run again the next day.
- Before this pass: an EXPIRED row exists once per employee, type and year, so a credit written into a closed year
  keeps that year above zero and the close retries it nightly (same root as L4).

### Four small fixes (7 Dec)

A4, F1, F3 and F7 are fixed in one migration, `20261207050000_wp1_small_fixes`, on the TEST database only. Each of
the five functions is a copy of its latest definition with one marked block; `tests/db/wp1-small-fixes.test.ts`
checks that nothing else changed, and each fix has a test next to its feature that failed before the migration.

- **A4** `att_apply_correction`: a break still running ends at the new clock-out when a record is corrected to closed.
- **F1** `app_iform_submit`, `check_voucher_revision`: an optional voucher date of spaces only counts as not given.
- **F3** `app_iform_remove_file`: refuses a caller without a staff session before it looks the file up.
- **F7** `form_check_settings`: an outlet audit must be about an outlet and a supervision check about an employee
  (or outlet and employee). Forms saved earlier are not touched. The form screen still offers every subject, so the
  refusal message now names the rule; narrowing the choices on the screen is left for the usability pass.

Still open from the Minor table: A3, A5, A6, L3, L4, L6, L7, L8, F4, F6 (left for later).

### The three rule decisions (owner, 7 Dec)

- **L5, reassigned task:** intended. The new owner of a task reads what the earlier owner submitted. No change.
- **F2, drafts:** intended. People who review forms or approve or pay vouchers keep reading drafts that are not yet
  submitted, so HR can help and can take over when a filler leaves. No change.
- **F2, a check about yourself:** hidden. The reviewers' read policy (`hr_reads` on assignments and submissions) now
  leaves out a form whose subject employee is the reader; revisions, files and events follow. Vouchers are left out
  of this (their "subject" is the requester). The filler still reads it through `own_rows`.
- **F5, checking yourself:** refused. A supervision check cannot be assigned to, reassigned to, or started by the
  employee it is about (`form_filler_is_subject`). Other forms about an employee, such as a declaration about
  oneself, are not affected. Checks assigned earlier are not touched.

Both changes are in `20261207060000_check_subject_rules`, on the TEST database only, with tests in
`tests/db/internal-forms.test.ts` that failed before it and one that checks the three replaced functions changed
only by their marked line.

Test database: 77 migrations; pending for release: 20. Full suite: 959.

### Functions and policies reviewed

Every object below was read line by line in its latest definition. "OK" means no finding; a code refers to the tables
above.

**Attendance and employees**

| Object | Verdict |
|---|---|
| `app_has_permission`, `att_org_timezone`, `time_zone_names` | OK |
| `guard_shift` | A1 |
| `record_shift_change`, `shift_snapshot`, `shift_changes` append-only and no-truncate triggers | OK (A5) |
| `guard_shift_pattern`, `att_standard_period`, `app_apply_standard_shifts`, `app_generate_standard_shifts` | OK |
| `att_sync_standard_shifts` | OK (A3) |
| `app_remove_old_attendance_device_data` | OK |
| `guard_attendance_record`, `record_attendance_change`, `block_attendance_change_updates`, `block_attendance_truncate` | OK |
| `att_snapshot` | A5 |
| `att_say`, `att_lock_employee`, `att_can_work_on`, `att_check_period`, `att_match_shift`, `att_is_abandoned`, `att_clean_ip`, `att_clean_agent`, `att_me`, `att_require_hr`, `att_supersede_requests` | OK |
| `att_apply_correction` | A4 |
| `app_clock_in`, `app_clock_out`, `app_break` | OK |
| `app_request_attendance_correction`, `app_withdraw_attendance_correction`, `app_decide_attendance_correction` | OK |
| `app_hr_record_attendance`, `app_hr_correct_attendance`, `app_hr_void_attendance` | A2 |
| `guard_employee_status`, `guard_employee_manager` | A1 |
| `record_employee_assignment`, `close_employee_assignment`, `app_my_employee_id` | OK |
| Policies and grants on `shifts`, the four attendance tables, `employee_shift_patterns`, `shift_changes` | OK |
| Policies on `employees`, `outlets`, `designations`, `employee_assignments` | A8 |

**Leave, tasks and the maintenance identity**

| Object | Verdict |
|---|---|
| Policies, grants and triggers on `leave_types`, `holidays`, `leave_ledger`, `leave_requests`, `leave_request_days` | OK |
| `leave_seed_types`, `seed_leave_types_for_new_org` | OK |
| `leave_balance`, `leave_available`, `leave_lock_employee`, `leave_require`, `leave_me`, `leave_type_of`, `leave_check_request`, `leave_other_approver_exists`, `leave_count_days`, `leave_day_weights`, `leave_on_full_leave`, `leave_refill_standard_shifts`, `leave_cancel_shifts` | OK |
| `leave_approve` | L3 |
| `app_request_leave`, `app_withdraw_leave`, `app_decide_leave`, `app_hr_record_leave`, `app_leave_preview`, `app_who_is_off` | OK |
| `app_cancel_leave` | OK (L4, L7) |
| `app_adjust_leave` | L1 |
| `app_leave_housekeeping` | L2, L8 |
| Policies on `tasks`, `task_events`, `task_submissions`, `task_evidence` | L5 |
| `task_resources`, `task_reminders`, `block_task_history_updates`, `task_proof_ok`, outlets policy `own_task_outlet` | OK |
| `task_require`, `task_lock`, `task_require_owner`, `task_active_employee`, `task_active_outlet`, `task_text`, `task_today`, `task_owner_login`, `task_owner_with_login`, `task_reviewers`, `task_notify`, `task_event`, `task_check_four_eyes` | OK |
| `task_file_ok` | L6 |
| `app_assign_task`, `app_start_task`, `app_add_task_note`, `app_review_task`, `app_cancel_task`, `app_remove_task_resource`, `app_submit_task`, `app_add_task_resource`, `app_edit_task`, `app_task_housekeeping` | OK |
| `app_mode`, and the EXECUTE grants of the seven housekeeping functions (only `hr_maintenance`) | OK |

**Form builder, internal forms and vouchers**

| Object | Verdict |
|---|---|
| `guard_form_template`, `block_form_version_changes`, `block_form_version_truncate`, `guard_job_application_form` | OK |
| `form_require`, `form_lock`, `form_check_title`, `form_check_fields`, `form_check_publish`, `form_json_max`, `form_is_day`, `form_int_between`, `form_check_answers_size`, `form_number_abs_max`, `form_number_in_range` | OK |
| `form_check_settings` | F7 |
| `app_form_create_template`, `app_form_save_fields`, `app_form_publish`, `app_form_archive`, `app_form_restore`, `app_form_delete_template`, `app_form_update_template` | OK |
| Policies `form_readers`, `fillers_read` | OK |
| `block_internal_form_changes` and the append-only triggers | F4 |
| `iform_require`, `iform_require_published`, `iform_require_raiser`, `iform_require_editable`, `iform_version_fields`, `iform_empty`, `iform_event`, `iform_notify`, `iform_reviewers`, `iform_template`, `iform_lock_submission`, `iform_lock_in_order`, `iform_check_answers`, `iform_next_number` | OK |
| `iform_subject_label` | F5, F7 |
| `app_iform_start`, `app_iform_save_draft`, `app_iform_add_file`, `app_iform_start_own`, `app_iform_cancel` | OK |
| `app_iform_assign`, `app_iform_reassign` | F5 |
| `app_iform_remove_file` | F3 |
| `app_iform_submit`, `check_voucher_revision` | F1 |
| `iform_note`, `iform_title`, `iform_lock_assignment`, `iform_cancel_draft_of`, `app_iform_review`, `app_iform_request_changes`, `iform_decision`, `iform_refuse_own`, `app_iform_cancel_assignment`, `app_iform_housekeeping` | OK |
| Policies `hr_reads`, `own_rows`, `with_submission`, `with_record`, `voucher_readers` | F2 |
| `voucher_label`, `voucher_refuse_self`, `voucher_approvers`, `voucher_lock`, `voucher_decision`, `voucher_amount_text`, `voucher_tell`, `voucher_check_payment` | OK |
| `app_voucher_raise_for`, `app_voucher_correct_payment`, `app_voucher_waiting_for_approver`, `app_voucher_approve`, `app_voucher_reject`, `app_voucher_request_changes`, `app_voucher_mark_paid` | OK |
| `iform_set_needs_payment`, `iform_keep_needs_payment`, `voucher_notice_body`, permission seed rows | OK |
| `prisma/extra-constraints.sql` | F6 |

### Checked and found correct (all three reviews)

- Identity and organisation come from the session in every `app_*` function; every id passed in is looked up inside
  that organisation, and a foreign id gives the same answer as a missing one.
- Every SECURITY DEFINER function sets `search_path`; helpers and triggers are not callable by the app account; only
  the `app_*` entry points are granted. Housekeeping functions run only as `hr_maintenance` in maintenance mode.
- Permission keys are used throughout, except A8.
- Separation of duties holds for leave decisions, task reviews and vouchers (nobody approves or pays their own; an
  approval is tied to the revision the approver saw). The exceptions are A2 and L1.
- Ledgers and histories are append-only; lock order is consistent inside each module (the one cross-module cycle is A3).

### Not covered by WP1

Nothing was run by the reviewers. Every finding has now been checked by the main session (7 Dec): the four Important
ones by test, the Minor ones by reading the code. A3 (deadlock) and L7 (whole-organisation rota fill inside a request)
are confirmed as code paths; neither has been reproduced, which would need a two-connection and a load test.

## WP2. Security pass over the application and operations code (7 Dec 2026)

Read-only, on `main` at `aeb40da`. Nothing was changed and no script was run; `npm audit` is the only command.
Two independent read-only reviews (operations scripts; every page, API route and Server Action), with the Important
findings and a sample of the Minor ones checked against the code by the main session. Client-IP parsing, uploads and
downloads were read by the main session.

**Result: no Critical finding. 5 Important, 23 Minor.** No page, route or action was found without a session check and
a permission-key check; no check by role name; no bare database client with outside input beyond the auth layer and
the two documented invitation functions. Four of the five Important findings concern backups and settings on the new
server (WP4, WP8), not today's code paths. The fifth, about invitations (W1), was fixed the same day: see "W1 fixed" below.

### Important

| Id | Finding | Where | Next step |
|---|---|---|---|
| W1 | **An inviter can find out whether any email address has an account, and can create an account for an address they do not control.** The invitation link is shown to the inviter, not emailed. Opening it and submitting the new-account form answers "An account with this email address already exists" when it does; when it does not, the account is created with the password the link holder typed. Limits: 5 links per email per organisation per day, 8 attempts per link. | `src/lib/users/accept.ts` 76, 84; `src/lib/users/members.ts` 181; `src/app/invite/actions.ts` 36 | **Fixed on the TEST database, 7 Dec** (`20261207070000_invitation_email_ownership`, PR #28): the link is emailed to the invited address and never shown to the inviter. Not released |
| S1 | **Backups are not encrypted and are written with default file permissions.** A dump holds every organisation's candidate data and the password hashes. On Windows the user profile protects it; on Linux the defaults leave it readable by other accounts on the server. | `scripts/ops/db-backup.cjs` 35-36, 45, 55; `scripts/ops/storage-backup.cjs` 35, 76-78 | WP4/WP8: owner-only folder and files; encrypt before a copy leaves the server |
| S2 | **Backups are kept only on the machine that holds the database.** Losing the server loses both. | `scripts/ops/backup-daily.cjs`; `db-backup.cjs` 35 | WP4/WP8: an encrypted copy elsewhere, covered by the same 30-day expiry |
| S3 | **The backup folder setting is read four different ways.** The two backup scripts load it from settings files; expiry and the status check read only the process environment. Set in a file, backups go to one folder while expiry and status look at the default one: old backups are then never deleted (the 30-day promise) and status reports stale. | `scripts/backup-expiry.ts` 41; `scripts/ops/backup-status.cjs` 10; `db-backup.cjs` 25, 35; `storage-backup.cjs` 27, 34 | WP8: one shared way to find the folder; set it in the service definition |
| S4 | **The retention job can look at a different file folder than the app.** It reads only `.env` and `.env.maintenance`; the app also reads `.env.production` and `.env.local`. With the storage folder set in one of those and an old copy of the default folder still present, the job deletes nothing real and still records the files as removed. | `scripts/privacy-retention.ts` 24-32; `src/lib/recruitment/storage.ts` 65-67, 86-93; `src/lib/recruitment/retention.ts` 81-95 | WP8: require the storage folder explicitly for the job and fail when it is not set |

### W1 fixed (7 Dec, PR #28, merged into main at `086b105`)

Owner decision: send the link by email. What changed:

- The one-time, seven-day link is emailed to the invited address and returned to nobody. The inviter sees only a
  confirmation, so they can no longer open the link to probe for an account or create one for someone else.
- A new account can only be made from that link. An existing account must sign in, and its email must match.
- `users.email_verified_at` records the proof. Only the two acceptance functions set it, and only for an emailed
  invitation. Accounts that existed before have never proved their address and stay empty.
- With no email service (`EMAIL_PROVIDER=none`, the default) invitations are switched off.
- A link shown on screen (`INVITATION_TEST_LINKS=on`) is for testing only: settings validation allows it only on a
  database named `*_test`, and the database refuses an open one anywhere else.
- Limits are unchanged: 5 links per address per organisation per day, 8 attempts per link, one neutral answer for
  expired, revoked, used and unknown links.

Checked: 15 database tests that failed before the migration, plus tests of the email text, the settings and the
mail sender (it refuses an unencrypted connection). A real invitation was emailed through the organisation's own
mail service on the test site and accepted; the test database recorded it as emailed and the address as proven.

For the release (WP7, WP8):

- The migration **closes every invitation that is still open**, because those links were handed over by their
  maker. They must be sent again by email.
- The mail settings (`EMAIL_PROVIDER`, `EMAIL_FROM`, `SMTP_*`) must be in the server's environment file first, or
  nobody can be invited.
- The mail password is a secret on the server like the database passwords: owner-only file, never in the repository.

Not covered: the database's refusal of handed-over links outside a test database cannot be run on a test database
(it depends on the database's own name); the test checks the rule's text. One full test run in four had a single
unexplained failure (a role-change test waited 101 seconds); it was not reproduced.

Test database: 78 migrations; pending for release: 21. Full suite: 984.

### Minor

| Id | Finding | Where | Next step |
|---|---|---|---|
| W2 | Sign-in and public-application limits count each IPv6 address apart; the screening link counts a /64. One IPv6 subscriber can step round the per-address limits (the per-email ones still apply). | `src/lib/auth/throttle.ts` 94-96; `src/lib/recruitment/abuse.ts` 80; compare `src/lib/forms/screening-rules.ts` 54 | Use `rateAddress` in all three |
| W3 | With no trusted proxy configured the client address is unknown, so per-address limits are off and audit rows carry no address. Correct for today; on the server it must be set to match the reverse proxy, which must append to (not pass through) the forwarded header. | `src/lib/security/client-ip.ts`; `.env.example` 16-18 | WP8 checklist |
| W4 | "My account" shows the error page to a signed-in person who has no organisation yet (the link is in the user menu for everyone). | `src/app/(app)/me/page.tsx` 36-40; `src/lib/users/self.ts` 33 | Explain, as the dashboard does |
| W5 | A form in the inbox and a voucher page have no permission check of their own; a person without the permission, or without an organisation, gets the error page rather than "no access". The lib and row-level security still refuse. | `forms/inbox/[submissionId]/page.tsx` 33-40; `vouchers/[submissionId]/page.tsx` 34-42 | Same guard as the sibling pages |
| W6 | Opening an assignment has no error handling: an assignment cancelled a moment earlier gives the error page instead of a message. | `src/app/(app)/forms/internal-actions.ts` 57-63 | Handle like the other actions |
| W7 | The public application form tells anyone that a given email has already applied to a given job. | `src/lib/recruitment/applications.ts` 119; `src/app/careers/actions.ts` 66 | Owner decision: neutral answer, or accept |
| W8 | Several actions parse the form, and one reads an uploaded resume (up to 5 MB), before checking the session. Nothing is exposed. | `recruitment/application-actions.ts` 21-34; `recruitment/actions.ts` 61-63; `forms/actions.ts` 32-34; `tasks/actions.ts` 44 | Check the session first |
| W9 | The recruitment job actions carry their own copy of the session and failure helpers. Same behaviour today. | `src/app/(app)/recruitment/actions.ts` 22-58 | Use the shared helpers |
| W10 | A download link opened from another site still downloads and writes an audit row (nothing is readable by that site). | the four `/api/*` file routes and `/api/reports` | Optional: refuse cross-site requests |
| W11 | `npm audit`: 14 reports, none in code that serves requests. Ten in test and lint tools (vitest 3.2.4, typescript-eslint). Four through the Prisma command-line tool (`effect`, `cross-spawn`), which runs migrations with our own settings; the offered fix is a downgrade to Prisma 6 and is not wanted. | `package.json` | Separate decision: vitest patch update; watch Prisma releases |
| S5 | The retention job checks its account name but not which database it is on. | `src/lib/maintenance-env.ts` 29-35 | Print database and storage folder at the start |
| S6 | Backup expiry deletes by file-name pattern in whatever folder it is given, with no marker file. In a shared folder it would delete other programs' `.dump` files. | `scripts/backup-expiry.ts` 32, 55 | Marker file in the backup folder |
| S7 | "Newest verified backup" is judged by file time and the presence of a checksum file; the checksum is not recomputed. Copying backups to the new server resets their age. | `scripts/backup-expiry.ts` 29-30, 46; `scripts/ops/backup-status.cjs` 13-14 | Recompute; put the time in the name |
| S8 | A backup can outlive a removal by about 31 days, not 30. | `scripts/backup-expiry.ts` 25, 36 | 29-day cut-off, or say 31 in the notice (WP6) |
| S9 | Restore checks leave a copy of the real database behind unless told to drop it. Whether one still exists on the present server is not checked here. | `scripts/m2-ops/m2-real.cjs` 206; `scripts/tz-ops/tz-restore-verify.cjs` 146-151 | Owner or deployment session: look for `hr_recruitment_restore_%` |
| S10 | The timestamp-correction report in the backup folder is never expired; it lists row ids, including of people since removed. | `scripts/tz-ops/tz-ops.cjs` 258-261 | Delete or archive by hand |
| S11 | `set-password` and `list-users` act on whichever database the owner connection points at, without saying which or checking. | `scripts/set-password.ts` 67-72; `scripts/list-users.ts` 19-21 | Same guard as the release scripts |
| S12 | The owner password reaches `pg_dump` through the environment (not the command line). | `scripts/ops/db-backup.cjs` 34, 45 | Password file with owner-only rights |
| S13 | The daily backup runs as the owner account. | `scripts/ops/db-backup.cjs` 24-29 | A read-only backup account |
| S14 | The one-time correction and release helpers are still under `scripts/`. They cannot be rerun: each refuses on what is now in the database. | `scripts/tz-ops/`, `scripts/m2-ops/` | Move to an archive folder |
| S15 | Two check scripts print a raw error message (host and user, not the password). | `scripts/verify-db-roles.ts` 95; `scripts/verify-db-extra.ts` 171 | Print the error name |
| S16 | The test site uses the real `AUTH_SECRET` (its sessions are in the test database, so nothing crosses). | `scripts/dev-testdb.mjs` 65-72 | Optional test-only secret |
| S17 | The release scripts hold the list of one release's migrations (19); 20 are now pending. They refuse to run until the list is brought up to date. | `scripts/ops/release-migrate.cjs` 22-42 | WP7 |

### For the hosting move (WP8), from the scripts review

- `db-backup.cjs` and `tz-backup.cjs` look for `pg_dump.exe` under `C:\Program Files\PostgreSQL`.
- The scheduled jobs are Windows Task Scheduler and PowerShell; the only failure alert is a pop-up window, which nobody
  sees on a server. Single instance, the two-hour limit and catch-up after downtime need equivalents.
- `privacy:retention` and `backup:expiry` run through `tsx`, so development packages must be installed on the server.
- `release-migrate.cjs` needs `git` and the repository's `.git` folder.
- The default backup folder is the home folder of whoever runs the job.

The session writing the Linux server scripts (branch `m7/server-setup`) changes some of these files; S1 to S7 and this
list are for that work. This pass read `main`, not that branch.

### Sweep: pages, API routes and Server Actions

Every row was read for three things: the session is re-validated in the file itself, a permission key is checked (in
the page or in the lib function it calls), and the database is reached through a context-bound client.

| Area | Files | Session | Permission | Client | Gaps |
|---|---|---|---|---|---|
| Shell, dashboard, account, notifications | 3 pages, 1 layout | all | all | `staffDb` | W4 |
| Attendance | 7 pages, 15 actions | all | page and lib | `staffDb` | none |
| Employees | 5 pages, 5 actions | all | page and lib | `staffDb` | none |
| Interviews | 4 pages, 5 actions | all | page and lib | `staffDb` | none |
| Leave | 6 pages, 9 actions | all | page and lib | `staffDb` | none |
| Recruitment | 11 pages, 12 actions | all | page and lib | `staffDb` | W8, W9 |
| Reports | 2 pages, 1 route | all | `report:read` | `staffDb` | none |
| Tasks | 3 pages, 12 actions, 2 routes | all | page and lib | `staffDb` | W8 |
| Users | 1 page, 4 actions | all | key-based rules | `staffDb` | none |
| Forms and vouchers | 12 pages, 22 actions, 1 route | all | page and lib, except two pages (lib only) | `staffDb` | W5, W6, W8 |
| Sign-in API | 5 routes | n/a or checked | n/a | auth layer | none; same-site check on all four that change state |
| Documents | 1 route | checked | `document:read` | `staffDb` | none |
| Careers (public) | 3 pages, 1 action | public | trap field, signed form token, limits | `publicApplyDb` | W7 |
| Screening link (public) | 1 page, 3 actions | link token | limits per link and address | `candidateFormDb` | none |
| Invitation (public) | 1 page, 2 actions | link token; join needs a session | checked again in the database | two narrow database functions | W1 |

A signed-in person with no organisation: the dashboard explains what to do; every other page shows "no access",
except the three pages in W4 and W5, which show the error page.

### Checked and found correct

- Client address: forwarded headers are ignored unless a number of trusted proxies is configured, and the address is
  taken from the proxy's end of the list.
- Uploads: the type is decided from the file's content, never its name; size is checked before the file is read; the
  name on disk is a random id under a fixed folder pattern, so nothing a person typed becomes part of a path.
- Downloads: all four routes re-check the session, send the file as an attachment with `nosniff` and a sandboxing
  policy, never cache, and answer "not found" alike for missing, foreign and hidden files. Every download is audited.
- Errors: no page, action or route returns database text; unexpected errors are logged by name only, and the logger
  redacts secret-looking keys and long tokens.
- Scripts: none was found that could reach the wrong database through a default, print a password or connection
  string, or delete outside what it lists. The test-site launcher refuses anything but the test database on this
  machine. The timestamp correction refuses to run again.

### Not covered by WP2

Nothing was exercised in a browser (that is WP3). The reviewers read the top of each page (session and permission)
and the lib function behind it, not every line of markup. The Linux scripts being written on `m7/server-setup` were
not read. Whether leftover restore copies or the correction report exist on the present server (S9, S10) was not
checked, because that means looking at the real server.

## WP3. Browser checks of every module, as each role (7 Dec 2026)

Run on the test site (`npm run dev:testdb`, `http://localhost:3001`, test database only, 78 migrations, code equal to
`main` at `882b68b`), in the organisation "Rehearsal Org", as Super Admin, HR Manager and Employee, signed out, and
from a second organisation ("Rehearsal Org Two"). Nothing was fixed in this pass; B1, B3, B4 and B5 were fixed afterwards (see "After the pass" below). No Critical
or Important finding.

**Result: every flow that was run works; every refusal held; the second organisation saw nothing. Six Minor
findings (B1 to B6). Five rows could not be run in a browser and are marked "Not run".**

How it was checked:

- **Page sweep.** Signed in as each role, every page and export address was requested and the answer read: 55
  addresses (39 list or form pages, 16 record pages using real record ids from Rehearsal Org) and the 5 report exports.
- **Flows.** The flows in the table were then done by hand in the browser, start to finish, with test data named
  "WP3 ...".
- **Refused on the server** means the server itself answered "You do not have access", "not found", 401, 403 or 404
  to a direct request for the address. It is not about a hidden menu item.

### Page sweep

| Who | Pages that opened | Refused by the server | Report exports | Files |
| --- | --- | --- | --- | --- |
| Super Admin | 55 of 55 | none (all allowed) | 5 of 5 download as CSV | resume, task evidence and voucher receipt download |
| HR Manager | 55 of 55 | none (all pages allowed; see the note) | 5 of 5 download | task evidence and voucher receipt download |
| Employee (two accounts) | 8 own pages: dashboard, account, notifications, attendance, leave, who is off, tasks, my forms | 44 pages "You do not have access"; 3 record pages of other people "not found" with nothing shown | all 5 refused (403) | not tried with another person's file |
| Signed out | sign-in, careers pages, invitation and screening links | every staff page sends you to sign-in | 401 | all four file addresses 401 |
| Super Admin, switched to the second organisation | its own pages | 17 of 17 record pages of Rehearsal Org "not found"; 18 lists show none of its names | export contains zero rows | task evidence and voucher receipt 404 |

Note on the HR Manager: it may open every page. What it may not do is inside the pages: on Users it has no
"Change role" control and can invite Employees only. That the server refuses a forged role change is covered by
the database tests, not by this pass.

### Checklist

| # | Area | Flow | Result |
| --- | --- | --- | --- |
| 1 | Sign-in | Sign in (three roles) | Pass |
| 2 | Sign-in | Wrong password | Pass: one neutral message |
| 3 | Sign-in | Sign out; every page then asks for sign-in | Pass |
| 4 | Sign-in | Switch organisation and back | Pass |
| 5 | Sign-in | Change password | Not run: it would change a shared test account's password |
| 6 | Sign-in | Expired session | Not run: needs the idle time to pass; covered by tests |
| 7 | Users | Invite (test link shown, marked TEST ONLY) | Pass |
| 8 | Users | Accept as a new account | Pass (but see B1) |
| 9 | Users | Accept with an existing account | Not run in this pass; covered by the database tests |
| 10 | Users | Change role | Pass |
| 11 | Users | Deactivate; the account then cannot sign in | Pass: same neutral message as a wrong password |
| 12 | Recruitment | Create a job, publish it | Pass |
| 13 | Recruitment | Public application on /careers, signed out, with a resume | Pass: reference number shown |
| 14 | Recruitment | Application and candidate pages, resume download | Pass |
| 15 | Recruitment | Screening link: create, answer signed out, link dead after one use | Pass |
| 16 | Recruitment | Removal: blocked while an application is open; after withdrawing, removed for good | Pass: resume 404, name gone from lists and from the application |
| 17 | Interviews | Schedule with two interviewers and an evaluation form | Pass |
| 18 | Interviews | Feedback, evaluation form, independence rule | Not run: feedback opens only once the interview has started. The page shows the rule's wording. Covered by tests |
| 19 | Employees | Create | Pass |
| 20 | Employees | Link to an account | Pass |
| 21 | Employees | Add a department; a duplicate name is refused with a message | Pass |
| 22 | Attendance | Clock in, break, end break, clock out | Pass |
| 23 | Attendance | Correction request; HR rejects without a note (refused), then approves | Pass |
| 24 | Attendance | Add a shift to the rota; it shows on the employee's dashboard | Pass |
| 25 | Leave | Request; balance shows it as waiting | Pass |
| 26 | Leave | HR approves | Pass |
| 27 | Leave | Add a holiday; a duplicate is refused with a message | Pass (but see B2) |
| 28 | Tasks | Assign; the employee is notified | Pass |
| 29 | Tasks | Start, submit with a written answer and a PDF; the PDF downloads | Pass |
| 30 | Tasks | HR approves with a rating | Pass |
| 31 | Reports | Five reports on screen and their five exports | Pass |
| 32 | Forms | Build a form, add a question, save, publish | Pass |
| 33 | Forms | Preview and assign pages | Opened only |
| 34 | Forms | Voucher: employee raises it with a receipt | Pass |
| 35 | Forms | Voucher: HR approves and marks it paid | Pass |
| 36 | All | Second organisation sees nothing | Pass (see the sweep) |
| 37 | All | Phone width (375 px), 36 pages | 32 fit; 4 scroll sideways (B3) |
| 38 | All | Console errors | None except those of B1 and B2 |

### Findings (all Minor)

| # | Finding | Where | Suggested fix |
| --- | --- | --- | --- |
| B1 | **Accepting an invitation fails with a server error if "Create my account" is pressed before the page's script has loaded** (slow phone or connection). The page tells the browser to send no referrer, to protect the link. A plain form post then carries no origin, and the framework refuses it as a forged request (HTTP 500). With the script loaded it works. Nothing is created, and the link still works afterwards | `src/app/invite/[token]/page.tsx` | Use `same-origin` as the referrer policy (still hides the link from other sites), or keep the button disabled until the script is ready |
| B2 | **Adding a holiday on a day that already has one shows the full-page error screen, when the form is posted before the page's script has loaded.** With the script loaded, the proper message appears ("There is already a holiday on that day"). Nothing is saved either way. Seen only on this form; the same early post of a duplicate department showed its message correctly. Cause not found: the server log shows a framework error while reading the session cookie after the refused action. Screenshot: `wp3/holiday-error-screen.jpg` | `/leave/setup`, `saveHolidayAction` | Find the cause first. Check the other forms on Leave set-up the same way |
| B3 | **Four pages scroll sideways as a whole on a phone**, because a wide table or button row has no scroll area of its own: Users (758 px), Employees (741 px), the pipeline board (1376 px) and a job's page (425 px; the "View all" button is cut off). All remain usable. Screenshots: `wp3/phone-users.jpg`, `wp3/phone-employees.jpg`, `wp3/phone-pipeline.jpg`, `wp3/phone-job.jpg` | the four pages | Give the tables and the board their own sideways scroll; let the job's buttons wrap |
| B4 | A voucher shows its date as typed (`2026-12-07`) while every other date reads "7 Dec 2026" | voucher and form answer pages | Format date answers like other dates |
| B5 | While clocked in on a day with no shift, the clock card shows a later day's shift under the heading "Planned shift" | `/attendance` | Say "Next shift" unless the shift is today's |
| B6 | Users shows each person's last sign-in. For someone who belongs to two organisations, each one's admin sees the time of a sign-in that may have been to the other | `/users` | Decide whether that is acceptable; otherwise record the last sign-in per organisation |

One more observation, not a fault in the application: the test site in a hidden browser panel does not finish
loading its scripts, so the first forms of this pass were posted as plain forms. They worked (job, task, employee,
shift, department). That is how B1 and B2 were found; both were then confirmed with the script loaded.

### After the pass: B1, B3, B4, B5 and B6 fixed on the test site (7 Dec)

B1 to B5 needed no migration and no database change; B6 has one migration (below). Each fix was checked again in
the browser on the test site.

| # | State | What changed | Checked |
| --- | --- | --- | --- |
| B1 | **Fixed** | The invitation and screening-link pages now send the referrer policy `same-origin` instead of `no-referrer` (`src/lib/security/headers.ts` and both pages). The link is still never sent to another site; a plain form post to the same site now carries its origin, so the framework accepts it | A new test invitation was accepted by a plain form post (no script): the account was made and the dashboard opened. Before, this was HTTP 500 |
| B2 | **No change to the application** | Cause found: a fault in the framework's development mode. After a plain form post whose answer is a message rather than a redirect, reading the session cookie throws ("This is a bug in Next.js"). It is not special to holidays: the same screen appears on the invitation page when a plain post is refused (for example a password that breaks the rules). The code path that throws runs only in development mode | By reading the framework's code only. **Not yet seen on a production build: check there (WP5 or WP7)** |
| B3 | **Fixed** | Tables already had their own sideways scroll; the page still grew because hidden screen-reader labels inside them escaped the scroll area. Every such scroll area is now their anchor (19 places). The job page's buttons may now wrap | At 375 px, Users, Employees, the pipeline board and the job page are all exactly 375 px wide |
| B4 | **Fixed** | Date answers and a voucher's "spent on" and "paid on" dates read "7 Dec 2026" (`formatDay`) | Voucher list and voucher page show no date in the typed form |
| B5 | **Fixed** | The clock card says "Planned shift" only when the shift has started or is today's; otherwise "Next shift" | Clocked in on a day with no shift: "Next shift: 9 Dec 2026" |
| B6 | **Fixed on the TEST database** | Owner's decision: record it per organisation. See "B6 fixed" below | Users page on the test site; four database tests |

Tests: two new unit tests for the date wording, the headers test and the payment-line test updated. Full suite 986,
all passing; types and lint clean.

Not covered: a real slow phone (the early post was made by submitting the form without its script); other
browsers; B2 on a production build. The re-check added one more test account,
`wp3.recheck.20261207@example.test` (Employee, Rehearsal Org).

### B6 fixed (7 Dec, migration `20261207080000_member_last_sign_in`, TEST database only)

- Each membership now has its own last sign-in (`organization_members.last_sign_in_at`). The Users page shows
  only that and no longer reads the account-wide time. "My details" still shows a person their own.
- The database writes it itself, from a trigger on sessions: when a session starts in an organisation (sign-in,
  accepting an invitation as a new account) and when one is moved to an organisation (accepting while signed in,
  switching organisation). The sign-in functions were not changed.
- The application's account cannot write it, even as a Super Admin (a guard trigger refuses).
- People who already exist: someone with exactly one membership gets the account's time copied over. Someone
  with several starts empty, because the old time cannot be assigned to one organisation; the page says
  "None recorded" until their next sign-in.

Checked: four database tests (sign-in recorded for the organisation it starts in and no other; a switch is
recorded in the new organisation only; each organisation's admin sees only its own; the application's account is
refused). They failed before the migration. An independent review found nothing Critical or Important.

Not covered by a test: the two invitation-acceptance paths (they use the same trigger; checked by reading), the
copy for existing people, and a rare clash the review noted: suspending someone at the same moment they switch
into that organisation can make the database cancel one of the two actions, which is then simply tried again.

Test database: 79 migrations; pending for release: 22.

### Not covered by WP3

- Rows marked "Not run" above (5, 6, 9, 18) and "Opened only" (33).
- Forged requests to Server Actions by a role that lacks the permission. The pages were refused; the actions were
  reviewed in WP2 and are covered by the database tests, but were not attacked from the browser here.
- An Employee opening another Employee's file by its address. Other people's record pages were refused; the file
  addresses themselves were tried only signed out and from the second organisation.
- An HR Manager account in the second organisation (the check used a Super Admin, which sees the most).
- A production build. This was the development server; timings and the B1/B2 window differ there.
- Real phones and other browsers. Phone width was emulated at 375 px in one browser.

Test data left in the test database by this pass: job "WP3 Check Barista", form "WP3 check form", department
"WP3 Check Dept", holiday 26 Dec "WP3 check holiday", employee TTC-WP3, account `wp3.invitee.20261207@example.test`
(deactivated), task "WP3 check: count the till", voucher VCH-2026-0003, one leave request, one attendance correction
and one shift for Priya Nair. The test applicant was removed.

## WP4. Backup and restore drill (7 Dec 2026)

Run on the TEST database only (`hr_recruitment_test`, 79 migrations) and the test file store, on the Windows PC.
The real database and its backups were not read or touched. The throw-away copy
`hr_recruitment_wp4_restore_test` was created and dropped with the owner's OK.

**Result: a backup of the test database can be restored, and the restored copy is the same as its source, row for
row. Two new Important findings (R1, R2): a restore brings back neither the rights on the database itself nor the
planner statistics. Both are now steps in the runbook, `docs/runbooks/restore.md`. A third Important one (R3) was
already known from WP2 and stays open.**

### What a backup contains and where it goes

| Script | What it writes | Where |
| --- | --- | --- |
| `scripts/ops/db-backup.cjs` | A full `pg_dump` of `hr_recruitment` in custom format, plus a `.sha256`. Written under a temporary name and renamed only after `pg_restore --list` could read it | `HR_BACKUP_DIR`, otherwise `hr-recruitment-backups` in the user's home folder |
| `scripts/ops/storage-backup.cjs` | A full copy of the private file store with `manifest.json` (size and SHA-256 of every file) and its checksum; every copy is compared with its original | the same folder, `storage-private-<stamp>/` |
| `scripts/ops/backup-daily.cjs` | Runs both; fails if either failed | - |
| `scripts/ops/backup-status.cjs` | Says STALE when the newest verified dump or file copy is older than 26 hours or missing | reads the same folder |
| `scripts/backup-expiry.ts` | Deletes backups older than the retention period (30 days), half-written leftovers after one day, and always keeps the newest verified dump and the newest verified file copy, each chosen on its own | the same folder |

Not in a backup: the three database accounts with their passwords and time limits, the rights on the database
itself, the planner statistics, the settings file, and the code. The runbook says where each comes from. Two of
the accounts are created by files in `prisma/sql`; no file creates the owner account `hr_app`.

### The drill

`scripts/ops/restore-drill.cjs` (new, test databases only) does the same steps as the daily backup against the
test database, restores into a new database, compares, and drops the copy. The existing backup and
restore-verify scripts accept only the real database, so they were read, not run.

| Step | Result | Time |
| --- | --- | --- |
| Database backup: `pg_dump`, checksum, readable | 1.1 MB, 85 tables | about 1 s |
| File backup: copy and manifest | 6 files | under 1 s |
| Restore into a new database | completed without error | 2 to 9 s |
| Put back the rights on the database itself | 5 grants | under 1 s |
| Refresh the planner statistics (`ANALYZE`) | done | 2 s |
| Compare every table: row count and content | 85 tables, 3,117 rows, all the same | 1 to 2 s |
| Compare structure and rights: migration history, 913 columns, 56 enum types, 486 functions, 82 triggers, 118 policies, row-level-security flags, 310 indexes, 427 constraints, extensions, 575 owners, default privileges, per-database settings, and the application accounts' rights on tables (177), columns (1,735), functions (332), the schema, the sequence and the database | all the same | under 1 s |
| Files: copy against manifest and originals | 6 of 6 match | under 1 s |
| `prisma migrate status` on the copy | 79 migrations, "Database schema is up to date" | 3 to 14 s |
| Database test suite (`tests/db`) run against the copy | 53 files, 599 tests, all passing | under 3 minutes |
| Drop the copy | done | under 1 s |

Whole drill: 2 to 3 minutes (127 to 190 s) with the test suite. Without the test suite, 10 to 35 seconds. With today's amount of data the restore
itself is a matter of seconds; what takes time in a real loss is finding the passwords and deciding, not the commands.

### Findings

| # | Rank | Finding | Where | Status |
| --- | --- | --- | --- | --- |
| R1 | **Important** | **A restored database has lost the rights on the database itself.** A dump of one database does not carry them. On the plain restore the application's accounts could create temporary tables again, which `20261116010000_security_hardening` took away because it is a route to a made-up Super Admin. Seen two ways: the comparison (`hr_runtime` and `hr_maintenance`: TEMPORARY false in the source, true in the copy) and two database tests failing on the copy. Nothing written down said to repeat that step, and `scripts/tz-ops/tz-restore-verify.cjs` does not compare it | `pg_dump` without `--create`; `scripts/ops/db-backup.cjs` | **Covered in writing, not practised as written**: runbook step 6 gives the four statements and a query that must show false for both accounts. The drill copies the rights from the source instead of running those statements, and compares the result; with that, both tests pass on the copy. `db:verify-extra` first only printed a note about temporary tables; since 9 Dec it fails when PUBLIC, `hr_runtime` or `hr_maintenance` can create them (checked against a plain restore of the test database, where it would fail, and the test database itself, where it passes) |
| R2 | **Important** | **A restored database has no planner statistics and can be much slower.** Of three runs of the database tests on a copy without `ANALYZE`, one took 2 minutes, one 18 minutes with 3 tests timing out, and one 104 minutes with 19 failing; the PC was also short of memory in the slow runs. With `ANALYZE` after the restore: under 3 minutes, all passing, on every run. These runs were not a controlled measurement, so how much of the slowness was the missing statistics and how much the memory is not known; `ANALYZE` after a restore is standard practice and costs 2 seconds | `pg_restore` | **Covered**: runbook step 6 and a step in the drill |
| R3 | Important (known: S1, S2) | Backups are not encrypted and stay on the machine that holds the database | WP2 | Open. The server version on `m7/server-setup` (owner-only files, an encrypted off-server copy) is written but uncommitted and has never run |
| R4 | Minor | The database accounts, their passwords and time limits, and the settings file are in no backup | - | Recorded in the runbook. The owner needs them in a password manager |
| R5 | Minor | The dump and the file copy are taken one after the other while the application runs, and `backup-status` picks the newest of each on its own. A file uploaded between the two is in one and not the other | `scripts/ops/backup-daily.cjs`, `backup-status.cjs` | Open. Small window; the runbook says to take both from the same run |
| R6 | Minor | Nothing checks that every file the database points to is in the file copy. On the test database 14 of 19 are not, which is expected there (rows made by automated tests whose files never existed). The number for the real store is not known | `scripts/ops/storage-backup.cjs` | Open. The drill prints the count; the daily backup could do the same |
| R7 | Minor | The backup and restore-verify scripts look for `pg_dump.exe` and `pg_restore.exe` under `C:\Program Files` and so run on Windows only | `scripts/ops/db-backup.cjs`, `scripts/tz-ops/tz-restore-verify.cjs` | Open for WP8. The drill script is written to find the tools on either system; it has run on Windows only |

Two differences that are not faults: a restored CHECK rule is printed back with fewer brackets (same rule; the
comparison leaves brackets out for the 131 CHECK rules only, and compares every other constraint exactly), and the
first run of the drill stopped on a mistake in its own comparison query, which was fixed.

Limits of the drill's comparison: because brackets are left out, a change in how a CHECK rule groups AND and OR
would not be seen by the comparison (the table contents and the database tests on the copy cover that); rights are
compared for `hr_runtime`, `hr_maintenance` and PUBLIC, not for other accounts.

The three WP4 files were reviewed independently before the commit. The review found two wrong statements in the
first draft of the runbook (that `db:verify-extra` fails when step 6 is skipped, and that the role files create all
three accounts) and gaps in the drill script; all were corrected and the drill was run again. On 9 Dec `db:verify-extra` was changed to fail when step 6 is missing.

### Not covered by WP4

- A backup of the real database, or a restore of one. By rule this pass used test data only.
- A restore onto another machine or another PostgreSQL version, where the accounts do not exist yet (runbook step 4
  is written from the files, not practised).
- The hosted Linux server and the off-server copy. This drill proves the method on the PC; the first run on the
  server is the WP8 rehearsal.
- The time with real amounts of data. The test database is about 1 MB.
- Most of the runbook as written. The drill practised the restore command (step 5), `ANALYZE` (step 6) and the
  comparison. Not acted out: picking a pair and checking its checksum with the runbook's commands (steps 1, 2),
  moving the broken database and files aside (3, 7), the four rights statements of step 6 as typed (the drill
  copies the rights from the source), the verify scripts (8), and starting the application (9 to 11).

## WP5. Monitoring: is a failure noticed? (9 Dec 2026)

Read-only survey of the code, the PC's scheduled tasks and the uncommitted Linux set-up (`m7/server-setup`), checked
by a second reader; then the smallest fixes, built and tested on the TEST database. Nothing was run against the real
database or the PC's scheduled tasks.

**Result: before WP5 only a failed housekeeping run raised an alert by itself. Now the daily job also asks the running
app whether it can serve people (database, time zone, file folder) and checks free disk space, with the same popup
and STATUS file. A failure was triggered on purpose and seen. Several signals need the hosted server and are
listed for WP8.**

### What tells the owner today

| Signal | What triggers it | Who sees it, and when |
| --- | --- | --- |
| Popup and `STATUS-<job>.txt` (PC, `scripts/ops/run-scheduled-job.ps1`) | A step of the daily job (10:00) or the sign-in check fails | The owner, on screen, only while signed in to Windows; the popup closes after an hour. A failed daily run is repeated at every sign-in until a daily run succeeds |
| Monthly step logs (`%USERPROFILE%\hr-recruitment-logs`) | Every run | Only someone who opens them |
| `backup:status` | Newest verified backup older than 26 hours | Through the popup; the only check that notices a job that never ran |
| The app's log (`src/lib/security/logger.ts`) | Errors and warnings, as JSON lines | Standard output only: on the PC whatever window started the app, on the server the journal. Nothing counts or forwards it |
| The audit log | Sign-ins, changes, invitation email failures | Super Admin only, and no page reads it |
| Server set-up (uncommitted): `HR_ALERT_PING_URL` | The daily job pings a monitor, or `/fail` | Only if a monitoring service is chosen and the address set; empty in the example |

### Failures and their signals

| Failure | Signal now | Status |
| --- | --- | --- |
| App down or crash-looping | `npm run health:check` in the daily job: no answer from `/api/health` -> FAILED, popup | **Fixed (PC).** Server: point the outside uptime check at `/api/health` instead of `/login` (which is fixed content and stays green when the database is down), and add `OnFailure=` to the units (WP8) |
| Database unreachable, or the runtime account refused | `/api/health` answers 503 `unavailable`; the log names `database` | **Fixed.** The check runs one query that reads no table, as `hr_runtime` in the public context |
| Connection not in UTC (timestamps shifted by the zone's offset) | `/api/health` 503; the log names `time_zone`. UTC is required in production and whenever `DB_SESSION_TIME_ZONE=UTC` | **Fixed** |
| File folder missing or not writable (resumes, uploads) | `/api/health` 503; the log names `file_store` | **Fixed.** This is the failure triggered on purpose. A missing folder is reported on purpose (an unmounted volume must not pass); the server guide creates it at set-up, and a new PC install must create `storage/private` before the check passes |
| Disk nearly full | `health:check`: FAILED below 10% or 2 GB free where the project, the file store and the backups live; in the daily job and at sign-in | **Fixed (PC).** Server job to call the same script (WP8) |
| Housekeeping did not run, or failed | Popup, `STATUS-<job>.txt`, `backup:status` (existed) | Covered on the PC. Server: only the heartbeat monitor, still to be chosen (WP8) |
| Sign-in attacks | `auth.login_throttled` and `auth.login_busy` in the app's log (new; no address, no email) | **Partly.** Logged, not counted or alerted; failed sign-ins are still not audited. Counting needs the server's log tools (WP8) |
| Repeated server errors | `*.action_failed`, `auth.route_failed`, Next.js's own error lines in the log | **Open (WP8).** Logged one by one, never counted |
| Invitation email failing | The inviter sees it; an `invitation.email_failed` audit row | **Open, Minor.** The owner is not told |
| Certificate or domain expiry (server) | None | **Open (WP8):** the monitoring service's certificate warning and the registrar's auto-renew; no code |
| Clock drift | None | **Open (WP8):** time sync on the server |
| A housekeeping feature reports "not installed" and the run still says OK | None | **Open, Minor** |
| A completely full disk stops the job from writing its own status (server `run-job.cjs`) | None | **Open (WP8)**; the disk check now warns well before that point |

### What was built

- `GET /api/health` (`src/app/api/health/route.ts`, checks in `src/lib/ops/health.ts`). It answers only
  `{"status":"ok"}`, `{"status":"unavailable"}` or `{"status":"busy"}`, never cached. It reads no cookie and
  touches no session. Its one query runs through a context-bound client. At most two checks run at once per process,
  and a place is held until the database query has really ended (at most 35 s), so a hanging database cannot pile
  them up.
  The reason for a failure goes to the log as `health.check_failed`.
- `npm run health:check` (`scripts/ops/health-check.cjs`): asks `/api/health` (`HR_HEALTH_URL`, otherwise `APP_ORIGIN`)
  and measures free disk space. It prints an address without its password, and changes nothing.
- `scripts/ops/run-scheduled-job.ps1`: the daily job ends with `health`; the sign-in check adds `disk` (not the
  app, which may not be started yet at sign-in). On the PC this takes effect only when the main checkout is
  updated. From then on, **if the app is not running at 10:00, the daily popup says so.**
- Two log lines for refused sign-ins, and the development request log no longer prints `/invite/<token>` addresses.

### Triggered on purpose

On the test site (TEST database), the file folder `storage/test-private` was moved aside for a moment:
`/api/health` answered 503 `{"status":"unavailable"}`, `node scripts/ops/health-check.cjs --only app` printed `FAILED app: HTTP 503`
and exited 1, and the site's log showed `{"level":"warn","event":"health.check_failed","problems":["file_store"]}`.
With the folder back, both said OK. The popup itself was not shown, because the job runner also runs the real
database's housekeeping; it uses the same exit code as every other step.

### Does the log ever contain secrets or candidate data?

The app's own log lines are clean: all of them pass only event names, error names and codes, ids and counts, and
the logger hides sensitive field names and token-like text. Three gaps outside the app's own lines:

| # | Rank | Finding | Status |
| --- | --- | --- | --- |
| G1 | Important (server) | PostgreSQL's own log records the clashing value of a unique-key error, for example an email address when an invitation or account already exists. The app catches these on purpose, so they happen in normal use | Open (WP8): set `log_error_verbosity = terse` (or `log_min_error_statement = panic`) on the server, and keep that log owner-only |
| G2 | Minor | Next.js writes an error a page, layout or Server Action does not catch to standard output in full (message and stack), outside the logger. A database error message can contain a value | Open. An `onRequestError` hook could log a redacted line instead; Next.js still prints its own |
| G3 | Minor | `/invite/<token>` addresses in the development request log and the server's Caddy error log | Development log **fixed**; Caddy filter on `m7/server-setup` to add `/invite/` (WP8) |

The change was reviewed independently from two sides, with each finding checked by a further reader. Confirmed, both
Minor: a connection that hangs without failing could hold a place for ever (fixed: at most 35 s), and a new install
reports the missing file folder (kept, documented above). Not confirmed: log flooding through the endpoint (no worse
than any public route) and the daily popup when the app is down (intended).

### Not covered by WP5

- Anything on the hosted server: nothing has run there yet. The server items above are WP8 work.
- Counting log lines, and sending an alert anywhere but the PC's screen. Both need the server and a monitoring
  service.
- The real database and the PC's scheduled tasks: not run. The new steps reach the PC only when its main checkout is
  updated.

## Leftovers, batch A: small fixes in the app and scripts (9 Dec 2026)

Branch `m7/leftovers`. No database change: no migration, and nothing was run on the real database. Checked with the
type check, lint and the full test suite on the TEST database (101 files, 1016 tests), and in the browser on the
test site (the My forms notice). An independent read-only review (two reviewers, each finding checked by a third) found no defect; its one hardening point is done.

| Item | What changed | Test |
| --- | --- | --- |
| W2 | Sign-in and public-application limits now count an IPv6 address per /64, as the screening link does. `rateAddress` moved to `src/lib/security/rate-address.ts` and is used in all three. A sign-in attempt row stores the counted address (the /64), not the full IPv6 address. An IPv4 address written as IPv6, in dotted or hex form, counts as that IPv4 address (review point). Rows written before the change hold full addresses, so for up to 15 minutes after release earlier IPv6 failures are not counted (the per-email limit still applies). | `tests/db/auth-throttle.test.ts` (20 failures spread over one /64 block the next one; another /64 is not blocked), `tests/recruitment/pipeline-rules.test.ts` |
| W4 | "My account" with no organisation explains how to join instead of showing the error page. | browser |
| W5 | The form and voucher pages check the permission first and show "no access". | type check |
| W6 | Opening an assignment that was cancelled a moment earlier returns to My forms with a notice; an expired session goes to sign-in. | browser (notice) |
| W8 | The recruitment and form-template actions check the session before parsing, and before reading an uploaded resume. `tasks/actions.ts` only copies the typed fields first (to refill a rejected form) and parses after the session check: no change needed. | type check |
| W9 | The recruitment job actions use the shared `signedInAction`, `actionFailure` and `singleString`. | existing tests |
| S5 | The housekeeping job prints the database, its account and the storage folder before it changes anything (`maintenanceTarget`, maintenance mode, reads no table). | `tests/db/maintenance-target.test.ts` |
| WP5 minor | A housekeeping part that reports "not installed" now makes the run fail (exit 2): every part is installed on a fully migrated database, so it means the wrong or an old database. | `tests/security/maintenance-env.test.ts` |
| S8 | Backups are deleted after 29 days (`DELETE_AFTER_DAYS`), so a daily run never lets one outlive the 30 days the notice promises. Runbook updated. | `tests/security/backup-expiry.test.ts` |
| S11 | `auth:set-password` needs `--database <name>` matching the database it is connected to; otherwise it says which database that is and changes nothing. `auth:list-users` prints the database first. Neither script was run. | `tests/security/target-database.test.ts` |
| S15 | `db:verify-roles` and `db:verify-extra` print only the error name and code when they cannot run (their own setup messages still show). Not run. | none (two lines) |
| A6 | The `employee.account_linked` / `account_unlinked` audit row now holds the member id and the previous one. | `tests/db/employees.test.ts` |
| F6 | `prisma/extra-constraints.sql` is marked historical (do not run); `CLAUDE.md` and the schema comments no longer call it live. | none (comments) |

Not done in this batch: G2 (an `onRequestError` hook, optional). Batch B (A3, A5, A8, L3, L4, L7, L8, F4) needs
migrations and comes next, on the TEST database only. Owner decisions (W7, W10, W11, S16) and server items stay open.

## Leftovers, batch B: database fixes (9 Dec 2026)

Branch `m7/leftovers-b`. Six new migrations, applied to the TEST database only (85 there; nothing run on the real
database). Every changed function is its applied body plus `-- BEGIN <name>` / `-- END <name>` blocks;
`tests/db/leftovers-catalog.test.ts` takes the blocks out again and compares the result with the applied source, and
checks that no app account can call the new internal functions. Before the migrations every new test failed (A3 with
"deadlock detected"); after them the full suite passes (102 files, 1026 tests), with type check and lint clean.

An independent read-only review (three reviewers, each finding checked by another) found one Minor point, reported
twice: an employee exit gave days back through `leave_credit_year` without the per-employee leave lock the year close
takes, so an exit during the 1 February close could still write days into the year just closed. Fixed in
`20261209000500_exit_leave_lock`: the exit takes that lock before it writes them (employee row first, then the leave
lock, the same order as approvals and cancellations). A second review of the fix found nothing.

| Item | Migration | What changed | Test |
| --- | --- | --- | --- |
| A5 | `20261209000000_snapshot_functions_stable` | `att_snapshot` and `shift_snapshot` are STABLE (their text follows the session time zone). | catalog test |
| A8 | `20261209000100_employee_policies_by_permission` | Outlets, designations, employees and assignments: the `hr_same_org` policies (role names) are replaced by `hr_reads` (`employee:read`), `hr_adds` and `hr_changes` (`employee:manage`); assignments get reads only, as before. The migration first checks that Super Admin and HR Manager hold both keys. | catalog test, `tests/db/employees.test.ts` |
| A3 | `20261209000200_standard_shifts_lock_order` | The rota fill takes the employees it will change (FOR SHARE, in id order) before their shifts, the same order as an exit (employee row, then shifts), so it waits instead of deadlocking. The daily fill retries an organisation up to 3 times on a deadlock or lock timeout and then logs a warning instead of failing the whole run. The app turns a deadlock message into "Someone else changed this at the same moment. Please try again." | `tests/db/leave.test.ts` (an exit holding the employee row while the fill runs: no error on either side) |
| L7 | same | Cancelling leave refills that employee's rota only (`leave_refill_standard_shifts(org, employee)`); the one-organisation form is dropped. | `tests/db/leave.test.ts` (another employee who would gain shifts gets none from the cancel) |
| L3 | `20261209000300_leave_batch_b` | Approval refuses a leave type that was deactivated or unconfigured after the request was made; rejecting still works. | `tests/db/leave.test.ts` |
| L4 | same | Days restored (cancel, exit) or adjusted into a closed year go into the current year (`leave_credit_year`: a year before last, or last year once its close has run for that person and type); an adjustment's reason says which year it was for. | `tests/db/leave.test.ts` |
| L4 review | `20261209000500_exit_leave_lock` | An exit waits for a year close in progress for that person before giving days back. | `tests/db/leave.test.ts` (the exit waits while the close holds the lock) |
| L8 | `20261209000300_leave_batch_b` | The daily leave job (`app_leave_housekeeping`) refuses a date more than 3 days back or later than tomorrow (UTC); the dated work is in `leave_housekeeping_run`, callable by the owner account only (tests use it for past dates). | `tests/db/leave.test.ts` (refused dates write nothing) |
| F4 | `20261209000400_voucher_status_guard` | One PAID payment per voucher (unique index); a correction needs an earlier payment; a trigger lets a form or voucher move only along the steps the functions use (APPROVED needs an approval of the current revision, PAID needs a payment; PAID, REJECTED, REVIEWED and CANCELLED are final), even for the owner account. | `tests/db/vouchers.test.ts` |

Test fixes found on the way: `tests/db/guard-foreign-organization.test.ts` takes out the new marked block before its
word-for-word comparison; `tests/db/auth-throttle.test.ts` no longer draws an IPv6 group with a leading 0 (the stored
/64 drops leading zeros, so about one run in eight failed since batch A).

Not checked: `prisma migrate diff` (the schema drift check) was not run in this session. The migrations change
functions, policies, one partial index and triggers, none of which the Prisma schema describes.

## WP6: privacy (17 Dec 2026)

Branch `m7/wp6-wp7`. Every factual sentence of the candidate notice (version `2026-12-2`) was compared with the code by
two readers, and each suspected mismatch was checked by another. The notice page itself was **not** changed: it is with
the legal reviewer. Proposed wording: `docs/privacy/candidate-notice-proposed-changes.md` (P1 to P9).

| What the notice says | True? | What makes it true, or the gap | Test |
| --- | --- | --- | --- |
| Only HR staff see the application, resume, notes, feedback, screening answers | Yes | Row-level security: the organisation's Super Admins and HR Managers only; files only through checked, audited downloads | `candidate-tenant-isolation`, `row-level-security`, `recruitment-applications` |
| The list of details collected | Yes, incomplete | Decision reasons and interview arrangements are missing (P2) | `pipeline-rules` |
| No date of birth, identity numbers or health information asked | Yes | No such field; screening forms refuse such questions. A resume can still contain them | `screening-forms` |
| No IP address or browser recorded when applying | Yes for the address itself | The public form writes neither to the action log. Coded fingerprints were not mentioned and not always deleted: deletion **fixed**, wording P1 | `candidate-privacy`, `screening-removal` |
| Fingerprint of a screening link visitor deleted within about a day | Yes | Daily job (`app_rform_housekeeping`) | `screening-removal` |
| Used only for the job applied for | **No** | Applications of one person are shown together (P3) | none |
| Not sold, not shared, no tracking | Yes | No analytics or sharing code exists; the rest is the owner's promise | none |
| At least 18 | Partly | The applicant's own confirmation is stored | `candidate-privacy` |
| Details and resume removed N months after the last application closed | Yes | Daily job; only once HR has closed every application (P7) | `retention-and-limits`, `candidate-privacy` |
| Backups gone within a further 30 days | Yes, one exception | 29-day cut-off; the last good backup is kept if backups stop (P4) | `backup-expiry` |
| What remains identifies nobody | **Too strong** | Name, contact details, files and free text go; reference number, dates and action log stay (P5, P6) | `candidate-privacy`, `screening-removal`, `evaluation-removal` |
| A hired person's details become employee records | **No** | Nothing is copied; the candidate record stays (P8) | none |
| You can ask what is held, or for removal | By hand | HR can view and remove; someone must answer the requests | `candidate-privacy` |
| You can ask for corrections | **Not possible in the app** | HR has no screen to correct candidate details (P9) | none |

- **Fixed:** migration `20261217000000_apply_rate_rows_daily_delete` (TEST database only, 86 there). The daily job deletes
  the coded fingerprints of the application form after an hour, as it already did for screening links.
- **A reported mismatch that was wrong:** one reader claimed an applicant's IP address stays in the action log. It does
  not: the public form passes none, and `candidate-privacy.test.ts` checks that both columns are empty.
- **Retention and removal end to end:** covered by the tests named above (rows, files on disk, action log, backup
  expiry by age). Not covered: removal from a real backup over 30 real days.
- **Employee notice:** draft in `docs/privacy/employee-notice-draft.md`, with five decisions for the owner. The largest:
  nothing about people who left is ever deleted (E1).

### Can screening and evaluations stay off if the rest is released first?

Not today. Any HR Manager can create and send a screening form or attach an evaluation form as soon as the version is
live, and taking away the permission keys would break the released checks and vouchers. A switch in the settings, off by
default, would do it: about five places refuse, and the buttons are hidden. But the new notice goes live with the code
either way, so **waiting for the legal review is simpler than a switch**. Owner's decision.

## WP7: build, start-up and release scripts (17 Dec 2026)

| Item | Result |
| --- | --- |
| Production build | Passes |
| Start-up on the TEST database (`npm run dev:testdb -- --production`, new, port 3002) | Health check ok; strict transport header on and no `eval` in the content policy; a signed-out visitor goes to sign-in; Employee (9 pages), HR Manager and Super Admin (22 pages each) all load; session cookie is `__Host-` and Secure. Checked by a script over HTTP, not in a browser |
| **B2** | **Closed.** On the production build, adding the same holiday twice by plain form posts answers the normal page (HTTP 200) with "There is already a holiday on that day" in its data, not the full-page error. That message appears when the page's script has loaded. The two test holidays were removed |
| **S17** | **Closed.** The release is described in one place, `scripts/ops/release-plan.cjs`: the 29 pending migrations, the safety stops inside them (asked beforehand), and the checks afterwards. Both release scripts use it. `tests/db/release-plan.test.ts` fails when a new migration is not in the list, and runs the "after" checks on the TEST database. **The two scripts themselves were not run**: they accept only the real database |
| **S16** | **Closed.** The test site makes its own `AUTH_SECRET` at every start |
| **W11** | Compatible patches applied (vitest 3.2.7, typescript-eslint and others; no change to what serves requests): 14 reports became 6. The rest are the test tool and the Prisma command line, whose offered fix is an older Prisma |

Found on the way: `20261207070000` closes every open invitation. The release must tell the owner to invite those people
again; the preflight now counts them.

Checked: full suite on the TEST database (103 files, 1031 tests), type check and lint clean. An independent read-only
review (one reader for the scripts and the migration, one for the documents) reported no defect.
