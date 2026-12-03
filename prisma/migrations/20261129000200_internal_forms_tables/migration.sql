-- Form Builder, step 2 (CafeOS Milestone 6): the records of outlet audits, supervision checks and general forms
-- (internal family). Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.1, 6.2, 6.5 and 7;
-- plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 2.
-- The app account only READS these tables; every change goes through app_iform_* functions (later migrations), which
-- write the history themselves. Who reads what:
--   - form:review (Super Admin, HR Manager): every internal record of their organisation;
--   - a filler (self:form): the assignments given to them and the submissions they raised, with everything under them;
--   - nobody else: the subject employee of a check and the staff of an audited outlet see nothing (D5, D6).
-- Screens show subject_label, a snapshot written by the functions, so non-HR people never need the employees or outlets
-- tables beyond what they can read today (design 6.2).
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "internal_form_assignments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "template_id" UUID NOT NULL,
  -- The version pinned when the work was assigned: the filler answers this one, even if the form is republished.
  "version_id" UUID NOT NULL,
  "filler_employee_id" UUID NOT NULL,
  "subject_outlet_id" UUID,
  "subject_employee_id" UUID,
  "subject_label" TEXT NOT NULL,
  "due_on" DATE,
  "status" "InternalAssignmentStatus" NOT NULL DEFAULT 'OPEN',
  "assigned_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "closed_at" TIMESTAMPTZ(6),
  CONSTRAINT "internal_form_assignments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "internal_form_assignments_label_check" CHECK (char_length("subject_label") BETWEEN 1 AND 200),
  CONSTRAINT "internal_form_assignments_closed_check" CHECK (("status" IN ('OPEN', 'FILLER_UNAVAILABLE')) = ("closed_at" IS NULL))
);
CREATE UNIQUE INDEX "internal_form_assignments_organization_id_id_key" ON "internal_form_assignments"("organization_id", "id");
CREATE INDEX "internal_form_assignments_organization_id_status_idx" ON "internal_form_assignments"("organization_id", "status");
CREATE INDEX "internal_form_assignments_filler_employee_id_status_idx" ON "internal_form_assignments"("filler_employee_id", "status");

CREATE TABLE "internal_form_submissions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "template_id" UUID NOT NULL,
  "version_id" UUID NOT NULL,
  "purpose" "FormPurpose" NOT NULL,
  "assignment_id" UUID,
  -- AUD-2026-0001: given at the first submit, so drafts have none and the numbers have no gaps.
  "number" TEXT,
  "raised_by_user_id" UUID,
  "requester_employee_id" UUID,
  "requester_user_id" UUID,
  "subject_outlet_id" UUID,
  "subject_employee_id" UUID,
  "subject_label" TEXT NOT NULL,
  "draft_answers" JSONB NOT NULL DEFAULT '{}',
  "status" "InternalSubmissionStatus" NOT NULL DEFAULT 'DRAFT',
  "current_revision" INTEGER NOT NULL DEFAULT 0,
  "reviewed_by_user_id" UUID,
  "reviewed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "internal_form_submissions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "internal_form_submissions_label_check" CHECK (char_length("subject_label") BETWEEN 1 AND 200),
  CONSTRAINT "internal_form_submissions_answers_check" CHECK (jsonb_typeof("draft_answers") = 'object'),
  CONSTRAINT "internal_form_submissions_number_check" CHECK ((("number" IS NULL) = ("current_revision" = 0))
    AND ("number" IS NULL OR "number" ~ '^(AUD|SUP|FRM|VCH)-[0-9]{4}-[0-9]{4,}$') AND "current_revision" >= 0),
  CONSTRAINT "internal_form_submissions_reviewed_check" CHECK ((("status" = 'REVIEWED') = ("reviewed_at" IS NOT NULL)))
);
CREATE UNIQUE INDEX "internal_form_submissions_organization_id_id_key" ON "internal_form_submissions"("organization_id", "id");
CREATE UNIQUE INDEX "internal_form_submissions_organization_id_purpose_number_key" ON "internal_form_submissions"("organization_id", "purpose", "number");
CREATE INDEX "internal_form_submissions_organization_id_status_idx" ON "internal_form_submissions"("organization_id", "status");
CREATE INDEX "internal_form_submissions_raised_by_user_id_idx" ON "internal_form_submissions"("raised_by_user_id");
-- One live submission per assignment (a cancelled one may be followed by a new one after a reassignment).
CREATE UNIQUE INDEX "internal_form_submissions_one_live_per_assignment" ON "internal_form_submissions"("assignment_id")
  WHERE "assignment_id" IS NOT NULL AND "status" <> 'CANCELLED';

-- One row per submit: the answers exactly as sent.
CREATE TABLE "internal_form_revisions" (
  "organization_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "answers" JSONB NOT NULL,
  "submitted_by_user_id" UUID,
  "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "internal_form_revisions_pkey" PRIMARY KEY ("submission_id", "revision"),
  CONSTRAINT "internal_form_revisions_check" CHECK ("revision" >= 1 AND jsonb_typeof("answers") = 'object')
);

-- Photos and PDFs, one row per file. A file belongs to the draft until a submit first includes it (first_revision).
CREATE TABLE "internal_form_files" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "field_key" TEXT NOT NULL,
  "storage_key" TEXT NOT NULL,
  "original_name" TEXT NOT NULL,
  "mime_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "uploaded_by_user_id" UUID,
  "first_revision" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "internal_form_files_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "internal_form_files_check" CHECK ("storage_key" ~ '^forms/[0-9]{4}/[0-9a-f-]{36}$'
    AND "mime_type" IN ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf')
    AND "size_bytes" BETWEEN 1 AND 5242880 AND "sha256" ~ '^[0-9a-f]{64}$'
    AND char_length(btrim("original_name")) BETWEEN 1 AND 200 AND "field_key" ~ '^[a-z][a-z0-9_]{0,39}$'
    AND ("first_revision" IS NULL OR "first_revision" >= 1))
);
CREATE UNIQUE INDEX "internal_form_files_storage_key_key" ON "internal_form_files"("storage_key");
CREATE UNIQUE INDEX "internal_form_files_organization_id_id_key" ON "internal_form_files"("organization_id", "id");
CREATE INDEX "internal_form_files_submission_id_idx" ON "internal_form_files"("submission_id");

CREATE TABLE "internal_form_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "submission_id" UUID,
  "assignment_id" UUID,
  "kind" "InternalEventKind" NOT NULL,
  -- Typed by people (a change request, a cancel reason): shown only to those who can see the record.
  "note" TEXT,
  "actor_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "internal_form_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "internal_form_events_check" CHECK (("submission_id" IS NOT NULL OR "assignment_id" IS NOT NULL)
    AND ("note" IS NULL OR char_length("note") BETWEEN 1 AND 1000))
);
CREATE INDEX "internal_form_events_submission_id_idx" ON "internal_form_events"("submission_id");
CREATE INDEX "internal_form_events_assignment_id_idx" ON "internal_form_events"("assignment_id");

-- The last number given per organisation, purpose and year (locked by the submit function).
CREATE TABLE "form_counters" (
  "organization_id" UUID NOT NULL,
  "purpose" "FormPurpose" NOT NULL,
  "year" INTEGER NOT NULL,
  "last_number" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "form_counters_pkey" PRIMARY KEY ("organization_id", "purpose", "year"),
  CONSTRAINT "form_counters_check" CHECK ("last_number" >= 0 AND "year" BETWEEN 2000 AND 9999)
);

ALTER TABLE "notifications" ADD COLUMN "internal_submission_id" UUID;

-- ---------------------------------------------------------------------------
-- 2. Keys: everything stays inside one organisation (composite keys)
-- ---------------------------------------------------------------------------
ALTER TABLE "internal_form_assignments"
  ADD CONSTRAINT "internal_form_assignments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "internal_form_assignments_template_fkey" FOREIGN KEY ("organization_id", "template_id") REFERENCES "form_templates"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_assignments_version_fkey" FOREIGN KEY ("organization_id", "template_id", "version_id") REFERENCES "form_template_versions"("organization_id", "template_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_assignments_filler_fkey" FOREIGN KEY ("organization_id", "filler_employee_id") REFERENCES "employees"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_assignments_outlet_fkey" FOREIGN KEY ("organization_id", "subject_outlet_id") REFERENCES "outlets"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_assignments_subject_fkey" FOREIGN KEY ("organization_id", "subject_employee_id") REFERENCES "employees"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_assignments_assigned_by_fkey" FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "internal_form_submissions"
  ADD CONSTRAINT "internal_form_submissions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "internal_form_submissions_template_fkey" FOREIGN KEY ("organization_id", "template_id") REFERENCES "form_templates"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_version_fkey" FOREIGN KEY ("organization_id", "template_id", "version_id") REFERENCES "form_template_versions"("organization_id", "template_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_assignment_fkey" FOREIGN KEY ("organization_id", "assignment_id") REFERENCES "internal_form_assignments"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_requester_fkey" FOREIGN KEY ("organization_id", "requester_employee_id") REFERENCES "employees"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_outlet_fkey" FOREIGN KEY ("organization_id", "subject_outlet_id") REFERENCES "outlets"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_subject_fkey" FOREIGN KEY ("organization_id", "subject_employee_id") REFERENCES "employees"("organization_id", "id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_submissions_raised_by_fkey" FOREIGN KEY ("raised_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "internal_form_submissions_requester_user_fkey" FOREIGN KEY ("requester_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "internal_form_submissions_reviewed_by_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "internal_form_revisions"
  ADD CONSTRAINT "internal_form_revisions_submission_fkey" FOREIGN KEY ("organization_id", "submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_revisions_submitted_by_fkey" FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "internal_form_files"
  ADD CONSTRAINT "internal_form_files_submission_fkey" FOREIGN KEY ("organization_id", "submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_files_uploaded_by_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "internal_form_events"
  ADD CONSTRAINT "internal_form_events_submission_fkey" FOREIGN KEY ("organization_id", "submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_events_assignment_fkey" FOREIGN KEY ("organization_id", "assignment_id") REFERENCES "internal_form_assignments"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "internal_form_events_actor_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "form_counters"
  ADD CONSTRAINT "form_counters_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_internal_submission_fkey" FOREIGN KEY ("organization_id", "internal_submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- ---------------------------------------------------------------------------
-- 3. Append-only history
-- ---------------------------------------------------------------------------
-- Revisions and events never change and are deleted only by a cascade (a template or organisation going away, as in
-- test teardown). Files never change, except: first_revision is set once (by a submit), and the uploader may be cleared
-- by ON DELETE SET NULL. Unattached files are deleted by their uploader's function or by housekeeping.
CREATE FUNCTION "block_internal_form_changes"() RETURNS trigger AS $$
DECLARE
  v_free TEXT[] := CASE TG_TABLE_NAME
    WHEN 'internal_form_revisions' THEN ARRAY['submitted_by_user_id']
    WHEN 'internal_form_events' THEN ARRAY['actor_user_id']
    WHEN 'internal_form_files' THEN ARRAY['uploaded_by_user_id', 'first_revision']
    ELSE ARRAY[]::TEXT[] END;
  v_user TEXT := v_free[1];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - v_free) IS DISTINCT FROM (to_jsonb(OLD) - v_free)
     OR (to_jsonb(NEW) ->> v_user) IS NOT NULL AND (to_jsonb(NEW) ->> v_user) IS DISTINCT FROM (to_jsonb(OLD) ->> v_user)
     OR (to_jsonb(OLD) ->> 'first_revision') IS NOT NULL
        AND (to_jsonb(NEW) ->> 'first_revision') IS DISTINCT FROM (to_jsonb(OLD) ->> 'first_revision') THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "internal_form_revisions_append_only" BEFORE UPDATE OR DELETE ON "internal_form_revisions" FOR EACH ROW EXECUTE FUNCTION "block_internal_form_changes"();
CREATE TRIGGER "internal_form_events_append_only" BEFORE UPDATE OR DELETE ON "internal_form_events" FOR EACH ROW EXECUTE FUNCTION "block_internal_form_changes"();
CREATE TRIGGER "internal_form_files_append_only" BEFORE UPDATE ON "internal_form_files" FOR EACH ROW EXECUTE FUNCTION "block_internal_form_changes"();
CREATE TRIGGER "internal_form_revisions_no_truncate" BEFORE TRUNCATE ON "internal_form_revisions" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
CREATE TRIGGER "internal_form_events_no_truncate" BEFORE TRUNCATE ON "internal_form_events" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
CREATE TRIGGER "internal_form_submissions_no_truncate" BEFORE TRUNCATE ON "internal_form_submissions" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
CREATE TRIGGER "internal_form_files_no_truncate" BEFORE TRUNCATE ON "internal_form_files" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();

-- ---------------------------------------------------------------------------
-- 4. Who reads what
-- ---------------------------------------------------------------------------
ALTER TABLE "internal_form_assignments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "internal_form_submissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "internal_form_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "internal_form_files" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "internal_form_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "form_counters" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "hr_reads" ON "internal_form_assignments" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:review')));
CREATE POLICY "own_rows" ON "internal_form_assignments" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form'))
         AND "filler_employee_id" = (SELECT "app_my_employee_id"()));

CREATE POLICY "hr_reads" ON "internal_form_submissions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:review')));
CREATE POLICY "own_rows" ON "internal_form_submissions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form'))
         AND "raised_by_user_id" = (SELECT "app_user_id"()));

-- Everything under a submission (or an assignment) is visible exactly when that submission (or assignment) is: the
-- subqueries below are themselves filtered by the policies above.
CREATE POLICY "with_submission" ON "internal_form_revisions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"())
         AND EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."id" = "internal_form_revisions"."submission_id"));
CREATE POLICY "with_submission" ON "internal_form_files" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"())
         AND EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."id" = "internal_form_files"."submission_id"));
CREATE POLICY "with_record" ON "internal_form_events" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"())
         AND (EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."id" = "internal_form_events"."submission_id")
              OR EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."id" = "internal_form_events"."assignment_id")));
-- form_counters: internal to the submit function; no policy, no rights.

REVOKE ALL ON "internal_form_assignments", "internal_form_submissions", "internal_form_revisions", "internal_form_files",
  "internal_form_events", "form_counters" FROM hr_runtime;
GRANT SELECT ON "internal_form_assignments", "internal_form_submissions", "internal_form_revisions", "internal_form_files",
  "internal_form_events" TO hr_runtime;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "internal_form_assignments", "internal_form_submissions", "internal_form_revisions",
  "internal_form_files", "internal_form_events", "form_counters" FROM hr_runtime;
REVOKE ALL ON FUNCTION "block_internal_form_changes"() FROM PUBLIC;

COMMIT;
