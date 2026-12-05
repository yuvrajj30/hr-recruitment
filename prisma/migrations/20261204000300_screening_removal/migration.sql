-- Form Builder, step 4 (CafeOS Milestone 6), part 4 of 4: candidate removal and daily housekeeping for screening forms.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 5.2 (step 7), 5.5, 5.6 and 8.
-- Plan: docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md, Task 5.
--
--   1. app_remove_candidate_core: a VERBATIM copy of the live definition (pg_get_functiondef on the test database,
--      kept as tests/db/fixtures/remove-candidate-core-live.sql), plus one block after the existing statements and
--      before the RETURN. A test strips the block and compares the rest with the fixture.
--   2. app_rform_housekeeping (the daily job's account only): pending links past expiry become EXPIRED; every ended
--      link's token hash is erased; staged uploads older than 24 hours are deleted and their keys returned for the job
--      to remove from disk; rate events older than an hour are deleted.
--   3. app_rform_keys_in_use (the daily job's account only): which of the given storage keys a staged upload or a
--      candidate document still refers to, so the job's sweep of the screening/ folder (Ruling R6) deletes only
--      files no row knows.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Removal (verbatim copy plus the screening block)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.app_remove_candidate_core(p_org uuid, p_actor uuid, p_organization_candidate_id uuid, p_now timestamp with time zone, p_reason text)
 RETURNS TABLE(storage_keys text[], applications_kept integer, files integer, profile text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_org UUID := p_org;
  v_actor UUID := p_actor;
  v_oc RECORD;
  v_apps UUID[];
  v_keys TEXT[];
  v_target UUID;
  v_profile TEXT;
BEGIN
  -- Called only by app_remove_candidate (a signed-in person with candidate:delete) and app_remove_due_candidates
  -- (the retention job, no person). Not callable by the app account itself.
  IF v_org IS NULL OR p_now IS NULL OR p_reason IS NULL OR p_reason NOT IN ('staff', 'retention')
     OR (p_reason = 'staff' AND v_actor IS NULL) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT oc.* INTO v_oc FROM "organization_candidates" oc
  WHERE oc."id" = p_organization_candidate_id AND oc."organization_id" = v_org
  FOR UPDATE;
  IF NOT FOUND OR v_oc."removed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'candidate_not_found' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(array_agg(a."id"), '{}') INTO v_apps FROM "applications" a
  WHERE a."organization_candidate_id" = v_oc."id" AND a."organization_id" = v_org;
  IF EXISTS (SELECT 1 FROM "applications" a WHERE a."id" = ANY(v_apps) AND a."stage" NOT IN ('REJECTED', 'WITHDRAWN', 'OFFER_DECLINED')) THEN
    RAISE EXCEPTION 'applications_open' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM "organization_candidates" o WHERE o."candidate_id" = v_oc."candidate_id" AND o."id" <> v_oc."id") THEN
    -- Nobody else has this person: every file of theirs goes, and the profile itself is anonymised.
    v_target := v_oc."candidate_id";
    SELECT COALESCE(array_agg(d."storage_key"), '{}') INTO v_keys FROM "candidate_documents" d
    WHERE d."candidate_id" = v_target AND d."deleted_at" IS NULL;
    UPDATE "candidate_profiles" SET "email" = 'removed-' || "id" || '@removed.invalid', "full_name" = 'Removed candidate',
        "phone" = NULL, "city" = NULL, "linkedin_url" = NULL, "portfolio_url" = NULL, "email_verified_at" = NULL,
        "anonymized_at" = p_now, "updated_at" = p_now
    WHERE "id" = v_target;
    DELETE FROM "candidate_educations" WHERE "candidate_id" = v_target;
    DELETE FROM "candidate_experiences" WHERE "candidate_id" = v_target;
    DELETE FROM "candidate_skills" WHERE "candidate_id" = v_target;
    DELETE FROM "candidate_accounts" WHERE "candidate_id" = v_target;
    v_profile := 'anonymised';
  ELSE
    -- Another organisation still has this person: only this organisation's files go, and this organisation's
    -- record (and its files) move to a new anonymous profile. The other organisation's data is untouched.
    SELECT COALESCE(array_agg(d."storage_key"), '{}') INTO v_keys FROM "candidate_documents" d
    WHERE d."candidate_id" = v_oc."candidate_id" AND d."organization_id" = v_org AND d."deleted_at" IS NULL;
    v_target := gen_random_uuid();
    INSERT INTO "candidate_profiles" ("id", "organization_id", "email", "full_name", "anonymized_at", "created_at", "updated_at")
    VALUES (v_target, v_org, 'removed-' || v_target || '@removed.invalid', 'Removed candidate', p_now, p_now, p_now);
    UPDATE "candidate_documents" SET "candidate_id" = v_target
    WHERE "candidate_id" = v_oc."candidate_id" AND "organization_id" = v_org;
    UPDATE "organization_candidates" SET "candidate_id" = v_target WHERE "id" = v_oc."id";
    v_profile := 'detached';
  END IF;

  UPDATE "candidate_documents" SET "deleted_at" = p_now, "original_name" = 'removed', "sha256" = ''
  WHERE "storage_key" = ANY(v_keys);

  UPDATE "applications" SET "profile_snapshot" = NULL, "source" = NULL, "rejection_reason" = NULL, "status_token_hash" = NULL, "updated_at" = p_now
  WHERE "id" = ANY(v_apps);
  DELETE FROM "application_notes" WHERE "application_id" = ANY(v_apps);
  UPDATE "application_status_history" SET "reason" = NULL WHERE "application_id" = ANY(v_apps) AND "reason" IS NOT NULL;

  UPDATE "organization_candidates" SET "notes" = NULL, "tags" = '{}', "claimed_employee_code" = NULL,
      "removed_at" = p_now, "updated_at" = p_now
  WHERE "id" = v_oc."id";

  -- Interviews and feedback: what HR and interviewers wrote about the person goes; ratings, recommendations,
  -- outcomes, rounds and dates stay (no personal data), so the numbers stay right.
  -- Still-scheduled interviews are cancelled; the place and meeting link are replaced (the kind of interview
  -- still says where it was held, which the table's rules require).
  UPDATE "interviews" SET "round_name" = NULL, "instructions" = NULL,
      "status" = CASE WHEN "status" = 'SCHEDULED' THEN 'CANCELLED'::"InterviewStatus" ELSE "status" END,
      "cancel_reason" = CASE WHEN "status" = 'SCHEDULED' OR "cancel_reason" IS NOT NULL THEN 'Removed with the candidate''s data' END,
      "location" = CASE WHEN "location" IS NULL THEN NULL ELSE 'Removed' END,
      "meeting_link" = CASE WHEN "meeting_link" IS NULL THEN NULL ELSE 'https://removed.invalid' END,
      "updated_at" = p_now
  WHERE "application_id" = ANY(v_apps) AND "organization_id" = v_org;
  UPDATE "interview_feedback" f SET "strengths" = NULL, "weaknesses" = NULL, "notes" = NULL, "updated_at" = p_now
  FROM "interview_participants" ip JOIN "interviews" i ON i."id" = ip."interview_id"
  WHERE f."participant_id" = ip."id" AND i."application_id" = ANY(v_apps) AND f."organization_id" = v_org;
  UPDATE "hiring_decisions" SET "rationale" = NULL WHERE "application_id" = ANY(v_apps) AND "organization_id" = v_org;
  -- A record of the removal, with no personal data.
  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "created_at")
  VALUES (gen_random_uuid(), v_org, v_actor, 'candidate.removed', 'organization_candidate', v_oc."id"::TEXT,
      jsonb_build_object('applicationsKept', cardinality(v_apps), 'filesDeleted', cardinality(v_keys), 'profile', v_profile, 'reason', p_reason),
      p_now);

  -- BEGIN screening block (20261204000300_screening_removal, design 5.5)
  -- Screening links: open ones are cancelled and every token hash is erased; staged uploads are deleted and their
  -- files added to the keys to remove. Submitted answers keep only yes/no and rating values; every other value and
  -- every file link is cleared (the files themselves are candidate documents, already in v_keys above).
  UPDATE "form_assignments"
  SET "status" = CASE WHEN "status" = 'PENDING' THEN 'CANCELLED'::"AssignmentStatus" ELSE "status" END,
      "cancelled_at" = CASE WHEN "status" = 'PENDING' THEN p_now ELSE "cancelled_at" END,
      "access_token_hash" = NULL
  WHERE "application_id" = ANY(v_apps) AND "organization_id" = v_org AND ("status" = 'PENDING' OR "access_token_hash" IS NOT NULL);
  WITH gone AS (DELETE FROM "form_upload_stage" st WHERE st."application_id" = ANY(v_apps) AND st."organization_id" = v_org
                RETURNING st."storage_key")
  SELECT v_keys || COALESCE(array_agg(g."storage_key"), '{}') INTO v_keys FROM gone g;
  UPDATE "form_answers" fa
  SET "value" = CASE WHEN fa."field_type" IN ('YES_NO', 'RATING') THEN fa."value" END, "document_id" = NULL
  FROM "form_submissions" fs
  WHERE fa."submission_id" = fs."id" AND fa."organization_id" = v_org AND fs."application_id" = ANY(v_apps)
    AND (fa."document_id" IS NOT NULL OR (fa."value" IS NOT NULL AND fa."field_type" NOT IN ('YES_NO', 'RATING')));
  -- END screening block

  RETURN QUERY SELECT v_keys, cardinality(v_apps), cardinality(v_keys), v_profile;
END;
$function$

;

-- ---------------------------------------------------------------------------
-- 2. Housekeeping
-- ---------------------------------------------------------------------------
-- Rows are taken with SKIP LOCKED: a link a candidate is submitting right now is simply left for tomorrow.
CREATE FUNCTION "app_rform_housekeeping"() RETURNS TABLE ("storage_key" TEXT) AS $$
#variable_conflict use_column
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'maintenance' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE "form_assignments" a SET "status" = 'EXPIRED', "access_token_hash" = NULL
  WHERE a."id" IN (SELECT x."id" FROM "form_assignments" x WHERE x."status" = 'PENDING' AND x."token_expires_at" <= clock_timestamp()
                   FOR UPDATE SKIP LOCKED);
  UPDATE "form_assignments" a SET "access_token_hash" = NULL
  WHERE a."id" IN (SELECT x."id" FROM "form_assignments" x WHERE x."status" <> 'PENDING' AND x."access_token_hash" IS NOT NULL
                   FOR UPDATE SKIP LOCKED);
  DELETE FROM "form_link_rate_events" e WHERE e."created_at" < clock_timestamp() - interval '1 hour';
  RETURN QUERY
  WITH links AS (SELECT x."id" FROM "form_assignments" x
                 WHERE EXISTS (SELECT 1 FROM "form_upload_stage" st WHERE st."assignment_id" = x."id"
                                 AND st."created_at" < clock_timestamp() - interval '24 hours')
                 FOR UPDATE SKIP LOCKED)
  DELETE FROM "form_upload_stage" st USING links l
  WHERE st."assignment_id" = l."id" AND st."created_at" < clock_timestamp() - interval '24 hours'
  RETURNING st."storage_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_rform_keys_in_use"(p_keys TEXT[]) RETURNS TEXT[] AS $$
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'maintenance' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_keys IS NULL OR cardinality(p_keys) > 10000 THEN
    RAISE EXCEPTION 'too many keys' USING ERRCODE = 'P0001';
  END IF;
  RETURN COALESCE((SELECT array_agg(k) FROM unnest(p_keys) k
                   WHERE EXISTS (SELECT 1 FROM "form_upload_stage" st WHERE st."storage_key" = k)
                      OR EXISTS (SELECT 1 FROM "candidate_documents" d WHERE d."storage_key" = k)), '{}');
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "app_rform_housekeeping"(), "app_rform_keys_in_use"(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_rform_housekeeping"(), "app_rform_keys_in_use"(TEXT[]) TO hr_maintenance;

COMMIT;
