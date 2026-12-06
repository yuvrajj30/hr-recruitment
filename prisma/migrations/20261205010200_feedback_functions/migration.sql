-- Form Builder, step 5: interview feedback is written only through two functions, and an evaluation is submitted
-- together with its feedback (plan docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md, Task 3; design
-- 5.3, 5.6, D8).
--   app_save_feedback_draft  the participant saves their feedback draft and, if the interview has an evaluation form,
--                            their evaluation draft (interview_feedback.evaluation_draft, Ruling R1).
--   app_submit_feedback      in one transaction: checks the evaluation against the interview's pinned version, writes it
--                            as an unchangeable form_submissions row with its form_answers (keeping the interview's
--                            candidate notice version, Ruling R6), submits the feedback and clears the draft. Anything
--                            invalid refuses the whole submit.
-- The feedback rules that guard_interview_feedback enforced on direct writes are kept in the functions: only the
-- caller's own feedback, only as a participant, only once the interview has started and while it is SCHEDULED or
-- COMPLETED, never for a removed candidate, never after submit. Only holders of feedback:submit (Super Admins and HR
-- Managers) may call them.
-- Lock order (one order for every interview path): organization_candidates FOR SHARE -> applications FOR SHARE ->
-- interviews FOR SHARE -> the caller's interview_participants row FOR UPDATE (Ruling R3) -> interview_feedback FOR UPDATE
-- -> the new form rows. Every value from the unlocked lookup is checked again once the locks are held.
-- The app account loses INSERT and UPDATE on interview_feedback; its two write policies go. guard_interview_feedback
-- stays, so a direct write would still be checked should a grant ever come back.

BEGIN;

-- ---------------------------------------------------------------------------
-- Helpers (not granted to the app)
-- ---------------------------------------------------------------------------

-- Takes the locks in the agreed order and returns what the writers need. Refusals: not_found, candidate_removed,
-- feedback_not_open, participant_not_found, feedback_submitted.
CREATE FUNCTION "feedback_open"(p_interview UUID)
RETURNS TABLE ("org" UUID, "application_id" UUID, "participant_id" UUID, "feedback_id" UUID, "template_id" UUID, "version_id" UUID,
               "notice_version" TEXT) AS $$
#variable_conflict use_column
DECLARE
  v_org UUID := "form_require"('feedback:submit');
  v_me UUID := "app_user_id"();
  v_app UUID;
  v_ocid UUID;
  v_oc "organization_candidates";
  v_a "applications";
  v_i "interviews";
  v_p "interview_participants";
  v_f "interview_feedback";
BEGIN
  -- The only unlocked lookup: which application and candidate this interview belongs to.
  SELECT i."application_id" INTO v_app FROM "interviews" i WHERE i."id" = p_interview AND i."organization_id" = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  SELECT a."organization_candidate_id" INTO v_ocid FROM "applications" a WHERE a."id" = v_app AND a."organization_id" = v_org;
  -- 1. The candidate, FOR SHARE: a removal (FOR UPDATE) waits for this writer, or this writer waits for it.
  SELECT oc.* INTO v_oc FROM "organization_candidates" oc WHERE oc."id" = v_ocid AND oc."organization_id" = v_org FOR SHARE;
  -- 2. The application, FOR SHARE: an interview cancel or outcome (application FOR UPDATE) waits, or this writer does.
  SELECT a.* INTO v_a FROM "applications" a WHERE a."id" = v_app AND a."organization_id" = v_org FOR SHARE;
  -- 3. The interview, FOR SHARE.
  SELECT i.* INTO v_i FROM "interviews" i WHERE i."id" = p_interview AND i."organization_id" = v_org FOR SHARE;
  IF v_oc."id" IS NULL OR v_a."id" IS NULL OR v_i."id" IS NULL
     OR v_a."organization_candidate_id" IS DISTINCT FROM v_oc."id" OR v_i."application_id" IS DISTINCT FROM v_a."id" THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_oc."removed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'candidate_removed' USING ERRCODE = 'P0001';
  END IF;
  IF v_i."status" NOT IN ('SCHEDULED', 'COMPLETED') OR v_i."scheduled_start" > now() THEN
    RAISE EXCEPTION 'feedback_not_open' USING ERRCODE = 'P0001';
  END IF;
  -- 4. The caller's own participant row, FOR UPDATE: two windows of one interviewer take turns (Ruling R3).
  SELECT p.* INTO v_p FROM "interview_participants" p
  WHERE p."interview_id" = v_i."id" AND p."organization_id" = v_org AND p."interviewer_id" = v_me FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'participant_not_found' USING ERRCODE = 'P0001';
  END IF;
  -- 5. Their feedback row, if there is one, FOR UPDATE.
  SELECT f.* INTO v_f FROM "interview_feedback" f WHERE f."participant_id" = v_p."id" AND f."organization_id" = v_org FOR UPDATE;
  IF v_f."submitted_at" IS NOT NULL THEN
    RAISE EXCEPTION 'feedback_submitted' USING ERRCODE = 'P0001';
  END IF;
  RETURN QUERY SELECT v_org, v_a."id", v_p."id", v_f."id", v_i."evaluation_template_id", v_i."evaluation_version_id", v_i."evaluation_notice_version";
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The fixed feedback values from the app's object: whole ratings 1-5 or null, texts up to 4000 characters, a known
-- recommendation. Any other key or shape: feedback_invalid.
CREATE FUNCTION "feedback_check"(p JSONB) RETURNS void AS $$
DECLARE
  k TEXT;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'feedback_invalid' USING ERRCODE = 'P0001';
  END IF;
  FOR k IN SELECT jsonb_object_keys(p) LOOP
    IF k IN ('technicalKnowledge', 'communication', 'problemSolving', 'confidence', 'relevantExperience', 'roleSuitability', 'overallRating') THEN
      IF jsonb_typeof(p->k) <> 'null' AND NOT "form_int_between"(p->k, 1, 5) THEN
        RAISE EXCEPTION 'feedback_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF k IN ('strengths', 'weaknesses', 'notes') THEN
      IF jsonb_typeof(p->k) NOT IN ('null', 'string') OR char_length(p->>k) > 4000 THEN
        RAISE EXCEPTION 'feedback_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF k = 'recommendation' THEN
      IF jsonb_typeof(p->k) <> 'null' AND (jsonb_typeof(p->k) <> 'string'
         OR NOT (p->>k = ANY (enum_range(NULL::"Recommendation")::TEXT[]))) THEN
        RAISE EXCEPTION 'feedback_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      RAISE EXCEPTION 'feedback_invalid' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The draft's shape: an object within the size limit whose keys are questions of the pinned version. Nothing is
-- required yet (that is checked on submit). NULL when the interview has no evaluation form.
CREATE FUNCTION "feedback_check_draft"(p_version UUID, p JSONB) RETURNS void AS $$
BEGIN
  IF p IS NULL THEN
    RETURN;
  END IF;
  IF p_version IS NULL THEN
    RAISE EXCEPTION 'feedback_no_evaluation' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_answers_size"(p);
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p) k
             WHERE NOT EXISTS (SELECT 1 FROM "form_template_versions" v CROSS JOIN LATERAL jsonb_array_elements(v."fields") x
                               WHERE v."id" = p_version AND x->>'key' = k AND x->>'type' <> 'SECTION')) THEN
    RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- Writes the caller's feedback row (insert or update) from the checked object; returns its id.
CREATE FUNCTION "feedback_write"(p_org UUID, p_participant UUID, p_feedback UUID, p JSONB, p_draft JSONB, p_submitted TIMESTAMPTZ)
RETURNS UUID AS $$
DECLARE
  v_id UUID := COALESCE(p_feedback, gen_random_uuid());
BEGIN
  IF p_feedback IS NULL THEN
    INSERT INTO "interview_feedback" ("id", "organization_id", "participant_id", "interviewer_id", "created_at", "updated_at")
    VALUES (v_id, p_org, p_participant, "app_user_id"(), clock_timestamp(), clock_timestamp());
  END IF;
  UPDATE "interview_feedback" SET
    "technical_knowledge" = (p->>'technicalKnowledge')::INT, "communication" = (p->>'communication')::INT,
    "problem_solving" = (p->>'problemSolving')::INT, "confidence" = (p->>'confidence')::INT,
    "relevant_experience" = (p->>'relevantExperience')::INT, "role_suitability" = (p->>'roleSuitability')::INT,
    "overall_rating" = (p->>'overallRating')::INT,
    "strengths" = NULLIF(btrim(p->>'strengths'), ''), "weaknesses" = NULLIF(btrim(p->>'weaknesses'), ''), "notes" = NULLIF(btrim(p->>'notes'), ''),
    "recommendation" = (p->>'recommendation')::"Recommendation",
    "evaluation_draft" = p_draft, "submitted_at" = p_submitted, "updated_at" = clock_timestamp()
  WHERE "id" = v_id AND "organization_id" = p_org;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- Entry points (granted to the app)
-- ---------------------------------------------------------------------------

CREATE FUNCTION "app_save_feedback_draft"(p_interview UUID, p_feedback JSONB, p_evaluation JSONB, p_ip TEXT, p_user_agent TEXT)
RETURNS void AS $$
DECLARE
  o RECORD;
BEGIN
  SELECT * INTO o FROM "feedback_open"(p_interview);
  PERFORM "feedback_check"(p_feedback);
  PERFORM "feedback_check_draft"(o."version_id", p_evaluation);
  PERFORM "feedback_write"(o."org", o."participant_id", o."feedback_id", p_feedback, p_evaluation, NULL);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Returns the evaluation submission's id, or NULL when the interview has no evaluation form.
CREATE FUNCTION "app_submit_feedback"(p_interview UUID, p_feedback JSONB, p_evaluation JSONB, p_ip TEXT, p_user_agent TEXT)
RETURNS UUID AS $$
DECLARE
  o RECORD;
  v_fields JSONB;
  v_number INTEGER;
  v_sub UUID;
  f JSONB;
  v JSONB;
BEGIN
  SELECT * INTO o FROM "feedback_open"(p_interview);
  PERFORM "feedback_check"(p_feedback);
  -- Submitted feedback always says what the interviewer concluded (also the CHECK interview_feedback_submitted_complete).
  IF jsonb_typeof(p_feedback->'overallRating') IS DISTINCT FROM 'number' OR jsonb_typeof(p_feedback->'recommendation') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'feedback_incomplete' USING ERRCODE = 'P0001';
  END IF;
  IF o."version_id" IS NULL THEN
    IF p_evaluation IS NOT NULL THEN
      RAISE EXCEPTION 'feedback_no_evaluation' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    SELECT ver."fields", ver."number" INTO v_fields, v_number FROM "form_template_versions" ver
    WHERE ver."id" = o."version_id" AND ver."organization_id" = o."org" AND ver."template_id" = o."template_id";
    IF p_evaluation IS NOT NULL AND jsonb_typeof(p_evaluation) <> 'object' THEN
      RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
    END IF;
    -- An evaluation form holds no file fields (Ruling R2), so no assignment is needed for the file check.
    PERFORM "rform_check_answers"(v_fields, COALESCE(p_evaluation, '{}'::jsonb), NULL);
  END IF;
  -- The feedback row first (lock order), then the form rows.
  PERFORM "feedback_write"(o."org", o."participant_id", o."feedback_id", p_feedback, NULL, clock_timestamp());
  IF o."version_id" IS NOT NULL THEN
    v_sub := gen_random_uuid();
    INSERT INTO "form_submissions" ("id", "organization_id", "application_id", "template_id", "interview_participant_id", "submitted_by_user_id",
                                    "template_version", "version_id", "notice_version", "submitted_at")
    VALUES (v_sub, o."org", o."application_id", o."template_id", o."participant_id", "app_user_id"(), v_number, o."version_id",
            o."notice_version", clock_timestamp());
    FOR f IN SELECT x FROM jsonb_array_elements(v_fields) x LOOP
      CONTINUE WHEN f->>'type' = 'SECTION';
      v := p_evaluation -> (f->>'key');
      CONTINUE WHEN "iform_empty"(v);
      INSERT INTO "form_answers" ("id", "organization_id", "submission_id", "field_key", "field_label", "field_type", "value", "version_id", "file_index")
      VALUES (gen_random_uuid(), o."org", v_sub, f->>'key', f->>'label', (f->>'type')::"FieldType", v, o."version_id", 0);
    END LOOP;
  END IF;
  -- Only that it was submitted: no scores or words, which colleagues must not see before submitting their own.
  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "ip_address", "user_agent", "created_at")
  VALUES (gen_random_uuid(), o."org", "app_user_id"(), 'feedback.submitted', 'interview', p_interview::TEXT, '{}'::jsonb,
          left(p_ip, 64), left(p_user_agent, 512), clock_timestamp());
  RETURN v_sub;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- The app account writes feedback only through the functions
-- ---------------------------------------------------------------------------
DROP POLICY "interviewer_writes_own" ON "interview_feedback";
DROP POLICY "interviewer_edits_own_draft" ON "interview_feedback";
REVOKE INSERT, UPDATE ON "interview_feedback" FROM hr_runtime;

REVOKE ALL ON FUNCTION "feedback_open"(UUID), "feedback_check"(JSONB), "feedback_check_draft"(UUID, JSONB),
  "feedback_write"(UUID, UUID, UUID, JSONB, JSONB, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_save_feedback_draft"(UUID, JSONB, JSONB, TEXT, TEXT), "app_submit_feedback"(UUID, JSONB, JSONB, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_save_feedback_draft"(UUID, JSONB, JSONB, TEXT, TEXT), "app_submit_feedback"(UUID, JSONB, JSONB, TEXT, TEXT) TO hr_runtime;

COMMIT;
