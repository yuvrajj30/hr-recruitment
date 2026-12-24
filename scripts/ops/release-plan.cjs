// What the next release to the real database contains, and how to tell it went well. Used by release-preflight.cjs
// (before) and release-migrate.cjs (guards and after); tests/db/release-plan.test.ts runs the checks of this file on
// the TEST database and fails when a new migration is missing from the list.
//
// This release: everything after Form Builder step 3b (the last release, 3 Dec 2026, 57 migrations): screening forms
// (step 4), interview evaluations (step 5), invitation hardening and the release-readiness fixes of Milestone 7.
// After a release: move LAST_RELEASED on, empty EXPECTED_PENDING and rewrite the checks for what comes next.
//
// Every check only reads. `q(sql, params)` runs one query and returns its rows.
"use strict";

const LAST_RELEASED = "20261203000100_voucher_mode_lock";

const EXPECTED_PENDING = [
  // Form Builder step 4: candidate screening forms, and the audit fix
  "20261204000000_screening_tables",
  "20261204000010_screening_trigger_fix",
  "20261204000100_screening_builder",
  "20261204000200_screening_links",
  "20261204000300_screening_removal",
  "20261205000000_screening_submit_notice",
  // Form Builder step 5: interview evaluation forms
  "20261205010000_evaluation_tables",
  "20261205010100_evaluation_builder",
  "20261205010200_feedback_functions",
  "20261205010300_evaluation_removal",
  "20261206000000_feedback_draft_keep",
  // Invitation hardening
  "20261206010000_invitation_sign_in_to_join",
  "20261206020000_sign_in_with_open_invitation",
  // Milestone 7, work packages 1 to 3
  "20261207000000_guard_triggers_own_organization",
  "20261207010000_own_organization_first",
  "20261207020000_leave_own_balance_and_year_close_lock",
  "20261207030000_attendance_no_own_direct_edit",
  "20261207040000_own_organization_more_tables",
  "20261207050000_wp1_small_fixes",
  "20261207060000_check_subject_rules",
  "20261207070000_invitation_email_ownership",
  "20261207080000_member_last_sign_in",
  // Milestone 7, leftovers batch B
  "20261209000000_snapshot_functions_stable",
  "20261209000100_employee_policies_by_permission",
  "20261209000200_standard_shifts_lock_order",
  "20261209000300_leave_batch_b",
  "20261209000400_voucher_status_guard",
  "20261209000500_exit_leave_lock",
  // Milestone 7, work package 6
  "20261217000000_apply_rate_rows_daily_delete",
  // Milestone 7: forgot password
  "20261224000000_password_reset",
];

// The functions only the scheduled job's account (hr_maintenance) may run: before the release, and after it.
const JOB_FUNCTIONS_BEFORE = ["app_remove_due_candidates", "app_pending_file_removals", "app_confirm_file_removed", "app_remove_old_attendance_device_data",
  "app_generate_standard_shifts", "app_leave_housekeeping", "app_task_housekeeping", "app_iform_housekeeping"];
const JOB_FUNCTIONS_AFTER = [...JOB_FUNCTIONS_BEFORE, "app_rform_housekeeping", "app_rform_keys_in_use"];

// Tables this release creates: no account of the app may touch them directly.
const NEW_TABLES = ["form_upload_stage", "form_link_rate_events", "password_resets"];
// Tables the app's account may read but never write: their functions write them.
const READ_ONLY_TABLES = ["form_assignments", "form_submissions", "form_answers", "form_template_versions", "form_templates", "form_fields",
  "internal_form_assignments", "internal_form_submissions", "internal_form_revisions", "internal_form_files", "internal_form_events",
  "form_counters", "voucher_approvals", "voucher_payments"];

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Which of `names` are run by hr_maintenance and by neither hr_runtime nor everyone.
async function jobOnly(q, names) {
  const rows = await q(`SELECT p.proname, bool_or(has_function_privilege('hr_runtime', p.oid, 'EXECUTE')) AS rt, bool_or(has_function_privilege('public', p.oid, 'EXECUTE')) AS pub,
      bool_and(has_function_privilege('hr_maintenance', p.oid, 'EXECUTE')) AS mt
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1) GROUP BY p.proname`, [names]);
  return rows.filter((r) => !r.rt && !r.pub && r.mt).map((r) => r.proname);
}

// Before: nothing of the release is there, and no data would stop one of its migrations half-way through the list.
// Each migration is its own transaction, so a stop leaves the earlier ones applied.
async function preChecks(q) {
  const out = [];
  const add = (ok, text) => out.push({ ok, text });
  const have = (await q(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)`, [NEW_TABLES])).map((r) => r.relname);
  add(have.length === 0, `none of the ${NEW_TABLES.length} new tables exists yet${have.length ? ": " + have.join(", ") : ""}`);
  const ok = await jobOnly(q, JOB_FUNCTIONS_BEFORE);
  add(ok.length === JOB_FUNCTIONS_BEFORE.length, `the ${JOB_FUNCTIONS_BEFORE.length} housekeeping functions exist and only hr_maintenance runs them (${ok.length}/${JOB_FUNCTIONS_BEFORE.length})`);
  // The three safety stops inside the migrations, asked beforehand.
  const [s] = await q(`SELECT (SELECT count(*) FROM form_assignments)::int + (SELECT count(*) FROM form_submissions)::int + (SELECT count(*) FROM form_answers)::int AS n`);
  add(s.n === 0, `the screening tables are empty, as 20261204000000 requires${s.n ? ` (${s.n} rows)` : ""}`);
  const [k] = await q(`SELECT count(*)::int AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
    WHERE r.key IN ('SUPER_ADMIN', 'HR_MANAGER') AND p.key IN ('employee:read', 'employee:manage')`);
  add(k.n === 4, `Super Admin and HR Manager both hold employee:read and employee:manage, as 20261209000100 requires (${k.n}/4)`);
  const [v] = await q(`SELECT count(*)::int AS n FROM (SELECT submission_id FROM voucher_payments WHERE kind = 'PAID' GROUP BY submission_id HAVING count(*) > 1) x`);
  add(v.n === 0, `no voucher has two PAID payments, as 20261209000400 requires${v.n ? ` (${v.n} do)` : ""}`);
  const [i] = await q(`SELECT count(*)::int AS n FROM staff_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL`);
  add(null, `${i.n} open invitation(s) will be closed by 20261207070000: invite those people again afterwards (it needs email to be set up)`);
  return out;
}

// After: what the release must have left behind.
async function postChecks(q) {
  const out = [];
  const add = (ok, text) => out.push({ ok, text });
  const done = (await q(`SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)).map((x) => x.migration_name);
  const missing = EXPECTED_PENDING.filter((m) => !done.includes(m));
  add(missing.length === 0, `all ${EXPECTED_PENDING.length} release migrations are recorded as applied${missing.length ? ": missing " + missing.join(", ") : ""}`);

  const ok = await jobOnly(q, JOB_FUNCTIONS_AFTER);
  add(ok.length === JOB_FUNCTIONS_AFTER.length, `${ok.length}/${JOB_FUNCTIONS_AFTER.length} housekeeping functions: only hr_maintenance may run them`);
  const all = (await q(`SELECT DISTINCT p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND has_function_privilege('hr_maintenance', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE')`)).map((x) => x.proname);
  add(same(all, JOB_FUNCTIONS_AFTER), `hr_maintenance may run nothing else${same(all, JOB_FUNCTIONS_AFTER) ? "" : ": " + all.join(", ")}`);

  const rls = await q(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND c.relrowsecurity`, [[...NEW_TABLES, ...READ_ONLY_TABLES]]);
  add(rls.length === NEW_TABLES.length + READ_ONLY_TABLES.length, `${rls.length}/${NEW_TABLES.length + READ_ONLY_TABLES.length} form tables exist with row-level security on`);
  const writable = (await q(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
      AND (has_table_privilege('hr_runtime', c.oid, 'INSERT') OR has_table_privilege('hr_runtime', c.oid, 'UPDATE') OR has_table_privilege('hr_runtime', c.oid, 'DELETE'))`,
    [[...NEW_TABLES, ...READ_ONLY_TABLES, "interview_feedback"]])).map((x) => x.relname);
  add(writable.length === 0, `the web app's account cannot write form tables or interview feedback directly${writable.length ? ": " + writable.join(", ") : ""}`);
  const readable = (await q(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND has_table_privilege('hr_runtime', c.oid, 'SELECT')`, [NEW_TABLES])).map((x) => x.relname);
  add(readable.length === 0, `the web app's account cannot read staged uploads or link counters${readable.length ? ": " + readable.join(", ") : ""}`);

  const pub = (await q(`SELECT DISTINCT p.proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.proname LIKE 'app\\_%'
      AND has_function_privilege('public', p.oid, 'EXECUTE')
      AND (p.proname LIKE 'app\\_form%' OR p.proname LIKE 'app\\_iform%' OR p.proname LIKE 'app\\_rform%' OR p.proname LIKE 'app\\_voucher%' OR p.proname LIKE '%feedback%')`)).map((x) => x.proname);
  add(pub.length === 0, `no form, voucher or feedback function is open to everyone${pub.length ? ": " + pub.join(", ") : ""}`);
  const roleNamed = (await q(`SELECT c.relname || '.' || p.polname AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relname IN ('employees', 'outlets', 'designations', 'employee_assignments')
        AND (coalesce(pg_get_expr(p.polqual, p.polrelid), '') || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')) LIKE '%app_is_hr%'`)).map((x) => x.name);
  add(roleNamed.length === 0, `the employee area asks for permission keys, not role names${roleNamed.length ? ": " + roleNamed.join(", ") : ""}`);
  const [paid] = await q(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'voucher_payments_one_paid_per_submission'`);
  add(paid.n === 1, "a voucher can be paid only once (unique index)");
  const [guard] = await q(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'internal_form_submissions_guard_status' AND tgenabled = 'O'`);
  add(guard.n === 1, "forms and vouchers move only along their steps (trigger on)");
  const [lock] = await q(`SELECT pg_get_functiondef('guard_employee_status()'::regprocedure) LIKE '%exit leave lock change%' AS ok`);
  add(lock.ok, "an employee's exit waits for the leave year close (batch B's text is live)");
  const [rate] = await q(`SELECT pg_get_functiondef('app_rform_housekeeping()'::regprocedure) LIKE '%public_apply_rate_events%' AS ok`);
  add(rate.ok, "the daily job clears the application form's counters (the last migration's text is live)");
  const [cols] = await q(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND (table_name, column_name) IN
      (('staff_invitations', 'delivery'), ('users', 'email_verified_at'), ('organization_members', 'last_sign_in_at'), ('interviews', 'evaluation_notice_version'))`);
  add(cols.n === 4, `the new columns the app reads are there (${cols.n}/4)`);
  // A session of another account that claims maintenance mode is still refused.
  await q(`SELECT set_config('app.mode', 'maintenance', true)`);
  const [m] = await q(`SELECT app_mode() AS m`);
  add(m.m === "refused", `maintenance mode set by another account is refused (this session sees "${m.m}")`);
  return out;
}

module.exports = { LAST_RELEASED, EXPECTED_PENDING, JOB_FUNCTIONS_BEFORE, JOB_FUNCTIONS_AFTER, NEW_TABLES, preChecks, postChecks };
