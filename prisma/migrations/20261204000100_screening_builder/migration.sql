-- Form Builder, step 4 (CafeOS Milestone 6), part 2: the builder takes candidate screening templates.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 4.3, 5.2 step 8 and D6/D15.
-- Plan: docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md, Task 3.
--
--   - The builder functions accept a RECRUITMENT template whose purpose is one a candidate fills in: TECHNICAL_SCREENING,
--     HR_SCREENING or ADDITIONAL_INFORMATION. INITIAL_APPLICATION (D15, not in this milestone) and INTERVIEW_EVALUATION
--     (step 5) stay refused with form_family_not_available. A recruitment template has no starter, subject or review.
--   - A candidate form never publishes a RATING, RESUME_UPLOAD or AMOUNT field (design 4.3; Ruling R2 of the plan), and
--     never holds a question about a date of birth, identity numbers or health (D6): refused at save and at publish.
--     The words are those of SENSITIVE_TERMS in src/lib/forms/screening-rules.ts; a test checks the two agree.
-- Each CREATE OR REPLACE below is a verbatim copy of the live definition (pg_get_functiondef on the test database,
-- 4 Dec 2026; last defined in the migration named in its comment) plus the branch marked "step 4". Signatures, owners
-- and rights are unchanged.
BEGIN;

-- D6: true when a text mentions a date of birth, identity numbers or health, as whole words, case ignored.
CREATE FUNCTION "form_is_sensitive"(p TEXT) RETURNS BOOLEAN AS $$
  SELECT p IS NOT NULL AND p ~* ('(^|[^A-Za-z0-9_])(' || array_to_string(ARRAY[
    'date\s+of\s+birth', 'birth\s+date', 'birthdate', 'dob', 'aadhaar', 'aadhar', 'pan\s+card', 'pan\s+number', 'passport',
    'voter\s+id', 'identity\s+number', 'id\s+number', 'national\s+id', 'health', 'medical', 'illness', 'disease', 'disability',
    'pregnant', 'pregnancy'], '|') || ')([^A-Za-z0-9_]|$)');
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "form_is_sensitive"(TEXT) FROM PUBLIC;

-- True when any field's label, description or option label is sensitive.
CREATE FUNCTION "form_has_sensitive_field"(p_fields JSONB) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_fields) f
    WHERE "form_is_sensitive"(f->>'label') OR "form_is_sensitive"(f->>'description')
       OR (jsonb_typeof(f->'options') = 'array'
           AND EXISTS (SELECT 1 FROM jsonb_array_elements(f->'options') o WHERE "form_is_sensitive"(o->>'label'))));
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "form_has_sensitive_field"(JSONB) FROM PUBLIC;

-- The purposes a candidate fills in (step 4).
CREATE FUNCTION "form_is_screening_purpose"(p "FormPurpose") RETURNS BOOLEAN AS $$
  SELECT p IN ('TECHNICAL_SCREENING', 'HR_SCREENING', 'ADDITIONAL_INFORMATION');
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "form_is_screening_purpose"("FormPurpose") FROM PUBLIC;

-- Copy of 20261128000200_form_builder_family_guard; step 4: a screening template is allowed too.
CREATE OR REPLACE FUNCTION public.form_lock(p_template uuid)
 RETURNS form_templates
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_org UUID := "form_require"('form:manage');
  v_t "form_templates";
BEGIN
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = p_template AND t."organization_id" = v_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  -- step 4: candidate screening templates are built here too.
  IF v_t."family" <> 'INTERNAL' AND NOT (v_t."family" = 'RECRUITMENT' AND "form_is_screening_purpose"(v_t."purpose")) THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$function$
;

-- Copy of 20261128000100_form_builder_definitions; step 4: a RECRUITMENT template with a screening purpose.
CREATE OR REPLACE FUNCTION public.app_form_create_template(p_title text, p_description text, p_family text, p_purpose "FormPurpose", p_starter text, p_subject text, p_review text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_org UUID := "form_require"('form:manage');
  v_id UUID := gen_random_uuid();
BEGIN
  -- step 4: a candidate screening template (the settings are checked to be empty by form_check_settings).
  IF p_family IS DISTINCT FROM 'INTERNAL' AND NOT (p_family = 'RECRUITMENT' AND "form_is_screening_purpose"(p_purpose)) THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_title"(p_title, p_description);
  PERFORM "form_check_settings"(p_purpose, p_starter, p_subject, p_review);
  INSERT INTO "form_templates" ("id", "organization_id", "title", "description", "purpose", "family", "starter", "subject", "review",
                                "status", "created_by_id", "updated_at")
  VALUES (v_id, v_org, btrim(p_title), NULLIF(btrim(p_description), ''), p_purpose, p_family, p_starter, p_subject, p_review,
          'DRAFT', "app_user_id"(), now());
  RETURN v_id;
END;
$function$
;

-- Copy of 20261203000000_voucher_sign_off; step 4: a screening purpose takes no settings at all.
CREATE OR REPLACE FUNCTION public.form_check_settings(p_purpose "FormPurpose", p_starter text, p_subject text, p_review text)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  -- step 4
  IF "form_is_screening_purpose"(p_purpose) THEN
    IF p_starter IS NOT NULL OR p_subject IS NOT NULL OR p_review IS NOT NULL THEN
      RAISE EXCEPTION 'form_bad_settings' USING ERRCODE = 'P0001';
    END IF;
    RETURN;
  END IF;
  IF p_purpose NOT IN ('OUTLET_AUDIT', 'SUPERVISION_CHECK', 'VOUCHER', 'GENERAL')
     OR p_starter IS NULL OR p_starter NOT IN ('HR_ASSIGNS', 'STAFF_STARTS')
     OR p_subject IS NULL OR p_subject NOT IN ('OUTLET', 'EMPLOYEE', 'OUTLET_AND_EMPLOYEE', 'NONE')
     OR p_review IS NULL OR p_review NOT IN ('NONE', 'HR_REVIEW', 'APPROVAL', 'SIGN_OFF')
     OR (p_purpose = 'VOUCHER') <> (p_review IN ('APPROVAL', 'SIGN_OFF'))
     OR (p_purpose = 'VOUCHER' AND p_starter <> 'STAFF_STARTS')
     OR (p_purpose = 'VOUCHER' AND p_subject <> 'OUTLET') THEN
    RAISE EXCEPTION 'form_bad_settings' USING ERRCODE = 'P0001';
  END IF;
END;
$function$
;

-- Copy of 20261203000000_voucher_sign_off; step 4: the candidate-form rules for RECRUITMENT templates.
CREATE OR REPLACE FUNCTION public.form_check_publish(p_t form_templates, p_fields jsonb)
 RETURNS void
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_role TEXT;
  v_types TEXT[];
  v_n INT;
  v_required BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' <> 'SECTION') THEN
    RAISE EXCEPTION 'form_no_fields' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(p_fields) f WHERE f->>'type' IN ('FILE_UPLOAD', 'RESUME_UPLOAD')) > 5 THEN
    RAISE EXCEPTION 'form_too_many_file_fields' USING ERRCODE = 'P0001';
  END IF;
  IF p_t."family" = 'INTERNAL' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' = 'RESUME_UPLOAD') THEN
    RAISE EXCEPTION 'form_field_not_allowed' USING ERRCODE = 'P0001';
  END IF;
  -- step 4: a candidate is never asked for a rating, an amount or a résumé, nor for sensitive data (D6).
  IF p_t."family" = 'RECRUITMENT' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' IN ('RATING', 'RESUME_UPLOAD', 'AMOUNT')) THEN
      RAISE EXCEPTION 'form_field_not_allowed' USING ERRCODE = 'P0001';
    END IF;
    IF "form_has_sensitive_field"(p_fields) THEN
      RAISE EXCEPTION 'form_sensitive_question' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_fields) f
       JOIN "form_template_versions" v ON v."organization_id" = p_t."organization_id" AND v."template_id" = p_t."id"
       CROSS JOIN LATERAL jsonb_array_elements(v."fields") old
       WHERE old->>'key' = f->>'key' AND old->>'type' <> f->>'type') THEN
    RAISE EXCEPTION 'form_key_type_changed' USING ERRCODE = 'P0001';
  END IF;
  IF p_t."purpose" = 'VOUCHER' THEN
    FOREACH v_role IN ARRAY ARRAY['voucher_amount', 'voucher_date', 'voucher_description', 'voucher_category', 'voucher_receipt'] LOOP
      v_types := CASE v_role WHEN 'voucher_amount' THEN ARRAY['AMOUNT'] WHEN 'voucher_date' THEN ARRAY['DATE']
                             WHEN 'voucher_description' THEN ARRAY['SHORT_TEXT', 'LONG_TEXT'] WHEN 'voucher_category' THEN ARRAY['DROPDOWN']
                             ELSE ARRAY['FILE_UPLOAD'] END;
      v_required := p_t."review" IS DISTINCT FROM 'SIGN_OFF' OR v_role = 'voucher_description';
      SELECT count(*) INTO v_n FROM jsonb_array_elements(p_fields) f WHERE f->'config'->>'role' = v_role;
      IF v_n > 1 OR (v_required AND v_n = 0) OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(p_fields) f
           WHERE f->'config'->>'role' = v_role
             AND (NOT (f->>'type' = ANY (v_types)) OR (v_required AND (f->>'required')::boolean IS NOT TRUE))) THEN
        RAISE EXCEPTION 'form_voucher_fields_missing' USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
    IF (SELECT count(*) FROM jsonb_array_elements(p_fields) f WHERE f->>'type' = 'AMOUNT') > 1 THEN
      RAISE EXCEPTION 'form_voucher_fields_missing' USING ERRCODE = 'P0001';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE COALESCE(f->'config'->>'role', '') <> '') THEN
    RAISE EXCEPTION 'form_bad_field' USING ERRCODE = 'P0001';
  END IF;
END;
$function$
;

-- Copy of 20261128000100_form_builder_definitions; step 4: a sensitive question is refused already at save.
CREATE OR REPLACE FUNCTION public.app_form_save_fields(p_template uuid, p_fields jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_archived' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_fields"(p_fields);
  -- step 4
  IF v_t."family" = 'RECRUITMENT' AND "form_has_sensitive_field"(p_fields) THEN
    RAISE EXCEPTION 'form_sensitive_question' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM "form_fields" ff
  WHERE ff."template_id" = v_t."id" AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'key' = ff."key");
  INSERT INTO "form_fields" ("id", "organization_id", "template_id", "key", "label", "description", "type", "required", "options",
                             "config", "position", "updated_at")
  SELECT gen_random_uuid(), v_t."organization_id", v_t."id", f.value->>'key', btrim(f.value->>'label'),
         NULLIF(btrim(f.value->>'description'), ''), (f.value->>'type')::"FieldType",
         COALESCE((f.value->>'required')::boolean, false) AND f.value->>'type' <> 'SECTION',
         CASE WHEN jsonb_typeof(f.value->'options') = 'array' THEN f.value->'options' END,
         COALESCE(NULLIF(f.value->'config', 'null'::jsonb), '{}'::jsonb), (f.ordinality - 1)::int, now()
  FROM jsonb_array_elements(p_fields) WITH ORDINALITY f
  ON CONFLICT ("template_id", "key") DO UPDATE SET
    "label" = EXCLUDED."label", "description" = EXCLUDED."description", "type" = EXCLUDED."type", "required" = EXCLUDED."required",
    "options" = EXCLUDED."options", "config" = EXCLUDED."config", "position" = EXCLUDED."position", "updated_at" = now();
  UPDATE "form_templates" SET "has_unpublished_changes" = ("current_version_id" IS NOT NULL), "updated_at" = now() WHERE "id" = v_t."id";
END;
$function$
;

COMMIT;
