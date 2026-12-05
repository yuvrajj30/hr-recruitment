-- Form Builder, step 4 follow-up (audit 5 Dec 2026): a screening submission records the privacy notice version the
-- candidate was shown when they sent it, not the one current when HR sent the link (design 5.2.8: "each submission
-- stores the notice version"). app_rform_submit gains p_notice_version; the body is otherwise the definition from
-- 20261204000200_screening_links unchanged. The link keeps its own notice_version (the version at send).

BEGIN;

DROP FUNCTION "app_rform_submit"(JSONB);

CREATE FUNCTION "app_rform_submit"(p_answers JSONB, p_notice_version TEXT) RETURNS TABLE ("leftover_keys" TEXT[]) AS $$
#variable_conflict use_column
DECLARE
  v_a "form_assignments" := "rform_lock"();
  v_fields JSONB := "rform_fields"(v_a);
  v_number INTEGER;
  v_candidate UUID;
  v_sub UUID := gen_random_uuid();
  v_doc UUID;
  v_left TEXT[];
  v_answers INTEGER := 0;
  v_files INTEGER := 0;
  f JSONB;
  v JSONB;
  st "form_upload_stage";
  i BIGINT;
  e TEXT;
BEGIN
  IF p_notice_version IS NULL OR char_length(p_notice_version) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'form_bad_link' USING ERRCODE = 'P0001';
  END IF;
  -- 6. Validate against the pinned version.
  PERFORM "rform_check_answers"(v_fields, p_answers, v_a."id");
  SELECT ver."number" INTO v_number FROM "form_template_versions" ver WHERE ver."id" = v_a."version_id";
  SELECT oc."candidate_id" INTO v_candidate
  FROM "applications" p JOIN "organization_candidates" oc ON oc."id" = p."organization_candidate_id" AND oc."organization_id" = p."organization_id"
  WHERE p."id" = v_a."application_id" AND p."organization_id" = v_a."organization_id";
  -- 7. The submission, its answers and documents.
  INSERT INTO "form_submissions" ("id", "organization_id", "application_id", "template_id", "assignment_id", "template_version",
                                  "version_id", "notice_version")
  VALUES (v_sub, v_a."organization_id", v_a."application_id", v_a."template_id", v_a."id", v_number, v_a."version_id", p_notice_version);
  FOR f IN SELECT x FROM jsonb_array_elements(v_fields) x LOOP
    CONTINUE WHEN f->>'type' = 'SECTION';
    v := p_answers -> (f->>'key');
    CONTINUE WHEN "iform_empty"(v);
    IF f->>'type' = 'FILE_UPLOAD' THEN
      FOR e, i IN SELECT x, n FROM jsonb_array_elements_text(v) WITH ORDINALITY AS y(x, n) LOOP
        SELECT s.* INTO st FROM "form_upload_stage" s WHERE s."id" = e::uuid AND s."assignment_id" = v_a."id";
        INSERT INTO "candidate_documents" ("id", "candidate_id", "organization_id", "application_id", "kind", "original_name", "storage_key",
                                           "mime_type", "size_bytes", "sha256")
        VALUES (gen_random_uuid(), v_candidate, v_a."organization_id", v_a."application_id", 'ADDITIONAL', st."safe_name", st."storage_key",
                st."mime_type", st."size_bytes", st."sha256")
        RETURNING "id" INTO v_doc;
        INSERT INTO "form_answers" ("id", "organization_id", "submission_id", "field_key", "field_label", "field_type", "value",
                                    "document_id", "version_id", "file_index")
        VALUES (gen_random_uuid(), v_a."organization_id", v_sub, f->>'key', f->>'label', 'FILE_UPLOAD', NULL, v_doc, v_a."version_id", (i - 1)::SMALLINT);
        DELETE FROM "form_upload_stage" s WHERE s."id" = st."id";
        v_files := v_files + 1;
      END LOOP;
    ELSE
      INSERT INTO "form_answers" ("id", "organization_id", "submission_id", "field_key", "field_label", "field_type", "value",
                                  "version_id", "file_index")
      VALUES (gen_random_uuid(), v_a."organization_id", v_sub, f->>'key', f->>'label', (f->>'type')::"FieldType", v, v_a."version_id", 0);
      v_answers := v_answers + 1;
    END IF;
  END LOOP;
  WITH gone AS (DELETE FROM "form_upload_stage" s WHERE s."assignment_id" = v_a."id" RETURNING s."storage_key")
  SELECT COALESCE(array_agg(g."storage_key"), '{}') INTO v_left FROM gone g;
  -- 8. Single use: mark it submitted and erase the token hash.
  UPDATE "form_assignments" SET "status" = 'SUBMITTED', "completed_at" = clock_timestamp(), "access_token_hash" = NULL WHERE "id" = v_a."id";
  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "actor_label", "action", "entity_type", "entity_id", "metadata")
  VALUES (gen_random_uuid(), v_a."organization_id", NULL, 'candidate link', 'screening.submitted', 'form_assignment', v_a."id"::TEXT,
          jsonb_build_object('submissionId', v_sub, 'applicationId', v_a."application_id", 'templateVersion', v_number,
                             'answers', v_answers, 'files', v_files));
  RETURN QUERY SELECT v_left;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "app_rform_submit"(JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_rform_submit"(JSONB, TEXT) TO hr_runtime;

COMMIT;
