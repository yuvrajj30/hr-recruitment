-- Form Builder, step 4 (CafeOS Milestone 6), part 1 of 4: candidate screening forms, the records.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 5.1, 5.5, 7 and 8 (approved 28 Nov 2026;
-- 5.5 confirmed by the owner on 4 Dec 2026). Plan: docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md.
--
--   - The three dormant recruitment record tables (form_assignments, form_submissions, form_answers; no rows) get a
--     pinned template version, the link's expiry and the privacy notice version, and composite keys so a submission
--     always belongs to its own assignment, application and template.
--   - Submitted screening answers never change: the only edit allowed is the candidate removal clearing a value or a
--     file link to NULL (design 5.5). Rows are deleted only by a cascade (an application or organisation going away).
--   - Read access: Super Admins and HR Managers holding form:read, in their organisation, while the candidate is not
--     removed. Employees and the anonymous contexts see nothing. The app account never writes these tables.
--   - form_upload_stage holds a candidate's uploaded files until the form is submitted; form_link_rate_events counts
--     link use for the rate limits. Nobody reads either directly: only the functions of the next migrations.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "form_assignments") OR EXISTS (SELECT 1 FROM "form_submissions") OR EXISTS (SELECT 1 FROM "form_answers") THEN
    RAISE EXCEPTION 'screening tables are expected to be empty before this migration';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Links (form_assignments)
-- ---------------------------------------------------------------------------
ALTER TABLE "form_assignments"
  ADD COLUMN "version_id" UUID NOT NULL,
  ADD COLUMN "token_expires_at" TIMESTAMPTZ(6) NOT NULL,
  ADD COLUMN "notice_version" TEXT NOT NULL,
  ADD COLUMN "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancelled_by_id" UUID;

ALTER TABLE "form_assignments"
  ADD CONSTRAINT "form_assignments_org_app_template_id_key" UNIQUE ("organization_id", "application_id", "template_id", "id"),
  ADD CONSTRAINT "form_assignments_version_fkey" FOREIGN KEY ("organization_id", "template_id", "version_id")
    REFERENCES "form_template_versions" ("organization_id", "template_id", "id") ON UPDATE NO ACTION ON DELETE CASCADE,
  ADD CONSTRAINT "form_assignments_cancelled_by_fkey" FOREIGN KEY ("cancelled_by_id") REFERENCES "users" ("id") ON DELETE SET NULL,
  ADD CONSTRAINT "form_assignments_token_check" CHECK (
    ("status" <> 'PENDING' OR "access_token_hash" ~ '^[0-9a-f]{64}$')
    AND ("access_token_hash" IS NULL OR "access_token_hash" ~ '^[0-9a-f]{64}$')
    AND char_length("notice_version") BETWEEN 1 AND 40
    AND ("status" <> 'CANCELLED' OR "cancelled_at" IS NOT NULL)
    AND ("status" <> 'SUBMITTED' OR "completed_at" IS NOT NULL));

-- ---------------------------------------------------------------------------
-- 2. Submissions and answers
-- ---------------------------------------------------------------------------
ALTER TABLE "form_submissions"
  ADD COLUMN "version_id" UUID NOT NULL,
  ADD COLUMN "notice_version" TEXT NOT NULL CHECK (char_length("notice_version") BETWEEN 1 AND 40);
ALTER TABLE "form_submissions" DROP CONSTRAINT "form_submissions_assignment_id_fkey";
ALTER TABLE "form_submissions" ALTER COLUMN "assignment_id" SET NOT NULL;
ALTER TABLE "form_submissions"
  ADD CONSTRAINT "form_submissions_assignment_fkey" FOREIGN KEY ("organization_id", "application_id", "template_id", "assignment_id")
    REFERENCES "form_assignments" ("organization_id", "application_id", "template_id", "id") ON UPDATE NO ACTION ON DELETE CASCADE,
  ADD CONSTRAINT "form_submissions_version_fkey" FOREIGN KEY ("organization_id", "template_id", "version_id")
    REFERENCES "form_template_versions" ("organization_id", "template_id", "id") ON UPDATE NO ACTION ON DELETE CASCADE;
-- (assignment_id is already UNIQUE: form_submissions_assignment_id_key.)

ALTER TABLE "form_answers"
  ADD COLUMN "version_id" UUID NOT NULL,
  ADD COLUMN "file_index" SMALLINT NOT NULL DEFAULT 0 CHECK ("file_index" BETWEEN 0 AND 2);
ALTER TABLE "form_answers"
  ADD CONSTRAINT "form_answers_submission_field_file_key" UNIQUE ("submission_id", "field_key", "file_index");

-- ---------------------------------------------------------------------------
-- 3. Staged uploads and link rate events (no policy, no rights: the functions only)
-- ---------------------------------------------------------------------------
CREATE TABLE "form_upload_stage" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "application_id" UUID NOT NULL,
  "template_id" UUID NOT NULL,
  "assignment_id" UUID NOT NULL,
  "field_key" TEXT NOT NULL CHECK ("field_key" ~ '^[a-z][a-z0-9_]{0,39}$'),
  "storage_key" TEXT NOT NULL CHECK ("storage_key" ~ '^screening/[A-Za-z0-9/_.-]{1,200}$'),
  "safe_name" TEXT NOT NULL CHECK (char_length("safe_name") BETWEEN 1 AND 200),
  "mime_type" TEXT NOT NULL CHECK ("mime_type" IN ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf')),
  "size_bytes" INTEGER NOT NULL CHECK ("size_bytes" BETWEEN 1 AND 5242880),
  "sha256" TEXT NOT NULL CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "form_upload_stage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "form_upload_stage_storage_key_key" UNIQUE ("storage_key"),
  CONSTRAINT "form_upload_stage_assignment_fkey" FOREIGN KEY ("organization_id", "application_id", "template_id", "assignment_id")
    REFERENCES "form_assignments" ("organization_id", "application_id", "template_id", "id") ON UPDATE NO ACTION ON DELETE CASCADE
);
CREATE INDEX "form_upload_stage_assignment_idx" ON "form_upload_stage" ("assignment_id", "field_key");
CREATE INDEX "form_upload_stage_created_at_idx" ON "form_upload_stage" ("created_at");

CREATE TABLE "form_link_rate_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "bucket" TEXT NOT NULL CHECK ("bucket" IN ('address', 'unknown_address', 'link')),
  "action" TEXT NOT NULL CHECK ("action" IN ('open', 'upload', 'submit')),
  "key_hash" TEXT NOT NULL CHECK ("key_hash" ~ '^[0-9a-f]{64}$'),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "form_link_rate_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "form_link_rate_events_lookup_idx" ON "form_link_rate_events" ("bucket", "action", "key_hash", "created_at");
CREATE INDEX "form_link_rate_events_created_at_idx" ON "form_link_rate_events" ("created_at");

ALTER TABLE "form_upload_stage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "form_link_rate_events" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "form_upload_stage", "form_link_rate_events" FROM PUBLIC;
REVOKE ALL ON "form_upload_stage", "form_link_rate_events" FROM hr_runtime;

-- ---------------------------------------------------------------------------
-- 4. Submitted screening records never change
-- ---------------------------------------------------------------------------
-- No UPDATE, except that the candidate removal may clear an answer's value and/or its file link to NULL (design 5.5),
-- with every other column unchanged. No DELETE except by a cascade (an application, template or organisation going
-- away, as in test teardown). No TRUNCATE.
CREATE FUNCTION "block_screening_changes"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% cannot be changed', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF TG_TABLE_NAME = 'form_answers'
     AND (to_jsonb(NEW) - ARRAY['value', 'document_id']) IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['value', 'document_id'])
     AND (NEW."value" IS NULL OR NEW."value" IS NOT DISTINCT FROM OLD."value")
     AND (NEW."document_id" IS NULL OR NEW."document_id" IS NOT DISTINCT FROM OLD."document_id") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% cannot be changed', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "form_submissions_unchangeable" BEFORE UPDATE OR DELETE ON "form_submissions" FOR EACH ROW EXECUTE FUNCTION "block_screening_changes"();
CREATE TRIGGER "form_answers_unchangeable" BEFORE UPDATE OR DELETE ON "form_answers" FOR EACH ROW EXECUTE FUNCTION "block_screening_changes"();
CREATE TRIGGER "form_submissions_no_truncate" BEFORE TRUNCATE ON "form_submissions" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
CREATE TRIGGER "form_answers_no_truncate" BEFORE TRUNCATE ON "form_answers" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
REVOKE ALL ON FUNCTION "block_screening_changes"() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 5. Who reads them (replaces hr_same_org)
-- ---------------------------------------------------------------------------
DROP POLICY "hr_same_org" ON "form_assignments";
DROP POLICY "hr_same_org" ON "form_submissions";
DROP POLICY "hr_same_org" ON "form_answers";

CREATE POLICY "screening_read" ON "form_assignments" FOR SELECT USING (
  "organization_id" = "app_org_id"() AND "app_has_permission"('form:read')
  AND EXISTS (SELECT 1 FROM "applications" a JOIN "organization_candidates" oc ON oc."id" = a."organization_candidate_id"
              WHERE a."id" = "form_assignments"."application_id" AND a."organization_id" = "form_assignments"."organization_id"
                AND oc."removed_at" IS NULL));
CREATE POLICY "screening_read" ON "form_submissions" FOR SELECT USING (
  "organization_id" = "app_org_id"() AND "app_has_permission"('form:read')
  AND EXISTS (SELECT 1 FROM "form_assignments" x WHERE x."id" = "form_submissions"."assignment_id"));
CREATE POLICY "screening_read" ON "form_answers" FOR SELECT USING (
  "organization_id" = "app_org_id"() AND "app_has_permission"('form:read')
  AND EXISTS (SELECT 1 FROM "form_submissions" x WHERE x."id" = "form_answers"."submission_id"));

-- The app account only reads these (repeated from 20261128000100, so the new columns change nothing).
GRANT SELECT ON "form_assignments", "form_submissions", "form_answers" TO hr_runtime;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "form_assignments", "form_submissions", "form_answers" FROM hr_runtime;

COMMIT;
