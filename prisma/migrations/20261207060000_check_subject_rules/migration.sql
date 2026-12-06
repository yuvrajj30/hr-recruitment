-- Milestone 7, WP1 findings F2 and F5 (docs/handover/2026-12-07-release-readiness.md). Owner decisions, 7 Dec 2026.
--
-- F2. A person who reviews forms could read a check about themselves: the reviewers' read policy looked only at the
--     permission. They were already kept from acting on it (iform_refuse_own) and from its notices. The policy now
--     leaves out an assignment or submission whose subject employee is the reader. Vouchers are not checks (their
--     "subject" is the person asking for the money) and stay as they are. Whoever fills a form in still reads it
--     through the own_rows policy. Revisions, files and events follow their submission or assignment, as before.
--     The other half of F2 is decided the other way: reviewers and approvers keep reading drafts that are not yet
--     submitted (so HR can help, and can take over when a filler leaves); no change for that.
-- F5. A supervision check could be given to, reassigned to, or started by the employee it is about. All three now
--     refuse it (form_filler_is_subject). Other forms about an employee, such as a declaration about oneself, are
--     not checks and are not affected. Checks assigned earlier are not touched.
--
-- The three functions are verbatim copies of their latest definitions (20261129000300_internal_forms_functions,
-- 20261129000600_internal_forms_review_fixes, 20261130000300_vouchers_functions) with one marked line added each;
-- a test in tests/db/internal-forms.test.ts checks that nothing else changed.
BEGIN;

ALTER POLICY "hr_reads" ON "internal_form_assignments"
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:review'))
         AND NOT COALESCE("subject_employee_id" = (SELECT "app_my_employee_id"()), false));
ALTER POLICY "hr_reads" ON "internal_form_submissions"
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:review'))
         AND NOT ("purpose" <> 'VOUCHER' AND COALESCE("subject_employee_id" = (SELECT "app_my_employee_id"()), false)));

CREATE FUNCTION "iform_refuse_filler_is_subject"(p_purpose "FormPurpose", p_filler UUID, p_subject UUID) RETURNS void AS $$
BEGIN
  IF p_purpose = 'SUPERVISION_CHECK' AND p_subject IS NOT NULL AND p_filler IS NOT DISTINCT FROM p_subject THEN
    RAISE EXCEPTION 'form_filler_is_subject' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "iform_refuse_filler_is_subject"("FormPurpose", UUID, UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION "app_iform_assign"(p_template UUID, p_filler UUID, p_subject_outlet UUID, p_subject_employee UUID, p_due_on DATE)
RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('form:review');
  v_t "form_templates" := "iform_template"(v_org, p_template);
  v_label TEXT;
  v_login UUID;
  v_id UUID;
BEGIN
  PERFORM "iform_require_published"(v_t);
  IF v_t."starter" IS DISTINCT FROM 'HR_ASSIGNS' THEN
    RAISE EXCEPTION 'form_not_assignable' USING ERRCODE = 'P0001';
  END IF;
  v_login := "task_owner_with_login"(v_org, p_filler);
  v_label := "iform_subject_label"(v_t, p_subject_outlet, p_subject_employee);
  -- BEGIN check-subject change (20261207060000_check_subject_rules)
  PERFORM "iform_refuse_filler_is_subject"(v_t."purpose", p_filler, p_subject_employee);
  -- END check-subject change
  INSERT INTO "internal_form_assignments" ("organization_id", "template_id", "version_id", "filler_employee_id", "subject_outlet_id",
                                           "subject_employee_id", "subject_label", "due_on", "assigned_by_user_id")
  VALUES (v_org, v_t."id", v_t."current_version_id", p_filler, p_subject_outlet, p_subject_employee, v_label, p_due_on, "app_user_id"())
  RETURNING "id" INTO v_id;
  PERFORM "iform_event"(v_org, NULL, v_id, 'ASSIGNED', NULL);
  PERFORM "iform_notify"(v_org, v_login, 'IFORM_ASSIGNED', NULL, 'New form to fill in: ' || v_t."title",
                         'About ' || v_label || COALESCE('. Due ' || to_char(p_due_on, 'DD Mon YYYY'), '') || '.');
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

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
  -- BEGIN check-subject change (20261207060000_check_subject_rules)
  PERFORM "iform_refuse_filler_is_subject"((SELECT t."purpose" FROM "form_templates" t WHERE t."id" = v_a."template_id"), p_filler, v_a."subject_employee_id");
  -- END check-subject change
  v_login := "task_owner_with_login"(v_a."organization_id", p_filler);
  PERFORM "iform_cancel_draft_of"(v_a, NULL);
  UPDATE "internal_form_assignments" SET "filler_employee_id" = p_filler, "status" = 'OPEN', "closed_at" = NULL WHERE "id" = v_a."id";
  PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'REASSIGNED', NULL);
  SELECT t."title" INTO v_title FROM "form_templates" t WHERE t."id" = v_a."template_id";
  PERFORM "iform_notify"(v_a."organization_id", v_login, 'IFORM_ASSIGNED', NULL, 'New form to fill in: ' || v_title,
                         'About ' || v_a."subject_label" || COALESCE('. Due ' || to_char(v_a."due_on", 'DD Mon YYYY'), '') || '.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_iform_start_own"(p_template UUID, p_subject_outlet UUID, p_subject_employee UUID) RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('self:form');
  v_t "form_templates" := "iform_template"(v_org, p_template);
  v_me UUID := "app_my_employee_id"();
  v_label TEXT;
  v_subject_employee UUID := p_subject_employee;
  v_id UUID;
BEGIN
  PERFORM "iform_require_published"(v_t);
  IF v_t."starter" IS DISTINCT FROM 'STAFF_STARTS' THEN
    RAISE EXCEPTION 'form_not_assignable' USING ERRCODE = 'P0001';
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'employee_no_login' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "task_active_employee"(v_org, v_me);
  IF v_t."purpose" = 'VOUCHER' THEN
    IF p_subject_employee IS NOT NULL THEN
      RAISE EXCEPTION 'form_bad_subject' USING ERRCODE = 'P0001';
    END IF;
    v_subject_employee := v_me;
    v_label := "voucher_label"(v_org, p_subject_outlet, v_me);
  ELSE
    v_label := "iform_subject_label"(v_t, p_subject_outlet, p_subject_employee);
    -- BEGIN check-subject change (20261207060000_check_subject_rules)
    PERFORM "iform_refuse_filler_is_subject"(v_t."purpose", v_me, p_subject_employee);
    -- END check-subject change
  END IF;
  INSERT INTO "internal_form_submissions" ("organization_id", "template_id", "version_id", "purpose", "raised_by_user_id",
                                           "requester_employee_id", "requester_user_id", "subject_outlet_id", "subject_employee_id", "subject_label")
  VALUES (v_org, v_t."id", v_t."current_version_id", v_t."purpose", "app_user_id"(), v_me, "app_user_id"(), p_subject_outlet,
          v_subject_employee, v_label)
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
