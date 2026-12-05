-- ============================================================================
-- CHANGE B, PART 2 of 2: say exactly what hr_runtime may do inside the database.
-- Run as the OWNER account (hr_app), connected to hr_recruitment.
-- ONE-TIME SET-UP ONLY, before the first migration. Do NOT run it again on a database that has migrations: the
-- blanket GRANT below would give hr_runtime back rights that later migrations took away on purpose (password hashes,
-- creating sessions, changing roles and permissions, many module tables). The block below refuses in that case.
-- (Audit 5 Dec 2026; the checks of the intended rights are in scripts/verify-db-roles.ts.)
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL
     AND EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE "migration_name" = '20261116010000_security_hardening') THEN
    RAISE EXCEPTION 'm1-02 is a one-time set-up script; this database already has the security hardening migration. Do not re-run it.';
  END IF;
END
$$;

-- Let it see the tables' schema ("public"). It gets no right to create anything there.
GRANT USAGE ON SCHEMA public TO hr_runtime;

-- Normal work: read, add, change and remove rows in every table.
-- (It still cannot TRUNCATE, ALTER, DROP, add triggers or change ownership:
--  those rights are never granted, and only the table owner has them.)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hr_runtime;

-- Prisma's own migration bookkeeping table is off limits to the running app.
REVOKE ALL ON TABLE "_prisma_migrations" FROM hr_runtime;

-- Append-only records: the app may read and add, but never change or delete.
-- (Database triggers already block this too; permissions are a second, independent lock.)
REVOKE UPDATE, DELETE ON TABLE "audit_logs"                 FROM hr_runtime;
REVOKE UPDATE, DELETE ON TABLE "integration_sync_errors"    FROM hr_runtime;
REVOKE UPDATE, DELETE ON TABLE "application_status_history" FROM hr_runtime;

-- Form Builder (migration 20261128000100_form_builder_definitions): every form table is READ-ONLY for the app; all
-- changes go through the app_form_* functions. Repeated here so running this script again cannot undo it.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "form_templates", "form_fields", "form_template_versions",
  "form_assignments", "form_submissions", "form_answers" FROM hr_runtime;
-- Form Builder step 2 (migration 20261129000200_internal_forms_tables): the internal form records are READ-ONLY for the app
-- (writes go through app_iform_* functions); form_counters is not readable at all.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "internal_form_assignments", "internal_form_submissions", "internal_form_revisions",
  "internal_form_files", "internal_form_events" FROM hr_runtime;
REVOKE ALL ON TABLE "form_counters" FROM hr_runtime;
-- Form Builder step 4 (migration 20261204000000_screening_tables): staged candidate uploads and link rate events are
-- used only by the app_rform_* functions; the app account holds nothing on them.
REVOKE ALL ON TABLE "form_upload_stage", "form_link_rate_events" FROM hr_runtime;
-- Form Builder step 3 (migration 20261130000200_vouchers_tables): voucher approvals and payments are READ-ONLY for the app.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "voucher_approvals", "voucher_payments" FROM hr_runtime;

-- Tables created by FUTURE migrations (run by hr_app) automatically get the normal
-- read/write rights. Any future append-only table needs its own REVOKE line like the above.
ALTER DEFAULT PRIVILEGES FOR ROLE hr_app IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hr_runtime;
