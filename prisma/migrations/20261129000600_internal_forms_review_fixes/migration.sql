-- Form Builder, step 2 (CafeOS Milestone 6): fixes from the final review of the internal forms. Each function keeps its
-- signature, owner and rights (CREATE OR REPLACE); applied migrations are not edited.
--   1. Whether a form is reviewed (form_templates.review) can no longer change once work exists on the form: the internal
--      functions read it live, so a change would strand records that wait for a review (HR_REVIEW -> NONE) or reopen
--      records that were final (NONE -> HR_REVIEW). app_form_update_template (20261128000100_form_builder_definitions) now
--      refuses that change with form_review_locked; HR makes a new form instead. Everything else it does is unchanged.
--   2. The self-review rule (design D9) also covers cancelling: the person who raised a form and the employee a check is
--      about cannot cancel it as HR, nor cancel or reassign the assignment about them (before, only review and request
--      changes refused them). The rule lives in one helper, iform_refuse_own.
--   3. HR can reassign work as soon as its filler has left, without waiting for the daily job: app_iform_reassign also
--      accepts an OPEN assignment whose filler fails the same check the housekeeping uses (marking it FILLER_UNAVAILABLE in
--      the same transaction, with the event).
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.3 and D9;
-- plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md (final review).
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The review setting is fixed once work exists
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 2. Nobody acts as HR on a form they raised or a check about themselves
-- ---------------------------------------------------------------------------
-- own_form when the caller raised the submission (p_raised_by) or is the employee it is about (by their linked login or
-- their own employee record). An unknown caller is refused too.
CREATE FUNCTION "iform_refuse_own"(p_org UUID, p_raised_by UUID, p_subject_employee UUID) RETURNS void AS $$
DECLARE
  v_me UUID := "app_user_id"();
BEGIN
  IF v_me IS NULL OR p_raised_by IS NOT DISTINCT FROM v_me
     OR (p_subject_employee IS NOT NULL
         AND ("task_owner_login"(p_org, p_subject_employee) IS NOT DISTINCT FROM v_me OR p_subject_employee IS NOT DISTINCT FROM "app_my_employee_id"())) THEN
    RAISE EXCEPTION 'own_form' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- Same checks as before (20261129000400), with the own-form rule taken from the shared helper.
CREATE OR REPLACE FUNCTION "iform_decision"(p_submission UUID, p_expected_revision INTEGER) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_s "internal_form_submissions";
  v_review TEXT;
BEGIN
  PERFORM "iform_require"('form:review');
  v_s := "iform_lock_in_order"(p_submission);
  SELECT t."review" INTO v_review FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF v_s."status" <> 'SUBMITTED' OR v_review IS DISTINCT FROM 'HR_REVIEW' THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "iform_refuse_own"(v_s."organization_id", v_s."raised_by_user_id", v_s."subject_employee_id");
  RETURN v_s;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- As before, plus: HR's cancel (the second branch) refuses a form the caller raised or a check about themselves.
CREATE OR REPLACE FUNCTION "app_iform_cancel"(p_submission UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_in_order"(p_submission);
  v_review TEXT;
  v_note TEXT;
BEGIN
  SELECT t."review" INTO v_review FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF "app_has_permission"('self:form') AND v_s."raised_by_user_id" = "app_user_id"() AND v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') THEN
    v_note := "iform_note"(p_reason, false);
  ELSIF "app_has_permission"('form:review')
        AND (v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'SUBMITTED' AND v_review = 'HR_REVIEW')) THEN
    PERFORM "iform_refuse_own"(v_s."organization_id", v_s."raised_by_user_id", v_s."subject_employee_id");
    v_note := "iform_note"(p_reason, true);
  ELSE
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  UPDATE "internal_form_submissions" SET "status" = 'CANCELLED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  IF v_s."assignment_id" IS NOT NULL THEN
    UPDATE "internal_form_assignments" SET "status" = 'CANCELLED', "closed_at" = COALESCE("closed_at", clock_timestamp())
    WHERE "id" = v_s."assignment_id";
  END IF;
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'CANCELLED', v_note);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- As before, plus: not by the employee the work is about.
CREATE OR REPLACE FUNCTION "app_iform_cancel_assignment"(p_assignment UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_a "internal_form_assignments" := "iform_lock_assignment"(p_assignment);
  v_note TEXT := "iform_note"(p_reason, true);
BEGIN
  IF v_a."status" NOT IN ('OPEN', 'FILLER_UNAVAILABLE') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "iform_refuse_own"(v_a."organization_id", NULL, v_a."subject_employee_id");
  PERFORM "iform_cancel_draft_of"(v_a, v_note);
  UPDATE "internal_form_assignments" SET "status" = 'CANCELLED', "closed_at" = clock_timestamp() WHERE "id" = v_a."id";
  PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'CANCELLED', v_note);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 3. Reassign as soon as the filler has left
-- ---------------------------------------------------------------------------
-- As before, plus: an OPEN assignment whose filler is no longer an active employee with a linked, active login (the
-- housekeeping's check) is marked FILLER_UNAVAILABLE here first; and not by the employee the work is about.
CREATE OR REPLACE FUNCTION "app_iform_reassign"(p_assignment UUID, p_filler UUID) RETURNS void AS $$
DECLARE
  v_a "internal_form_assignments" := "iform_lock_assignment"(p_assignment);
  v_login UUID;
  v_title TEXT;
BEGIN
  IF v_a."status" = 'OPEN'
     AND (NOT EXISTS (SELECT 1 FROM "employees" e WHERE e."id" = v_a."filler_employee_id" AND e."status" = 'ACTIVE')
          OR "task_owner_login"(v_a."organization_id", v_a."filler_employee_id") IS NULL) THEN
    UPDATE "internal_form_assignments" SET "status" = 'FILLER_UNAVAILABLE' WHERE "id" = v_a."id";
    PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'FILLER_UNAVAILABLE', NULL);
    v_a."status" := 'FILLER_UNAVAILABLE';
  END IF;
  IF v_a."status" <> 'FILLER_UNAVAILABLE' THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "iform_refuse_own"(v_a."organization_id", NULL, v_a."subject_employee_id");
  v_login := "task_owner_with_login"(v_a."organization_id", p_filler);
  PERFORM "iform_cancel_draft_of"(v_a, NULL);
  UPDATE "internal_form_assignments" SET "filler_employee_id" = p_filler, "status" = 'OPEN', "closed_at" = NULL WHERE "id" = v_a."id";
  PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'REASSIGNED', NULL);
  SELECT t."title" INTO v_title FROM "form_templates" t WHERE t."id" = v_a."template_id";
  PERFORM "iform_notify"(v_a."organization_id", v_login, 'IFORM_ASSIGNED', NULL, 'New form to fill in: ' || v_title,
                         'About ' || v_a."subject_label" || COALESCE('. Due ' || to_char(v_a."due_on", 'DD Mon YYYY'), '') || '.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "iform_refuse_own"(UUID, UUID, UUID) FROM PUBLIC;

COMMIT;
