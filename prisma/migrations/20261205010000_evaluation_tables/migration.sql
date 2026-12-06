-- Form Builder, step 5: interview evaluation forms, tables (plan docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md,
-- Task 1; design 5.1, 5.3 and 5.5).
--   1. An interview may carry an evaluation form: the template, the version pinned when HR attaches it (Ruling R4), and
--      the candidate privacy notice version that applies to this interview (Ruling R6). A trigger fills in the version, so
--      nobody can choose it, and refuses any change to the three once feedback exists.
--   2. A form submission is either a screening one (a candidate's link) or an evaluation one (an interviewer's), never
--      both or neither. One evaluation per interview participant.
--   3. The evaluation draft lives on the interviewer's own feedback row (Ruling R1): an object, size-limited.
--   4. Evaluation rows are read under the feedback rule (yours; a colleague's only when app_feedback_visible allows it),
--      by permission key, and never once the candidate is removed (5.5: kept values are never shown).
-- The app account keeps SELECT only on the form tables; it gets nothing new.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The evaluation form of an interview
-- ---------------------------------------------------------------------------
ALTER TABLE "interviews"
  ADD COLUMN "evaluation_template_id" UUID,
  ADD COLUMN "evaluation_version_id" UUID,
  ADD COLUMN "evaluation_notice_version" TEXT;

ALTER TABLE "interviews"
  ADD CONSTRAINT "interviews_evaluation_together" CHECK (
    ("evaluation_template_id" IS NULL AND "evaluation_version_id" IS NULL AND "evaluation_notice_version" IS NULL)
    OR ("evaluation_template_id" IS NOT NULL AND "evaluation_version_id" IS NOT NULL
        AND char_length("evaluation_notice_version") BETWEEN 1 AND 40)),
  -- NO ACTION, not CASCADE: an interview never disappears with a form. (Versions are never deleted on their own.)
  ADD CONSTRAINT "interviews_evaluation_version_fkey" FOREIGN KEY ("organization_id", "evaluation_template_id", "evaluation_version_id")
    REFERENCES "form_template_versions"("organization_id", "template_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

CREATE INDEX "interviews_organization_id_evaluation_template_id_idx" ON "interviews"("organization_id", "evaluation_template_id");

-- Pins the version. Runs for every account (owner included), so the rule holds however the row is written.
CREATE FUNCTION "pin_interview_evaluation"() RETURNS trigger AS $$
DECLARE
  v_version UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."evaluation_template_id" IS NOT DISTINCT FROM OLD."evaluation_template_id"
       AND NEW."evaluation_notice_version" IS NOT DISTINCT FROM OLD."evaluation_notice_version" THEN
      NEW."evaluation_version_id" := OLD."evaluation_version_id"; -- the version is never written directly
      RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM "interview_participants" p JOIN "interview_feedback" f ON f."participant_id" = p."id"
               WHERE p."interview_id" = OLD."id" AND p."organization_id" = OLD."organization_id") THEN
      RAISE EXCEPTION 'evaluation_locked' USING ERRCODE = 'P0001';
    END IF;
    IF NEW."evaluation_template_id" IS NOT DISTINCT FROM OLD."evaluation_template_id" THEN
      NEW."evaluation_version_id" := OLD."evaluation_version_id"; -- only the notice changed
      RETURN NEW;
    END IF;
  END IF;
  IF NEW."evaluation_template_id" IS NULL THEN
    NEW."evaluation_version_id" := NULL;
    NEW."evaluation_notice_version" := NULL;
    RETURN NEW;
  END IF;
  SELECT t."current_version_id" INTO v_version
  FROM "form_templates" t
  WHERE t."id" = NEW."evaluation_template_id" AND t."organization_id" = NEW."organization_id"
    AND t."family" = 'RECRUITMENT' AND t."purpose" = 'INTERVIEW_EVALUATION' AND t."status" = 'PUBLISHED';
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'evaluation_template_invalid' USING ERRCODE = 'P0001';
  END IF;
  NEW."evaluation_version_id" := v_version;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "interviews_pin_evaluation"
  BEFORE INSERT OR UPDATE OF "evaluation_template_id", "evaluation_version_id", "evaluation_notice_version" ON "interviews"
  FOR EACH ROW EXECUTE FUNCTION "pin_interview_evaluation"();

-- ---------------------------------------------------------------------------
-- 2. Evaluation submissions
-- ---------------------------------------------------------------------------
ALTER TABLE "form_submissions"
  ALTER COLUMN "assignment_id" DROP NOT NULL,
  ADD COLUMN "interview_participant_id" UUID,
  ADD COLUMN "submitted_by_user_id" UUID;

ALTER TABLE "form_submissions"
  ADD CONSTRAINT "form_submissions_kind" CHECK (
    ("assignment_id" IS NOT NULL AND "interview_participant_id" IS NULL AND "submitted_by_user_id" IS NULL)
    OR ("assignment_id" IS NULL AND "interview_participant_id" IS NOT NULL AND "submitted_by_user_id" IS NOT NULL)),
  ADD CONSTRAINT "form_submissions_org_participant_key" UNIQUE ("organization_id", "interview_participant_id"),
  ADD CONSTRAINT "form_submissions_participant_fkey" FOREIGN KEY ("organization_id", "interview_participant_id")
    REFERENCES "interview_participants"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "form_submissions_submitted_by_fkey" FOREIGN KEY ("submitted_by_user_id")
    REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- ---------------------------------------------------------------------------
-- 3. The evaluation draft, on the author's own feedback row
-- ---------------------------------------------------------------------------
ALTER TABLE "interview_feedback" ADD COLUMN "evaluation_draft" JSONB;
-- The limit is form_json_max() (1,500,000), written out: a CHECK runs as whoever writes the row.
ALTER TABLE "interview_feedback" ADD CONSTRAINT "interview_feedback_evaluation_draft" CHECK (
  "evaluation_draft" IS NULL
  OR (jsonb_typeof("evaluation_draft") = 'object' AND octet_length("evaluation_draft"::text) <= 1500000));

-- ---------------------------------------------------------------------------
-- 4. Who reads evaluation rows
-- ---------------------------------------------------------------------------
CREATE POLICY "evaluation_read" ON "form_submissions" FOR SELECT USING (
  "organization_id" = "app_org_id"() AND "interview_participant_id" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "applications" a JOIN "organization_candidates" oc ON oc."id" = a."organization_candidate_id"
              WHERE a."id" = "form_submissions"."application_id" AND a."organization_id" = "form_submissions"."organization_id"
                AND oc."removed_at" IS NULL)
  AND (("submitted_by_user_id" = "app_user_id"() AND "app_has_permission"('feedback:submit'))
       OR ("app_has_permission"('feedback:read') AND "app_feedback_visible"("interview_participant_id"))));
CREATE POLICY "evaluation_read" ON "form_answers" FOR SELECT USING (
  "organization_id" = "app_org_id"()
  AND EXISTS (SELECT 1 FROM "form_submissions" x WHERE x."id" = "form_answers"."submission_id" AND x."interview_participant_id" IS NOT NULL));

REVOKE ALL ON FUNCTION "pin_interview_evaluation"() FROM PUBLIC;

COMMIT;
