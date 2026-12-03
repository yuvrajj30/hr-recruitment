-- Form Builder, step 1 (CafeOS Milestone 6), review fix: the app_form_* functions change INTERNAL templates only.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md section 7 ("every function refuses a template of the
-- wrong family"). Before this, only app_form_create_template refused the RECRUITMENT family; save, publish, archive,
-- restore, delete and update would act on any template of the caller's organisation through form_lock. Recruitment
-- templates get their own functions in the candidate-form step.
-- form_lock keeps its signature, owner and rights (CREATE OR REPLACE); it is still not callable by the app account.
BEGIN;

CREATE OR REPLACE FUNCTION "form_lock"(p_template UUID) RETURNS "form_templates" AS $$
DECLARE
  v_org UUID := "form_require"('form:manage');
  v_t "form_templates";
BEGIN
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = p_template AND t."organization_id" = v_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_t."family" <> 'INTERNAL' THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "form_lock"(UUID) FROM PUBLIC;

COMMIT;
