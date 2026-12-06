-- Form Builder, step 5: interview evaluation templates in the builder (plan docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md,
-- Task 2, Ruling R2).
--   0. Fix to 20261205010000 (that migration stays as applied): its CHECK interviews_evaluation_together let a template
--      through without a notice version, because char_length(NULL) BETWEEN 1 AND 40 is NULL, not false. The notice
--      version is now required explicitly.
--   1. form_is_built_recruitment_purpose: the recruitment purposes the builder makes (screening, and now evaluation).
--      form_is_screening_purpose is unchanged: app_rform_send still sends screening templates only, so an evaluation
--      template can never become a candidate link.
--   2. Verbatim copies of the live definitions (pg_get_functiondef on the test DB, as left by 20261204000100 and
--      20261203000000) with one change each:
--        form_lock, app_form_create_template, form_check_settings: the new helper in place of form_is_screening_purpose;
--        form_check_publish: an INTERVIEW_EVALUATION form may hold RATING, and refuses FILE_UPLOAD, RESUME_UPLOAD and
--        AMOUNT. The sensitive-question check and the voucher-role check already cover every recruitment form.
--   app_form_save_fields is unchanged: it already refuses sensitive questions on every recruitment template.

BEGIN;

-- 0. The notice version is required with an evaluation form.
ALTER TABLE "interviews" DROP CONSTRAINT "interviews_evaluation_together";
ALTER TABLE "interviews"
  ADD CONSTRAINT "interviews_evaluation_together" CHECK (
    ("evaluation_template_id" IS NULL AND "evaluation_version_id" IS NULL AND "evaluation_notice_version" IS NULL)
    OR ("evaluation_template_id" IS NOT NULL AND "evaluation_version_id" IS NOT NULL AND "evaluation_notice_version" IS NOT NULL
        AND char_length("evaluation_notice_version") BETWEEN 1 AND 40));

-- 1.
CREATE FUNCTION "form_is_built_recruitment_purpose"(p "FormPurpose") RETURNS BOOLEAN AS $$
  SELECT "form_is_screening_purpose"(p) OR p = 'INTERVIEW_EVALUATION';
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "form_is_built_recruitment_purpose"("FormPurpose") FROM PUBLIC;

-- 2.
-- Copy of the live form_lock.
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
  -- step 4: candidate screening templates are built here too. Step 5: and interview evaluation templates.
  IF v_t."family" <> 'INTERNAL' AND NOT (v_t."family" = 'RECRUITMENT' AND "form_is_built_recruitment_purpose"(v_t."purpose")) THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$function$;

-- Copy of the live app_form_create_template.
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
  -- step 5: or an interview evaluation template.
  IF p_family IS DISTINCT FROM 'INTERNAL' AND NOT (p_family = 'RECRUITMENT' AND "form_is_built_recruitment_purpose"(p_purpose)) THEN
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
$function$;

-- Copy of the live form_check_settings.
CREATE OR REPLACE FUNCTION public.form_check_settings(p_purpose "FormPurpose", p_starter text, p_subject text, p_review text)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  -- step 4; step 5: an evaluation template has no settings either.
  IF "form_is_built_recruitment_purpose"(p_purpose) THEN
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
$function$;

-- Copy of the live form_check_publish.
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
    -- step 5: an interview evaluation may hold ratings, but no file, résumé or amount field (Ruling R2).
    IF p_t."purpose" = 'INTERVIEW_EVALUATION' THEN
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' IN ('FILE_UPLOAD', 'RESUME_UPLOAD', 'AMOUNT')) THEN
        RAISE EXCEPTION 'form_field_not_allowed' USING ERRCODE = 'P0001';
      END IF;
    ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' IN ('RATING', 'RESUME_UPLOAD', 'AMOUNT')) THEN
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
$function$;

COMMIT;
