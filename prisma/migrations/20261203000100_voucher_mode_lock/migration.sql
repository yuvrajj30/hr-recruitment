-- Form Builder step 3b, final-review fix: once a voucher form is published, whether it needs payment (review APPROVAL)
-- or is sign-off only (review SIGN_OFF) can no longer change. Before, a published sign-off form with only a description
-- could be switched to "needs payment" while nobody had started one yet (form_review_locked only looks for existing
-- work); every voucher started afterwards then needed an amount and a date its published version does not have, and
-- could never be sent. HR makes a new form instead. Everything else app_form_update_template does is unchanged.
-- Spec: docs/superpowers/specs/2026-12-02-voucher-sign-off-design.md; plan: docs/superpowers/plans/2026-12-03-voucher-sign-off.md.
BEGIN;

-- 20261129000600_internal_forms_review_fixes, plus the voucher mode lock (voucher_mode_locked).
CREATE OR REPLACE FUNCTION "app_form_update_template"(p_template UUID, p_title TEXT, p_description TEXT, p_starter TEXT, p_subject TEXT,
                                                      p_review TEXT) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_archived' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_title"(p_title, p_description);
  PERFORM "form_check_settings"(v_t."purpose", p_starter, p_subject, p_review);
  IF v_t."purpose" = 'VOUCHER' AND p_review IS DISTINCT FROM v_t."review" AND v_t."current_version_id" IS NOT NULL THEN
    RAISE EXCEPTION 'voucher_mode_locked' USING ERRCODE = 'P0001';
  END IF;
  IF p_review IS DISTINCT FROM v_t."review"
     AND (EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."template_id" = v_t."id")
          OR EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."template_id" = v_t."id")) THEN
    RAISE EXCEPTION 'form_review_locked' USING ERRCODE = 'P0001';
  END IF;
  UPDATE "form_templates" SET "title" = btrim(p_title), "description" = NULLIF(btrim(p_description), ''), "starter" = p_starter,
    "subject" = p_subject, "review" = p_review, "updated_at" = now()
  WHERE "id" = v_t."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
