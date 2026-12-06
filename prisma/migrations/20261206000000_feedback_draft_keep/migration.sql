-- Form Builder step 5, review M3: a draft save that sends no evaluation (NULL) used to clear the saved evaluation
-- draft. This replaces app_save_feedback_draft with a verbatim copy of its live definition (migration
-- 20261205010200_feedback_functions) plus one marked change: NULL keeps the saved draft; an empty object clears it.
-- CREATE OR REPLACE keeps the owner, SECURITY DEFINER, the REVOKE FROM PUBLIC and the grant to hr_runtime.

CREATE OR REPLACE FUNCTION "app_save_feedback_draft"(p_interview UUID, p_feedback JSONB, p_evaluation JSONB, p_ip TEXT, p_user_agent TEXT)
RETURNS void AS $$
DECLARE
  o RECORD;
BEGIN
  SELECT * INTO o FROM "feedback_open"(p_interview);
  PERFORM "feedback_check"(p_feedback);
  PERFORM "feedback_check_draft"(o."version_id", p_evaluation);
  -- BEGIN keep-draft change (20261206000000_feedback_draft_keep, review M3)
  -- No evaluation sent (NULL) keeps the saved evaluation draft; {} clears it. The row is already locked FOR UPDATE
  -- by feedback_open, so reading it here is safe.
  PERFORM "feedback_write"(o."org", o."participant_id", o."feedback_id", p_feedback,
    COALESCE(p_evaluation, (SELECT f."evaluation_draft" FROM "interview_feedback" f
                            WHERE f."id" = o."feedback_id" AND f."organization_id" = o."org")), NULL);
  -- END keep-draft change
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
