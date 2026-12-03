-- Form Builder, step 2 (CafeOS Milestone 6): reviewing internal forms, cancelling, reassigning work from someone who
-- left, and the daily housekeeping. Same rules as 20261129000300_internal_forms_functions: the caller from the session,
-- permission keys checked in SQL, ids resolved within the caller's organisation (missing and foreign give 'not_found'),
-- rows locked in one order (template FOR SHARE, assignment, submission), history and notifications written here.
-- Decisions bind to a revision (expected_revision); nobody reviews a form they raised or a check about themselves (D9).
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.1, 6.3, 8 and 9;
-- plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 5.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Helpers (internal)
-- ---------------------------------------------------------------------------
-- Trimmed text of 1-1000 characters, else reason_required (or NULL when optional and empty).
CREATE FUNCTION "iform_note"(p_note TEXT, p_required BOOLEAN) RETURNS TEXT AS $$
DECLARE
  v TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  IF v IS NULL AND p_required THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  IF char_length(v) > 1000 THEN
    RAISE EXCEPTION 'text_too_long' USING ERRCODE = 'P0001';
  END IF;
  RETURN v;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- A decision by HR on a submitted form: the form is reviewed by HR, it is still at the revision the screen showed, and
-- the caller neither raised it nor is the subject of it (an unknown caller is refused too).
CREATE FUNCTION "iform_decision"(p_submission UUID, p_expected_revision INTEGER) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_s "internal_form_submissions";
  v_review TEXT;
  v_me UUID := "app_user_id"();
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
  IF v_me IS NULL OR v_s."raised_by_user_id" IS NOT DISTINCT FROM v_me
     OR (v_s."subject_employee_id" IS NOT NULL AND "task_owner_login"(v_s."organization_id", v_s."subject_employee_id") IS NOT DISTINCT FROM v_me)
     OR (v_s."subject_employee_id" IS NOT NULL AND v_s."subject_employee_id" IS NOT DISTINCT FROM "app_my_employee_id"()) THEN
    RAISE EXCEPTION 'own_form' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_s;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "iform_title"(p_s "internal_form_submissions") RETURNS TEXT AS $$
  SELECT COALESCE(p_s."number" || ' ', '') || t."title" FROM "form_templates" t WHERE t."id" = p_s."template_id";
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. Entry points for the app
-- ---------------------------------------------------------------------------
CREATE FUNCTION "app_iform_review"(p_submission UUID, p_expected_revision INTEGER) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'REVIEWED', "reviewed_by_user_id" = "app_user_id"(), "reviewed_at" = clock_timestamp(),
    "updated_at" = clock_timestamp()
  WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'REVIEWED', NULL);
  PERFORM "iform_notify"(v_s."organization_id", v_s."raised_by_user_id", 'IFORM_REVIEWED', v_s."id", 'Reviewed: ' || "iform_title"(v_s),
                         'HR has reviewed your form.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- HR asks for changes, with a note the filler sees on the form (never in the notification).
CREATE FUNCTION "app_iform_request_changes"(p_submission UUID, p_expected_revision INTEGER, p_note TEXT) RETURNS void AS $$
DECLARE
  v_note TEXT := "iform_note"(p_note, true);
  v_s "internal_form_submissions" := "iform_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'CHANGES_REQUESTED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'CHANGES_REQUESTED', v_note);
  PERFORM "iform_notify"(v_s."organization_id", v_s."raised_by_user_id", 'IFORM_CHANGES_REQUESTED', v_s."id",
                         'Changes requested: ' || "iform_title"(v_s), 'Open the form to see what to change.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Cancel: the person who raised it, while it is a draft or has changes requested (reason optional); HR (form:review) at
-- any state that is not final, with a reason. A cancelled form's assignment is cancelled too.
CREATE FUNCTION "app_iform_cancel"(p_submission UUID, p_reason TEXT) RETURNS void AS $$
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

-- The assignment, locked in order (its template FOR SHARE, then the assignment), for HR. Else not_found.
CREATE FUNCTION "iform_lock_assignment"(p_assignment UUID) RETURNS "internal_form_assignments" AS $$
DECLARE
  v_org UUID := "iform_require"('form:review');
  v_template UUID;
  v_a "internal_form_assignments";
BEGIN
  SELECT a."template_id" INTO v_template FROM "internal_form_assignments" a WHERE a."id" = p_assignment AND a."organization_id" = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  PERFORM 1 FROM "form_templates" t WHERE t."id" = v_template FOR SHARE;
  SELECT a.* INTO v_a FROM "internal_form_assignments" a WHERE a."id" = p_assignment FOR UPDATE;
  RETURN v_a;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The live (not cancelled, not submitted) draft of an assignment is cancelled, with the event.
CREATE FUNCTION "iform_cancel_draft_of"(p_a "internal_form_assignments", p_note TEXT) RETURNS void AS $$
DECLARE
  v_sub UUID;
BEGIN
  SELECT s."id" INTO v_sub FROM "internal_form_submissions" s
  WHERE s."assignment_id" = p_a."id" AND s."status" IN ('DRAFT', 'CHANGES_REQUESTED') FOR UPDATE;
  IF FOUND THEN
    UPDATE "internal_form_submissions" SET "status" = 'CANCELLED', "updated_at" = clock_timestamp() WHERE "id" = v_sub;
    PERFORM "iform_event"(p_a."organization_id", v_sub, p_a."id", 'CANCELLED', p_note);
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- HR cancels work that has not been submitted (an open assignment, or one whose filler left), with a reason.
CREATE FUNCTION "app_iform_cancel_assignment"(p_assignment UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_a "internal_form_assignments" := "iform_lock_assignment"(p_assignment);
  v_note TEXT := "iform_note"(p_reason, true);
BEGIN
  IF v_a."status" NOT IN ('OPEN', 'FILLER_UNAVAILABLE') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "iform_cancel_draft_of"(v_a, v_note);
  UPDATE "internal_form_assignments" SET "status" = 'CANCELLED', "closed_at" = clock_timestamp() WHERE "id" = v_a."id";
  PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'CANCELLED', v_note);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- HR gives work whose filler left to someone else (an employee with a linked, active login). The old filler's draft is
-- cancelled; the new filler starts afresh on the same pinned version.
CREATE FUNCTION "app_iform_reassign"(p_assignment UUID, p_filler UUID) RETURNS void AS $$
DECLARE
  v_a "internal_form_assignments" := "iform_lock_assignment"(p_assignment);
  v_login UUID;
  v_title TEXT;
BEGIN
  IF v_a."status" <> 'FILLER_UNAVAILABLE' THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  v_login := "task_owner_with_login"(v_a."organization_id", p_filler);
  PERFORM "iform_cancel_draft_of"(v_a, NULL);
  UPDATE "internal_form_assignments" SET "filler_employee_id" = p_filler, "status" = 'OPEN', "closed_at" = NULL WHERE "id" = v_a."id";
  PERFORM "iform_event"(v_a."organization_id", NULL, v_a."id", 'REASSIGNED', NULL);
  SELECT t."title" INTO v_title FROM "form_templates" t WHERE t."id" = v_a."template_id";
  PERFORM "iform_notify"(v_a."organization_id", v_login, 'IFORM_ASSIGNED', NULL, 'New form to fill in: ' || v_title,
                         'About ' || v_a."subject_label" || COALESCE('. Due ' || to_char(v_a."due_on", 'DD Mon YYYY'), '') || '.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 3. Daily housekeeping (the scheduled job's own account only)
-- ---------------------------------------------------------------------------
-- 1. Open work whose filler left (no longer an active employee with a linked, active login) needs a new person.
-- 2. Files nobody refers to (not in a submitted revision, and not in a live draft) are deleted after 24 hours. Returns
--    their storage keys, so the job can delete the stored files.
CREATE FUNCTION "app_iform_housekeeping"() RETURNS TABLE ("storage_key" TEXT) AS $$
DECLARE
  r RECORD;
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'maintenance' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR r IN SELECT a."id", a."organization_id" FROM "internal_form_assignments" a
           WHERE a."status" = 'OPEN'
             AND (NOT EXISTS (SELECT 1 FROM "employees" e WHERE e."id" = a."filler_employee_id" AND e."status" = 'ACTIVE')
                  OR "task_owner_login"(a."organization_id", a."filler_employee_id") IS NULL)
           FOR UPDATE OF a LOOP
    UPDATE "internal_form_assignments" SET "status" = 'FILLER_UNAVAILABLE' WHERE "id" = r."id";
    INSERT INTO "internal_form_events" ("organization_id", "assignment_id", "kind") VALUES (r."organization_id", r."id", 'FILLER_UNAVAILABLE');
  END LOOP;
  RETURN QUERY
  DELETE FROM "internal_form_files" ff
  WHERE ff."first_revision" IS NULL AND ff."created_at" < clock_timestamp() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM "internal_form_submissions" s
                    WHERE s."id" = ff."submission_id" AND s."status" IN ('DRAFT', 'CHANGES_REQUESTED')
                      AND EXISTS (SELECT 1 FROM jsonb_each(s."draft_answers") a
                                  WHERE a.key = ff."field_key" AND jsonb_typeof(a.value) = 'array' AND a.value ? ff."id"::text))
  RETURNING ff."storage_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 4. Rights
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION "iform_note"(TEXT, BOOLEAN), "iform_decision"(UUID, INTEGER), "iform_title"("internal_form_submissions"),
  "iform_lock_assignment"(UUID), "iform_cancel_draft_of"("internal_form_assignments", TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_iform_review"(UUID, INTEGER), "app_iform_request_changes"(UUID, INTEGER, TEXT), "app_iform_cancel"(UUID, TEXT),
  "app_iform_cancel_assignment"(UUID, TEXT), "app_iform_reassign"(UUID, UUID), "app_iform_housekeeping"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_iform_review"(UUID, INTEGER), "app_iform_request_changes"(UUID, INTEGER, TEXT), "app_iform_cancel"(UUID, TEXT),
  "app_iform_cancel_assignment"(UUID, TEXT), "app_iform_reassign"(UUID, UUID) TO hr_runtime;
GRANT EXECUTE ON FUNCTION "app_iform_housekeeping"() TO hr_maintenance;

COMMIT;
