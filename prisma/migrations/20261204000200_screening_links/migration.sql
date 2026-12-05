-- Form Builder, step 4 (CafeOS Milestone 6), part 3 of 4: candidate screening links.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 5.2, 5.4, 5.6, 8 and 9.
-- Plan: docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md, Task 4.
--
--   - HR (form:assign) sends a published screening template to an open application: app_rform_send stores only the
--     SHA-256 hash of the link's random token, pinned to the template's current version. HR may cancel a pending link.
--   - Closing an application (REJECTED, WITHDRAWN, OFFER_DECLINED or JOINED) cancels its pending links in the same
--     transaction, through a trigger on applications.
--   - The candidate's page runs in the database mode 'candidate_form', which has no table policy at all: the raw token
--     travels in the setting app.form_token, and only the app_rform_* functions below read or write anything, for that
--     one link. No organisation setting is read.
--   - Rate limits are counted by app_rform_allowed, which the app calls in its own transaction before each open, upload
--     and submit, so a refused attempt is still counted.
--   - Every write takes the locks of design 5.6: organization_candidates FOR SHARE, then the application FOR SHARE, then
--     the link FOR UPDATE, and checks again after the locks are held.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Helpers (not granted to the app account)
-- ---------------------------------------------------------------------------
-- Stages that close an application for screening (Ruling R7: JOINED too).
CREATE FUNCTION "rform_closed_stage"(p_stage "ApplicationStage") RETURNS BOOLEAN AS $$
  SELECT p_stage IN ('REJECTED', 'WITHDRAWN', 'OFFER_DECLINED', 'JOINED');
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The caller must be in the candidate_form mode.
CREATE FUNCTION "rform_require_mode"() RETURNS void AS $$
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'candidate_form' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- The SHA-256 hash (hex) of the raw token in app.form_token, or NULL when there is none or it is malformed.
CREATE FUNCTION "rform_token_hash"() RETURNS TEXT AS $$
DECLARE
  v TEXT := "app_setting"('form_token');
BEGIN
  PERFORM "rform_require_mode"();
  IF v IS NULL OR v !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  RETURN encode(sha256(convert_to(v, 'UTF8')), 'hex');
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- Design 5.2 step 5, points 1 to 5: find the link by its hash without a lock, take the locks of 5.6 in order, then
-- check everything again. Returns the locked link.
CREATE FUNCTION "rform_lock"() RETURNS "form_assignments" AS $$
DECLARE
  v_hash TEXT := "rform_token_hash"();
  v_found "form_assignments";
  v_a "form_assignments";
  v_ocid UUID;
  v_oc "organization_candidates";
  v_p "applications";
BEGIN
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'form_link_unavailable' USING ERRCODE = 'P0001';
  END IF;
  SELECT a.* INTO v_found FROM "form_assignments" a WHERE a."access_token_hash" = v_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'form_link_unavailable' USING ERRCODE = 'P0001';
  END IF;
  SELECT p."organization_candidate_id" INTO v_ocid
  FROM "applications" p WHERE p."id" = v_found."application_id" AND p."organization_id" = v_found."organization_id";
  SELECT oc.* INTO v_oc FROM "organization_candidates" oc
  WHERE oc."id" = v_ocid AND oc."organization_id" = v_found."organization_id" FOR SHARE;
  SELECT p.* INTO v_p FROM "applications" p
  WHERE p."id" = v_found."application_id" AND p."organization_id" = v_found."organization_id" FOR SHARE;
  SELECT a.* INTO v_a FROM "form_assignments" a WHERE a."id" = v_found."id" FOR UPDATE;
  IF v_oc."id" IS NULL OR v_p."id" IS NULL OR v_a."id" IS NULL OR v_p."organization_candidate_id" IS DISTINCT FROM v_oc."id"
     OR v_a."application_id" IS DISTINCT FROM v_found."application_id" THEN
    RAISE EXCEPTION 'form_link_unavailable' USING ERRCODE = 'P0001';
  END IF;
  IF v_oc."removed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'candidate_removed' USING ERRCODE = 'P0001';
  END IF;
  IF "rform_closed_stage"(v_p."stage") THEN
    RAISE EXCEPTION 'application_closed' USING ERRCODE = 'P0001';
  END IF;
  IF v_a."status" = 'SUBMITTED' THEN
    RAISE EXCEPTION 'form_link_used' USING ERRCODE = 'P0001';
  END IF;
  IF v_a."status" <> 'PENDING' OR v_a."access_token_hash" IS DISTINCT FROM v_hash THEN
    RAISE EXCEPTION 'form_link_unavailable' USING ERRCODE = 'P0001';
  END IF;
  IF v_a."token_expires_at" <= clock_timestamp() THEN
    RAISE EXCEPTION 'form_link_expired' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_a;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The fields of the link's pinned version.
CREATE FUNCTION "rform_fields"(p_a "form_assignments") RETURNS JSONB AS $$
  SELECT v."fields" FROM "form_template_versions" v
  WHERE v."id" = p_a."version_id" AND v."organization_id" = p_a."organization_id" AND v."template_id" = p_a."template_id";
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- Ruling R4: a copy of iform_check_answers (20261129000300); only the file check differs, reading this link's staged
-- uploads instead of internal_form_files. A test compares the two on a shared answer table.
CREATE FUNCTION "rform_check_answers"(p_fields JSONB, p_answers JSONB, p_assignment UUID) RETURNS void AS $$
DECLARE
  f JSONB;
  v JSONB;
  c JSONB;
  t TEXT;
  s TEXT;
  n NUMERIC;
  v_cap INTEGER;
BEGIN
  PERFORM "form_check_answers_size"(p_answers);
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_answers) k
             WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) x WHERE x->>'key' = k AND x->>'type' <> 'SECTION')) THEN
    RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
  END IF;
  FOR f IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
    t := f->>'type';
    CONTINUE WHEN t = 'SECTION';
    v := p_answers -> (f->>'key');
    c := COALESCE(NULLIF(f->'config', 'null'::jsonb), '{}'::jsonb);
    IF "iform_empty"(v) THEN
      IF COALESCE((f->>'required')::boolean, false) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      CONTINUE;
    END IF;
    IF t IN ('SHORT_TEXT', 'LONG_TEXT', 'EMAIL', 'PHONE', 'URL', 'DATE', 'DROPDOWN', 'RADIO', 'AMOUNT') THEN
      IF jsonb_typeof(v) <> 'string' THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      s := v #>> '{}';
    END IF;
    IF (t IN ('SHORT_TEXT', 'LONG_TEXT') AND char_length(btrim(s)) > LEAST(COALESCE((c->>'maxLength')::int, 4000), CASE WHEN t = 'SHORT_TEXT' THEN 200 ELSE 4000 END))
       OR (t = 'EMAIL' AND (char_length(s) > 254 OR btrim(s) !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'))
       OR (t = 'PHONE' AND btrim(s) !~ '^\+?[0-9 ()-]{7,20}$')
       OR (t = 'URL' AND (char_length(s) > 500 OR btrim(s) !~* '^https://[^\s]+$'))
       OR (t = 'DATE' AND (NOT "form_is_day"(s) OR (c ? 'minDate' AND s < c->>'minDate') OR (c ? 'maxDate' AND s > c->>'maxDate')))
       OR (t IN ('DROPDOWN', 'RADIO') AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f->'options') o WHERE o->>'key' = s))
       OR (t = 'YES_NO' AND jsonb_typeof(v) <> 'boolean')
       OR (t = 'RESUME_UPLOAD') THEN
      RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
    END IF;
    IF t = 'AMOUNT' THEN
      IF btrim(s) !~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$' THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      IF btrim(s)::numeric <= 0 OR btrim(s)::numeric > 1000000 THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t = 'NUMBER' THEN
      IF NOT "form_number_in_range"(v) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      n := v::numeric;
      IF (COALESCE((c->>'integer')::boolean, false) AND n <> trunc(n)) OR (c ? 'min' AND n < (c->>'min')::numeric)
         OR (c ? 'max' AND n > (c->>'max')::numeric) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t = 'RATING' THEN
      IF NOT "form_int_between"(v, 1, COALESCE((c->>'scale')::int, 5)) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t IN ('CHECKBOXES', 'FILE_UPLOAD') THEN
      IF jsonb_typeof(v) <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(v) e WHERE jsonb_typeof(e) <> 'string')
         OR (SELECT count(DISTINCT e) FROM jsonb_array_elements(v) e) <> jsonb_array_length(v) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      IF t = 'CHECKBOXES' THEN
        IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v) e
                   WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f->'options') o WHERE o->>'key' = e))
           OR (c ? 'minChoices' AND jsonb_array_length(v) < (c->>'minChoices')::int)
           OR (c ? 'maxChoices' AND jsonb_array_length(v) > (c->>'maxChoices')::int) THEN
          RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_cap := COALESCE((c->>'maxFiles')::int, 1);
        IF jsonb_array_length(v) > v_cap
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(v) e
                      WHERE e !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                         OR NOT EXISTS (SELECT 1 FROM "form_upload_stage" st
                                        WHERE st."id" = e::uuid AND st."assignment_id" = p_assignment AND st."field_key" = f->>'key')) THEN
          RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. HR: send and cancel (staff mode, form:assign)
-- ---------------------------------------------------------------------------
CREATE FUNCTION "app_rform_send"(p_application UUID, p_template UUID, p_token_hash TEXT, p_days INTEGER, p_notice_version TEXT)
RETURNS UUID AS $$
DECLARE
  v_org UUID := "form_require"('form:assign');
  v_ocid UUID;
  v_oc "organization_candidates";
  v_p "applications";
  v_t "form_templates";
  v_id UUID := gen_random_uuid();
BEGIN
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 30 OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_notice_version IS NULL OR char_length(p_notice_version) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'form_bad_link' USING ERRCODE = 'P0001';
  END IF;
  SELECT p."organization_candidate_id" INTO v_ocid FROM "applications" p WHERE p."id" = p_application AND p."organization_id" = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  SELECT oc.* INTO v_oc FROM "organization_candidates" oc WHERE oc."id" = v_ocid AND oc."organization_id" = v_org FOR SHARE;
  SELECT p.* INTO v_p FROM "applications" p WHERE p."id" = p_application AND p."organization_id" = v_org FOR SHARE;
  IF v_oc."id" IS NULL OR v_p."organization_candidate_id" IS DISTINCT FROM v_oc."id" THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_oc."removed_at" IS NOT NULL THEN
    RAISE EXCEPTION 'candidate_removed' USING ERRCODE = 'P0001';
  END IF;
  IF "rform_closed_stage"(v_p."stage") THEN
    RAISE EXCEPTION 'application_closed' USING ERRCODE = 'P0001';
  END IF;
  SELECT t.* INTO v_t FROM "form_templates" t
  WHERE t."id" = p_template AND t."organization_id" = v_org AND t."family" = 'RECRUITMENT' AND "form_is_screening_purpose"(t."purpose")
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_t."status" <> 'PUBLISHED' OR v_t."current_version_id" IS NULL THEN
    RAISE EXCEPTION 'form_not_published' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "form_assignments" ("id", "organization_id", "application_id", "template_id", "version_id", "stage_at_assignment",
                                  "assigned_by_id", "status", "access_token_hash", "token_expires_at", "notice_version")
  VALUES (v_id, v_org, v_p."id", v_t."id", v_t."current_version_id", v_p."stage", "app_user_id"(), 'PENDING', p_token_hash,
          clock_timestamp() + make_interval(days => p_days), p_notice_version);
  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata")
  VALUES (gen_random_uuid(), v_org, "app_user_id"(), 'screening.link_sent', 'form_assignment', v_id::TEXT,
          jsonb_build_object('applicationId', v_p."id", 'templateId', v_t."id", 'versionId', v_t."current_version_id", 'days', p_days));
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Lock order (design 5.6): application FOR SHARE, then the link FOR UPDATE.
CREATE FUNCTION "app_rform_cancel"(p_assignment UUID) RETURNS void AS $$
DECLARE
  v_org UUID := "form_require"('form:assign');
  v_app UUID;
  v_a "form_assignments";
BEGIN
  SELECT a."application_id" INTO v_app FROM "form_assignments" a WHERE a."id" = p_assignment AND a."organization_id" = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  PERFORM 1 FROM "applications" p WHERE p."id" = v_app AND p."organization_id" = v_org FOR SHARE;
  SELECT a.* INTO v_a FROM "form_assignments" a WHERE a."id" = p_assignment AND a."organization_id" = v_org FOR UPDATE;
  IF v_a."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  UPDATE "form_assignments"
  SET "status" = 'CANCELLED', "cancelled_at" = clock_timestamp(), "cancelled_by_id" = "app_user_id"(), "access_token_hash" = NULL
  WHERE "id" = v_a."id";
  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata")
  VALUES (gen_random_uuid(), v_org, "app_user_id"(), 'screening.link_cancelled', 'form_assignment', v_a."id"::TEXT,
          jsonb_build_object('applicationId', v_a."application_id"));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Closing an application cancels its pending links in the same transaction (design 5.2 step 6). The application row
-- is already locked by the UPDATE that fired this, so the order of 5.6 holds.
CREATE FUNCTION "cancel_screening_links"() RETURNS trigger AS $$
BEGIN
  UPDATE "form_assignments"
  SET "status" = 'CANCELLED', "cancelled_at" = clock_timestamp(),
      "cancelled_by_id" = CASE WHEN "app_mode"() = 'staff' THEN "app_user_id"() END, "access_token_hash" = NULL
  WHERE "organization_id" = NEW."organization_id" AND "application_id" = NEW."id" AND "status" = 'PENDING';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "applications_cancel_screening_links" AFTER UPDATE OF "stage" ON "applications" FOR EACH ROW
  WHEN (NEW."stage" IN ('REJECTED', 'WITHDRAWN', 'OFFER_DECLINED', 'JOINED') AND OLD."stage" IS DISTINCT FROM NEW."stage")
  EXECUTE FUNCTION "cancel_screening_links"();

-- ---------------------------------------------------------------------------
-- 3. The candidate's link (candidate_form mode)
-- ---------------------------------------------------------------------------
-- Rate limits (screening-rules.ts LINK_LIMITS): per address per 10 minutes, per link per hour; visitors without a known
-- address share one bucket five times as large. Only allowed attempts are recorded, so a flood does not grow the table.
CREATE FUNCTION "app_rform_allowed"(p_action TEXT, p_address_hash TEXT) RETURNS BOOLEAN AS $$
DECLARE
  v_link TEXT := "rform_token_hash"();
  v_bucket TEXT := 'address';
  v_key TEXT := p_address_hash;
  v_per_address INTEGER;
  v_per_link INTEGER;
  v_ok BOOLEAN;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('open', 'upload', 'submit') THEN
    RAISE EXCEPTION 'form_bad_link' USING ERRCODE = 'P0001';
  END IF;
  v_per_address := CASE p_action WHEN 'open' THEN 30 WHEN 'upload' THEN 20 ELSE 5 END;
  v_per_link := CASE p_action WHEN 'open' THEN 60 WHEN 'upload' THEN 20 ELSE 5 END;
  IF p_address_hash IS NULL OR p_address_hash !~ '^[0-9a-f]{64}$' THEN
    v_bucket := 'unknown_address';
    v_key := encode(sha256(convert_to('unknown', 'UTF8')), 'hex');
    v_per_address := v_per_address * 5;
  END IF;
  -- One counter at a time per key, so two requests at once cannot both take the last place.
  PERFORM pg_advisory_xact_lock(hashtextextended('rform:' || v_bucket || ':' || p_action || ':' || v_key, 0));
  IF v_link IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('rform:link:' || p_action || ':' || v_link, 0));
  END IF;
  v_ok := (SELECT count(*) FROM "form_link_rate_events" e
           WHERE e."bucket" = v_bucket AND e."action" = p_action AND e."key_hash" = v_key
             AND e."created_at" > clock_timestamp() - interval '10 minutes') < v_per_address
      AND (v_link IS NULL OR (SELECT count(*) FROM "form_link_rate_events" e
                              WHERE e."bucket" = 'link' AND e."action" = p_action AND e."key_hash" = v_link
                                AND e."created_at" > clock_timestamp() - interval '60 minutes') < v_per_link);
  IF v_ok THEN
    INSERT INTO "form_link_rate_events" ("bucket", "action", "key_hash") VALUES (v_bucket, p_action, v_key);
    IF v_link IS NOT NULL THEN
      INSERT INTO "form_link_rate_events" ("bucket", "action", "key_hash") VALUES ('link', p_action, v_link);
    END IF;
  END IF;
  RETURN v_ok;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- What the page shows. Every column but state is NULL unless the link is open. A used or cancelled link has no hash
-- any more, so it reads as unavailable (Task 4 ruling).
CREATE FUNCTION "app_rform_open"()
RETURNS TABLE ("state" TEXT, "organization_name" TEXT, "job_title" TEXT, "form_title" TEXT, "fields" JSONB, "privacy_path" TEXT, "staged" JSONB) AS $$
#variable_conflict use_column
DECLARE
  v_hash TEXT := "rform_token_hash"();
  v_a "form_assignments";
  v_open BOOLEAN;
BEGIN
  IF v_hash IS NOT NULL THEN
    SELECT a.* INTO v_a FROM "form_assignments" a WHERE a."access_token_hash" = v_hash AND a."status" = 'PENDING';
  END IF;
  IF v_a."id" IS NOT NULL THEN
    SELECT oc."removed_at" IS NULL AND NOT "rform_closed_stage"(p."stage") INTO v_open
    FROM "applications" p JOIN "organization_candidates" oc ON oc."id" = p."organization_candidate_id" AND oc."organization_id" = p."organization_id"
    WHERE p."id" = v_a."application_id" AND p."organization_id" = v_a."organization_id";
  END IF;
  IF v_open IS NOT TRUE THEN
    RETURN QUERY SELECT 'unavailable'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::JSONB;
    RETURN;
  END IF;
  IF v_a."token_expires_at" <= clock_timestamp() THEN
    RETURN QUERY SELECT 'expired'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::JSONB, NULL::TEXT, NULL::JSONB;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT 'open'::TEXT, o."name", j."title", t."title", v."fields", '/careers/' || o."slug" || '/privacy',
         COALESCE((SELECT jsonb_agg(jsonb_build_object('id', st."id", 'fieldKey', st."field_key", 'name', st."safe_name", 'size', st."size_bytes")
                                    ORDER BY st."created_at", st."id")
                   FROM "form_upload_stage" st WHERE st."assignment_id" = v_a."id"), '[]'::jsonb)
  FROM "organizations" o
  JOIN "applications" p ON p."organization_id" = o."id" AND p."id" = v_a."application_id"
  JOIN "job_openings" j ON j."organization_id" = o."id" AND j."id" = p."job_id"
  JOIN "form_templates" t ON t."organization_id" = o."id" AND t."id" = v_a."template_id"
  JOIN "form_template_versions" v ON v."organization_id" = o."id" AND v."id" = v_a."version_id"
  WHERE o."id" = v_a."organization_id";
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- A file the app has already stored (checked by its content) is staged for a file field of the pinned version.
-- Limits (design 8): the field's kinds; 5 MB a file; the field's maxFiles (at most 3); 15 MB per link.
CREATE FUNCTION "app_rform_upload"(p_field_key TEXT, p_storage_key TEXT, p_safe_name TEXT, p_mime TEXT, p_size INTEGER, p_sha256 TEXT)
RETURNS UUID AS $$
DECLARE
  v_a "form_assignments" := "rform_lock"();
  v_field JSONB;
  v_kind TEXT := CASE WHEN p_mime = 'application/pdf' THEN 'pdf' WHEN p_mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/heic') THEN 'photo' END;
  v_id UUID;
BEGIN
  SELECT x INTO v_field FROM jsonb_array_elements("rform_fields"(v_a)) x WHERE x->>'key' = p_field_key AND x->>'type' = 'FILE_UPLOAD';
  IF v_field IS NULL OR v_kind IS NULL OR NOT (COALESCE(v_field #> '{config,kinds}', '["photo", "pdf"]'::jsonb) ? v_kind) THEN
    RAISE EXCEPTION 'form_file_kind' USING ERRCODE = 'P0001';
  END IF;
  IF p_storage_key IS NULL OR p_storage_key !~ '^screening/[0-9]{4}/[0-9a-f-]{36}$' OR p_size IS NULL OR p_size < 1
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' OR char_length(btrim(COALESCE(p_safe_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'form_bad_file' USING ERRCODE = 'P0001';
  END IF;
  IF p_size > 5242880
     OR (SELECT count(*) FROM "form_upload_stage" st WHERE st."assignment_id" = v_a."id" AND st."field_key" = p_field_key)
        >= LEAST(COALESCE((v_field #>> '{config,maxFiles}')::int, 1), 3)
     OR (SELECT COALESCE(sum(st."size_bytes"), 0) FROM "form_upload_stage" st WHERE st."assignment_id" = v_a."id") + p_size > 15728640 THEN
    RAISE EXCEPTION 'form_file_limit' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "form_upload_stage" ("organization_id", "application_id", "template_id", "assignment_id", "field_key", "storage_key",
                                   "safe_name", "mime_type", "size_bytes", "sha256")
  VALUES (v_a."organization_id", v_a."application_id", v_a."template_id", v_a."id", p_field_key, p_storage_key, btrim(p_safe_name),
          p_mime, p_size, p_sha256)
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- The candidate takes back a staged file before submitting. Returns its storage key, so the app deletes the file.
CREATE FUNCTION "app_rform_unstage"(p_stage_id UUID) RETURNS TEXT AS $$
DECLARE
  v_a "form_assignments" := "rform_lock"();
  v_key TEXT;
BEGIN
  DELETE FROM "form_upload_stage" st WHERE st."id" = p_stage_id AND st."assignment_id" = v_a."id" RETURNING st."storage_key" INTO v_key;
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_key;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Design 5.2 step 5, in its order: rform_lock does points 1 to 5; then validate, write, and use up the link.
-- File answers become candidate documents (ADDITIONAL) of the application, one answer row per file (Ruling R3).
-- Staged files the answers do not use are deleted, and their storage keys returned for the app to remove from disk.
CREATE FUNCTION "app_rform_submit"(p_answers JSONB) RETURNS TABLE ("leftover_keys" TEXT[]) AS $$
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
  -- 6. Validate against the pinned version.
  PERFORM "rform_check_answers"(v_fields, p_answers, v_a."id");
  SELECT ver."number" INTO v_number FROM "form_template_versions" ver WHERE ver."id" = v_a."version_id";
  SELECT oc."candidate_id" INTO v_candidate
  FROM "applications" p JOIN "organization_candidates" oc ON oc."id" = p."organization_candidate_id" AND oc."organization_id" = p."organization_id"
  WHERE p."id" = v_a."application_id" AND p."organization_id" = v_a."organization_id";
  -- 7. The submission, its answers and documents.
  INSERT INTO "form_submissions" ("id", "organization_id", "application_id", "template_id", "assignment_id", "template_version",
                                  "version_id", "notice_version")
  VALUES (v_sub, v_a."organization_id", v_a."application_id", v_a."template_id", v_a."id", v_number, v_a."version_id", v_a."notice_version");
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

-- ---------------------------------------------------------------------------
-- 4. Rights
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION "rform_closed_stage"("ApplicationStage"), "rform_require_mode"(), "rform_token_hash"(), "rform_lock"(),
  "rform_fields"("form_assignments"), "rform_check_answers"(JSONB, JSONB, UUID), "cancel_screening_links"() FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_rform_send"(UUID, UUID, TEXT, INTEGER, TEXT), "app_rform_cancel"(UUID), "app_rform_allowed"(TEXT, TEXT),
  "app_rform_open"(), "app_rform_upload"(TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT), "app_rform_unstage"(UUID), "app_rform_submit"(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_rform_send"(UUID, UUID, TEXT, INTEGER, TEXT), "app_rform_cancel"(UUID), "app_rform_allowed"(TEXT, TEXT),
  "app_rform_open"(), "app_rform_upload"(TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT), "app_rform_unstage"(UUID), "app_rform_submit"(JSONB) TO hr_runtime;

COMMIT;
