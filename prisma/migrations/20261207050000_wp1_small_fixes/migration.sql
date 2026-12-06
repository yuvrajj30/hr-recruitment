-- Milestone 7, WP1 minor findings A4, F1, F3 and F7 (docs/handover/2026-12-07-release-readiness.md).
--
-- A4. Correcting an open attendance record to closed left a break that was still running without an end.
--     att_apply_correction now ends it with the record.
-- F1. An optional voucher date holding only spaces made submitting a sign-off voucher fail with a raw database
--     error. app_iform_submit and check_voucher_revision now trim it first, as they do for the amount.
-- F3. app_iform_remove_file looked the file up before checking who was calling. It now checks first.
-- F7. form_check_settings accepted an outlet audit or supervision check with a subject it can never be started
--     with. It now applies the pairing rule of iform_subject_label. Forms saved earlier are not touched.
--
-- Each function is a verbatim copy of its latest definition (20261122000300_attendance_fixes,
-- 20261203000000_voucher_sign_off, 20261129000300_internal_forms_functions, 20261205010100_evaluation_builder) with
-- only the marked blocks changed; tests/db/wp1-small-fixes.test.ts checks that nothing else changed.
BEGIN;

CREATE OR REPLACE FUNCTION "att_apply_correction"(p_rec "attendance_records", p_emp "employees", p_tz TEXT, p_in TIMESTAMPTZ, p_out TIMESTAMPTZ,
                                                  p_outlet UUID, p_set_break BOOLEAN, p_break INTEGER, p_reason TEXT, p_request UUID, p_self BOOLEAN)
RETURNS void AS $$
DECLARE
  v_shift "shifts";
  v_set BOOLEAN := p_set_break;
  v_break INTEGER := CASE WHEN p_set_break THEN p_break ELSE p_rec."break_minutes" END;
BEGIN
  IF p_rec."status" = 'VOID' THEN
    RAISE EXCEPTION 'attendance_void' USING ERRCODE = 'P0001';
  END IF;
  IF p_out IS NULL AND p_rec."status" <> 'OPEN' THEN
    RAISE EXCEPTION 'attendance_bad_period' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "att_check_period"(p_emp, p_tz, p_in, p_out, CASE WHEN p_set_break THEN p_break END);
  IF p_outlet IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "outlets" o WHERE o."id" = p_outlet AND o."organization_id" = p_rec."organization_id") THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  -- Recorded breaks partly outside the new period: count only the part inside it (as break minutes), unless the
  -- break minutes are given. An open record (no end yet) cannot be clipped: then the minutes must be given.
  IF NOT p_set_break AND p_rec."break_minutes" IS NULL AND EXISTS (SELECT 1 FROM "attendance_breaks" b WHERE b."record_id" = p_rec."id"
       AND (b."starts_at" < p_in OR (p_out IS NOT NULL AND COALESCE(b."ends_at", 'infinity') > p_out))) THEN
    IF p_out IS NULL THEN
      RAISE EXCEPTION 'attendance_breaks_outside' USING ERRCODE = 'P0001';
    END IF;
    SELECT COALESCE(floor(sum(extract(epoch FROM GREATEST(INTERVAL '0', LEAST(COALESCE(b."ends_at", p_out), p_out) - GREATEST(b."starts_at", p_in)))) / 60), 0)::INTEGER
      INTO v_break FROM "attendance_breaks" b WHERE b."record_id" = p_rec."id";
    v_set := true;
  END IF;
  -- Whatever break minutes the record ends up with must fit the new period.
  IF v_break IS NOT NULL AND p_out IS NOT NULL AND v_break * INTERVAL '1 minute' >= p_out - p_in THEN
    RAISE EXCEPTION 'attendance_bad_break' USING ERRCODE = 'P0001';
  END IF;
  v_shift := "att_match_shift"(p_rec."organization_id", p_rec."employee_id", p_in);
  PERFORM "att_say"('CORRECTED', p_reason, p_request, p_self);
  BEGIN
    UPDATE "attendance_records" SET
      "clock_in_at" = p_in, "clock_out_at" = p_out,
      "status" = CASE WHEN p_out IS NULL THEN 'OPEN' ELSE 'CLOSED' END::"AttendanceStatus",
      "outlet_id" = COALESCE(p_outlet, "outlet_id"),
      "shift_id" = v_shift."id",
      "break_minutes" = CASE WHEN v_set THEN v_break ELSE "break_minutes" END,
      "in_source" = CASE WHEN p_in IS DISTINCT FROM p_rec."clock_in_at" THEN 'CORRECTION' ELSE "in_source" END::"AttendanceSource",
      "out_source" = CASE WHEN p_out IS NULL THEN NULL WHEN p_out IS DISTINCT FROM p_rec."clock_out_at" THEN 'CORRECTION' ELSE "out_source" END::"AttendanceSource"
    WHERE "id" = p_rec."id";
  EXCEPTION WHEN exclusion_violation THEN
    RAISE EXCEPTION 'attendance_overlap' USING ERRCODE = 'P0001';
  END;
  -- BEGIN small-fixes change (20261207050000_wp1_small_fixes)
  -- A record that now has its clock-out has no break still running: it ends with the record (or, for a break that
  -- began after the new clock-out, the moment it began, as when a record is voided).
  IF p_out IS NOT NULL THEN
    UPDATE "attendance_breaks" SET "ends_at" = GREATEST(p_out, "starts_at" + INTERVAL '1 microsecond')
    WHERE "record_id" = p_rec."id" AND "ends_at" IS NULL;
  END IF;
  -- END small-fixes change
  PERFORM "att_supersede_requests"(p_rec."organization_id", p_rec."id", p_request);
  PERFORM "att_say"(NULL);
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_iform_submit"(p_submission UUID, p_expected_revision INTEGER) RETURNS TEXT AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_in_order"(p_submission);
  v_t "form_templates";
  v_rev INTEGER;
  v_number TEXT;
  v_subject_user UUID;
  v_fields JSONB;
  v_amount NUMERIC;
  v_day DATE;
  v_voucher BOOLEAN := v_s."purpose" = 'VOUCHER';
  u UUID;
BEGIN
  PERFORM "iform_require_raiser"(v_s);
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF v_s."status" NOT IN ('DRAFT', 'CHANGES_REQUESTED')
     OR (v_s."status" = 'CHANGES_REQUESTED' AND NOT v_voucher AND v_t."review" <> 'HR_REVIEW') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  -- The filler is still here: an active employee whose linked login is the caller (design 6.3); for a voucher raised on
  -- behalf of someone without a login, the caller is the HR person who raised it and still holds form:review.
  IF v_s."requester_employee_id" IS NULL
     OR NOT EXISTS (SELECT 1 FROM "employees" e WHERE e."id" = v_s."requester_employee_id" AND e."status" = 'ACTIVE')
     OR (v_s."requester_user_id" IS NOT NULL AND "task_owner_login"(v_s."organization_id", v_s."requester_employee_id") IS DISTINCT FROM "app_user_id"())
     OR (v_s."requester_user_id" IS NULL AND NOT "app_has_permission"('form:review')) THEN
    RAISE EXCEPTION 'filler_unavailable' USING ERRCODE = 'P0001';
  END IF;
  v_fields := "iform_version_fields"(v_s);
  PERFORM "iform_check_answers"(v_fields, v_s."draft_answers", v_s."id");
  IF v_voucher THEN
    SELECT NULLIF(btrim(v_s."draft_answers" ->> (f->>'key')), '')::numeric INTO v_amount FROM jsonb_array_elements(v_fields) f
    WHERE f #>> '{config,role}' = 'voucher_amount' AND f->>'type' = 'AMOUNT' LIMIT 1;
    -- BEGIN small-fixes change (20261207050000_wp1_small_fixes)
    -- Spaces only is no answer, as for the amount above (it was cast to a date as it stood, and failed).
    SELECT NULLIF(btrim(v_s."draft_answers" ->> (f->>'key')), '')::date INTO v_day FROM jsonb_array_elements(v_fields) f
    WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
    -- END small-fixes change
    IF v_s."needs_payment" AND (v_amount IS NULL OR v_day IS NULL) THEN
      RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  v_rev := v_s."current_revision" + 1;
  v_number := COALESCE(v_s."number", "iform_next_number"(v_s."organization_id", v_s."purpose"));
  INSERT INTO "internal_form_revisions" ("organization_id", "submission_id", "revision", "answers", "submitted_by_user_id", "amount", "spent_on")
  VALUES (v_s."organization_id", v_s."id", v_rev, v_s."draft_answers", "app_user_id"(), v_amount, v_day);
  UPDATE "internal_form_files" ff SET "first_revision" = v_rev
  WHERE ff."submission_id" = v_s."id" AND ff."first_revision" IS NULL
    AND EXISTS (SELECT 1 FROM jsonb_each(v_s."draft_answers") a
                WHERE jsonb_typeof(a.value) = 'array' AND a.value ? ff."id"::text AND a.key = ff."field_key");
  UPDATE "internal_form_submissions"
  SET "status" = CASE WHEN v_voucher THEN 'PENDING_APPROVAL' ELSE 'SUBMITTED' END::"InternalSubmissionStatus",
      "current_revision" = v_rev, "number" = v_number, "updated_at" = clock_timestamp()
  WHERE "id" = v_s."id";
  IF v_s."assignment_id" IS NOT NULL THEN
    UPDATE "internal_form_assignments" SET "status" = 'SUBMITTED', "closed_at" = COALESCE("closed_at", clock_timestamp())
    WHERE "id" = v_s."assignment_id" AND "status" IN ('OPEN', 'FILLER_UNAVAILABLE');
  END IF;
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'SUBMITTED', NULL);
  IF v_voucher THEN
    FOR u IN SELECT * FROM "voucher_approvers"(v_s) LOOP
      PERFORM "iform_notify"(v_s."organization_id", u, 'VOUCHER_SUBMITTED', v_s."id",
                             'Voucher ' || v_number || CASE WHEN v_s."needs_payment" THEN ' waiting for approval' ELSE ' waiting for sign-off' END,
                             COALESCE('Amount ₹' || v_amount::numeric(10, 2)::text, 'No amount')
                               || CASE WHEN v_rev > 1 THEN ', revision ' || v_rev ELSE '' END || '.');
    END LOOP;
    RETURN v_number;
  END IF;
  IF v_s."subject_employee_id" IS NOT NULL THEN
    v_subject_user := "task_owner_login"(v_s."organization_id", v_s."subject_employee_id");
  END IF;
  FOR u IN SELECT * FROM "iform_reviewers"(v_s."organization_id", ARRAY["app_user_id"(), v_subject_user]) LOOP
    PERFORM "iform_notify"(v_s."organization_id", u, 'IFORM_SUBMITTED', v_s."id",
                           v_number || ' submitted: ' || v_t."title", CASE WHEN v_rev > 1 THEN 'Revision ' || v_rev || '.' ELSE 'New submission.' END);
  END LOOP;
  RETURN v_number;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "check_voucher_revision"() RETURNS trigger AS $$
DECLARE
  v_purpose TEXT;
  v_needs_payment BOOLEAN;
  v_fields JSONB;
  v_amount TEXT;
  v_day TEXT;
BEGIN
  SELECT s."purpose"::text, s."needs_payment", v."fields" INTO v_purpose, v_needs_payment, v_fields
  FROM "internal_form_submissions" s JOIN "form_template_versions" v ON v."id" = s."version_id"
  WHERE s."id" = NEW."submission_id";
  IF v_purpose IS DISTINCT FROM 'VOUCHER' THEN
    IF NEW."amount" IS NOT NULL OR NEW."spent_on" IS NOT NULL THEN
      RAISE EXCEPTION 'voucher_amount_mismatch' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT NULLIF(btrim(NEW."answers" ->> (f->>'key')), '') INTO v_amount FROM jsonb_array_elements(v_fields) f
  WHERE f #>> '{config,role}' = 'voucher_amount' AND f->>'type' = 'AMOUNT' LIMIT 1;
  -- BEGIN small-fixes change (20261207050000_wp1_small_fixes)
  SELECT NULLIF(btrim(NEW."answers" ->> (f->>'key')), '') INTO v_day FROM jsonb_array_elements(v_fields) f
  WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
  -- END small-fixes change
  IF v_needs_payment IS NOT FALSE AND (NEW."amount" IS NULL OR NEW."spent_on" IS NULL OR v_amount IS NULL OR v_day IS NULL) THEN
    RAISE EXCEPTION 'voucher_amount_mismatch' USING ERRCODE = 'P0001';
  END IF;
  IF (v_amount IS NULL) <> (NEW."amount" IS NULL) OR (v_day IS NULL) <> (NEW."spent_on" IS NULL)
     OR (v_amount IS NOT NULL AND (v_amount !~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$' OR v_amount::numeric <> NEW."amount"))
     OR (v_day IS NOT NULL AND (NOT "form_is_day"(v_day) OR v_day::date <> NEW."spent_on")) THEN
    RAISE EXCEPTION 'voucher_amount_mismatch' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_iform_remove_file"(p_file UUID) RETURNS TEXT AS $$
DECLARE
  v_sub UUID;
  v_s "internal_form_submissions";
  v_f "internal_form_files";
BEGIN
  -- BEGIN small-fixes change (20261207050000_wp1_small_fixes)
  -- Who is calling comes first, as in iform_lock_submission: without a staff session nothing is looked up.
  IF "app_org_id"() IS NULL OR "app_staff_role"() IS NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- END small-fixes change
  SELECT ff."submission_id" INTO v_sub FROM "internal_form_files" ff WHERE ff."id" = p_file AND ff."organization_id" = "app_org_id"();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_s := "iform_lock_submission"(v_sub);
  PERFORM "iform_require_raiser"(v_s);
  PERFORM "iform_require_editable"(v_s);
  SELECT ff.* INTO v_f FROM "internal_form_files" ff WHERE ff."id" = p_file;
  IF v_f."first_revision" IS NOT NULL OR v_f."uploaded_by_user_id" IS DISTINCT FROM "app_user_id"() THEN
    RAISE EXCEPTION 'form_not_editable' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM "internal_form_files" WHERE "id" = v_f."id";
  IF jsonb_typeof(v_s."draft_answers" -> v_f."field_key") = 'array' THEN
    UPDATE "internal_form_submissions"
    SET "draft_answers" = jsonb_set("draft_answers", ARRAY[v_f."field_key"],
                                    COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements("draft_answers" -> v_f."field_key") e
                                              WHERE e <> to_jsonb(v_f."id"::text)), '[]'::jsonb)),
        "updated_at" = clock_timestamp()
    WHERE "id" = v_s."id";
  END IF;
  RETURN v_f."storage_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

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
  -- BEGIN small-fixes change (20261207050000_wp1_small_fixes)
  -- The same pairing as iform_subject_label: with any other subject the form could be published but never started.
  IF (p_purpose = 'OUTLET_AUDIT' AND p_subject <> 'OUTLET')
     OR (p_purpose = 'SUPERVISION_CHECK' AND p_subject NOT IN ('EMPLOYEE', 'OUTLET_AND_EMPLOYEE')) THEN
    RAISE EXCEPTION 'form_bad_settings' USING ERRCODE = 'P0001';
  END IF;
  -- END small-fixes change
END;
$function$;

COMMIT;
