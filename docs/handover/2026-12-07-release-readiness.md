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
