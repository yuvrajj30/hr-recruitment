-- Form Builder, step 3 (CafeOS Milestone 6): the only way to raise, decide and pay vouchers (expense claims).
-- Staff raise their own from My forms (app_iform_start_own, now open to vouchers); HR may raise one for an employee who has
-- no login (app_voucher_raise_for). Approvers (voucher:approve) approve, reject or ask for changes on the revision they
-- saw; payers (voucher:pay) record the payment and append corrections. Nobody decides or pays a voucher they raised or
-- that is theirs (voucher_refuse_self), and there is no "only approver" exception: such a voucher waits and is listed by
-- app_voucher_waiting_for_approver. Rows are locked template FOR SHARE, then submission FOR UPDATE.
-- Functions redefined with CREATE OR REPLACE keep their signature, owner and rights; each is the earlier definition
-- (named in its comment) plus the voucher branch.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.1-6.5, D1-D3, D10, D12;
-- plan: docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md task 4.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Earlier functions, opened to vouchers
-- ---------------------------------------------------------------------------
-- 20261128000100_form_builder_definitions, plus: a voucher form is about an outlet (the requester is its employee).
CREATE OR REPLACE FUNCTION "form_check_settings"(p_purpose "FormPurpose", p_starter TEXT, p_subject TEXT, p_review TEXT) RETURNS void AS $$
BEGIN
  IF p_purpose NOT IN ('OUTLET_AUDIT', 'SUPERVISION_CHECK', 'VOUCHER', 'GENERAL')
     OR p_starter IS NULL OR p_starter NOT IN ('HR_ASSIGNS', 'STAFF_STARTS')
     OR p_subject IS NULL OR p_subject NOT IN ('OUTLET', 'EMPLOYEE', 'OUTLET_AND_EMPLOYEE', 'NONE')
     OR p_review IS NULL OR p_review NOT IN ('NONE', 'HR_REVIEW', 'APPROVAL')
     OR (p_purpose = 'VOUCHER') <> (p_review = 'APPROVAL')
     OR (p_purpose = 'VOUCHER' AND p_starter <> 'STAFF_STARTS')
     OR (p_purpose = 'VOUCHER' AND p_subject <> 'OUTLET') THEN
    RAISE EXCEPTION 'form_bad_settings' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- 20261129000300_internal_forms_functions, minus the voucher refusal (assigning a voucher is still refused: vouchers
-- are STAFF_STARTS forms, so app_iform_assign answers form_not_assignable).
CREATE OR REPLACE FUNCTION "iform_template"(p_org UUID, p_template UUID) RETURNS "form_templates" AS $$
DECLARE
  v_t "form_templates";
BEGIN
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = p_template AND t."organization_id" = p_org FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_t."family" <> 'INTERNAL' THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- A voucher's label: "Outlet · Name (CODE)". The outlet is required and active; the employee is the requester.
CREATE FUNCTION "voucher_label"(p_org UUID, p_outlet UUID, p_employee UUID) RETURNS TEXT AS $$
DECLARE
  v_outlet TEXT;
  v_emp TEXT;
BEGIN
  IF p_outlet IS NULL THEN
    RAISE EXCEPTION 'form_bad_subject' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "task_active_outlet"(p_org, p_outlet);
  SELECT o."name" INTO v_outlet FROM "outlets" o WHERE o."id" = p_outlet;
  SELECT e."full_name" || ' (' || e."employee_code" || ')' INTO v_emp FROM "employees" e WHERE e."id" = p_employee;
  RETURN left(v_outlet || ' · ' || v_emp, 200);
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- 20261129000300_internal_forms_functions, plus: a voucher is about the chosen outlet and the person raising it.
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
  END IF;
  INSERT INTO "internal_form_submissions" ("organization_id", "template_id", "version_id", "purpose", "raised_by_user_id",
                                           "requester_employee_id", "requester_user_id", "subject_outlet_id", "subject_employee_id", "subject_label")
  VALUES (v_org, v_t."id", v_t."current_version_id", v_t."purpose", "app_user_id"(), v_me, "app_user_id"(), p_subject_outlet,
          v_subject_employee, v_label)
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. Voucher helpers (internal)
-- ---------------------------------------------------------------------------
-- own_voucher when the caller raised the voucher, is its requester's user or the requester's linked login, or is the
-- requester employee; an unknown caller is refused too (design 6.4, no exception for an only approver: D2).
CREATE FUNCTION "voucher_refuse_self"(p_s "internal_form_submissions") RETURNS void AS $$
DECLARE
  v_me UUID := "app_user_id"();
BEGIN
  IF v_me IS NULL OR p_s."raised_by_user_id" IS NOT DISTINCT FROM v_me OR p_s."requester_user_id" IS NOT DISTINCT FROM v_me
     OR (p_s."requester_employee_id" IS NOT NULL
         AND ("task_owner_login"(p_s."organization_id", p_s."requester_employee_id") IS NOT DISTINCT FROM v_me
              OR p_s."requester_employee_id" IS NOT DISTINCT FROM "app_my_employee_id"())) THEN
    RAISE EXCEPTION 'own_voucher' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- Active logins holding voucher:approve in the organisation who may decide this voucher (not its raiser or requester).
CREATE FUNCTION "voucher_approvers"(p_s "internal_form_submissions") RETURNS SETOF UUID AS $$
  SELECT DISTINCT om."user_id" FROM "organization_members" om
  JOIN "users" u ON u."id" = om."user_id" AND u."status" = 'ACTIVE'
  JOIN "organization_member_roles" omr ON omr."member_id" = om."id"
  JOIN "role_permissions" rp ON rp."role_id" = omr."role_id"
  JOIN "permissions" p ON p."id" = rp."permission_id" AND p."key" = 'voucher:approve'
  WHERE om."organization_id" = p_s."organization_id" AND om."status" = 'ACTIVE'
    AND om."user_id" IS DISTINCT FROM p_s."raised_by_user_id" AND om."user_id" IS DISTINCT FROM p_s."requester_user_id"
    AND (p_s."requester_employee_id" IS NULL
         OR om."user_id" IS DISTINCT FROM "task_owner_login"(p_s."organization_id", p_s."requester_employee_id"));
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- The voucher, locked in order (template FOR SHARE, then the submission), for someone who may see it: HR (form:review),
-- approvers, payers, or the person who raised it. Anything else: not_found.
CREATE FUNCTION "voucher_lock"(p_submission UUID) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_org UUID := "app_org_id"();
  v_template UUID;
  v_s "internal_form_submissions";
BEGIN
  IF v_org IS NULL OR "app_staff_role"() IS NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s."template_id" INTO v_template FROM "internal_form_submissions" s
  WHERE s."id" = p_submission AND s."organization_id" = v_org AND s."purpose" = 'VOUCHER';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  PERFORM 1 FROM "form_templates" t WHERE t."id" = v_template FOR SHARE;
  SELECT s.* INTO v_s FROM "internal_form_submissions" s WHERE s."id" = p_submission FOR UPDATE;
  IF NOT ("app_has_permission"('form:review') OR "app_has_permission"('voucher:approve') OR "app_has_permission"('voucher:pay')
          OR v_s."raised_by_user_id" = "app_user_id"()) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_s;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- A decision on the revision the screen showed: the voucher must still wait for approval at that revision.
CREATE FUNCTION "voucher_decision"(p_submission UUID, p_expected_revision INTEGER) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_s "internal_form_submissions";
BEGIN
  PERFORM "iform_require"('voucher:approve');
  v_s := "voucher_lock"(p_submission);
  IF v_s."status" <> 'PENDING_APPROVAL' OR p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "voucher_refuse_self"(v_s);
  RETURN v_s;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The current revision's amount, as "₹1250.00".
CREATE FUNCTION "voucher_amount_text"(p_s "internal_form_submissions") RETURNS TEXT AS $$
  SELECT '₹' || r."amount"::text FROM "internal_form_revisions" r WHERE r."submission_id" = p_s."id" AND r."revision" = p_s."current_revision";
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- The raiser and the requester's user hear of a decision or payment (each once; nobody without a login).
CREATE FUNCTION "voucher_tell"(p_s "internal_form_submissions", p_type "NotificationType", p_subject TEXT, p_body TEXT) RETURNS void AS $$
DECLARE
  u UUID;
BEGIN
  FOR u IN SELECT DISTINCT x FROM unnest(ARRAY[p_s."raised_by_user_id", p_s."requester_user_id"]) x WHERE x IS NOT NULL LOOP
    PERFORM "iform_notify"(p_s."organization_id", u, p_type, p_s."id", p_subject, p_body);
  END LOOP;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- A payment record: a date that has passed (in the organisation's time zone) and a reference of 1-100 characters.
CREATE FUNCTION "voucher_check_payment"(p_org UUID, p_paid_on DATE, p_reference TEXT) RETURNS TEXT AS $$
DECLARE
  v_ref TEXT := btrim(COALESCE(p_reference, ''));
BEGIN
  IF p_paid_on IS NULL OR p_paid_on > "task_today"(p_org) OR char_length(v_ref) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'voucher_bad_payment' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_ref;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 3. Submitting and cancelling (earlier functions with the voucher branch)
-- ---------------------------------------------------------------------------
-- 20261129000300_internal_forms_functions, plus for vouchers (review APPROVAL): the next status is PENDING_APPROVAL, the
-- revision carries the amount and date from the answers, the approvers are told; and a voucher HR raised for someone
-- without a login is submitted by that HR person while the employee is still active (design 6.2, D10).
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
  u UUID;
BEGIN
  PERFORM "iform_require_raiser"(v_s);
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF v_s."status" NOT IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'CHANGES_REQUESTED' AND v_t."review" NOT IN ('HR_REVIEW', 'APPROVAL')) THEN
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
  IF v_t."review" = 'APPROVAL' THEN
    SELECT btrim(v_s."draft_answers" ->> (f->>'key'))::numeric INTO v_amount FROM jsonb_array_elements(v_fields) f
    WHERE f #>> '{config,role}' = 'voucher_amount' AND f->>'type' = 'AMOUNT' LIMIT 1;
    SELECT (v_s."draft_answers" ->> (f->>'key'))::date INTO v_day FROM jsonb_array_elements(v_fields) f
    WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
    IF v_amount IS NULL OR v_day IS NULL THEN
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
  SET "status" = CASE WHEN v_t."review" = 'APPROVAL' THEN 'PENDING_APPROVAL' ELSE 'SUBMITTED' END::"InternalSubmissionStatus",
      "current_revision" = v_rev, "number" = v_number, "updated_at" = clock_timestamp()
  WHERE "id" = v_s."id";
  IF v_s."assignment_id" IS NOT NULL THEN
    UPDATE "internal_form_assignments" SET "status" = 'SUBMITTED', "closed_at" = COALESCE("closed_at", clock_timestamp())
    WHERE "id" = v_s."assignment_id" AND "status" IN ('OPEN', 'FILLER_UNAVAILABLE');
  END IF;
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'SUBMITTED', NULL);
  IF v_t."review" = 'APPROVAL' THEN
    FOR u IN SELECT * FROM "voucher_approvers"(v_s) LOOP
      PERFORM "iform_notify"(v_s."organization_id", u, 'VOUCHER_SUBMITTED', v_s."id", 'Voucher ' || v_number || ' waiting for approval',
                             'Amount ₹' || v_amount::numeric(10, 2)::text || CASE WHEN v_rev > 1 THEN ', revision ' || v_rev ELSE '' END || '.');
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

-- 20261129000600_internal_forms_review_fixes, plus for vouchers: the person who raised it may also cancel while it waits
-- for approval; HR (form:review) may cancel while it waits or once approved and not yet paid, with a reason.
CREATE OR REPLACE FUNCTION "app_iform_cancel"(p_submission UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_in_order"(p_submission);
  v_review TEXT;
  v_note TEXT;
BEGIN
  SELECT t."review" INTO v_review FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF "app_has_permission"('self:form') AND v_s."raised_by_user_id" = "app_user_id"()
     AND (v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'PENDING_APPROVAL' AND v_review = 'APPROVAL')) THEN
    v_note := "iform_note"(p_reason, false);
  ELSIF "app_has_permission"('form:review')
        AND (v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'SUBMITTED' AND v_review = 'HR_REVIEW')
             OR (v_s."status" IN ('PENDING_APPROVAL', 'APPROVED') AND v_review = 'APPROVAL')) THEN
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

-- ---------------------------------------------------------------------------
-- 4. Voucher entry points
-- ---------------------------------------------------------------------------
-- HR raises a voucher for an employee who has no login (staff with a login raise their own). Returns the draft, which the
-- HR person then fills in and submits.
CREATE FUNCTION "app_voucher_raise_for"(p_template UUID, p_employee UUID, p_outlet UUID) RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('form:review');
  v_t "form_templates" := "iform_template"(v_org, p_template);
  v_label TEXT;
  v_id UUID;
BEGIN
  PERFORM "iform_require_published"(v_t);
  IF v_t."purpose" <> 'VOUCHER' THEN
    RAISE EXCEPTION 'form_not_assignable' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "task_active_employee"(v_org, p_employee);
  IF "task_owner_login"(v_org, p_employee) IS NOT NULL THEN
    RAISE EXCEPTION 'employee_has_login' USING ERRCODE = 'P0001';
  END IF;
  v_label := "voucher_label"(v_org, p_outlet, p_employee);
  INSERT INTO "internal_form_submissions" ("organization_id", "template_id", "version_id", "purpose", "raised_by_user_id",
                                           "requester_employee_id", "requester_user_id", "subject_outlet_id", "subject_employee_id", "subject_label")
  VALUES (v_org, v_t."id", v_t."current_version_id", 'VOUCHER', "app_user_id"(), p_employee, NULL, p_outlet, p_employee, v_label)
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_voucher_approve"(p_submission UUID, p_expected_revision INTEGER) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  INSERT INTO "voucher_approvals" ("organization_id", "submission_id", "revision", "approver_user_id")
  VALUES (v_s."organization_id", v_s."id", v_s."current_revision", "app_user_id"());
  -- One approval is enough for now (D2); the step column is there for a second one above an amount later.
  UPDATE "internal_form_submissions" SET "status" = 'APPROVED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'APPROVED', NULL);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_APPROVED', 'Voucher ' || v_s."number" || ' approved', 'Amount ' || "voucher_amount_text"(v_s) || '.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_voucher_reject"(p_submission UUID, p_expected_revision INTEGER, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_note TEXT := "iform_note"(p_reason, true);
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'REJECTED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'REJECTED', v_note);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_REJECTED', 'Voucher ' || v_s."number" || ' rejected', 'Amount ' || "voucher_amount_text"(v_s) || '. Open it to see why.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_voucher_request_changes"(p_submission UUID, p_expected_revision INTEGER, p_note TEXT) RETURNS void AS $$
DECLARE
  v_note TEXT := "iform_note"(p_note, true);
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'CHANGES_REQUESTED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'CHANGES_REQUESTED', v_note);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_CHANGES_REQUESTED', 'Voucher ' || v_s."number" || ': changes asked',
                         'Amount ' || "voucher_amount_text"(v_s) || '. Open it to see what to change.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- A payer records the payment of an approved voucher, at the revision the screen showed. The approver may also pay (D3).
CREATE FUNCTION "app_voucher_mark_paid"(p_submission UUID, p_expected_revision INTEGER, p_paid_on DATE, p_reference TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "iform_require"('voucher:pay');
  v_s "internal_form_submissions" := "voucher_lock"(p_submission);
  v_ref TEXT;
BEGIN
  IF v_s."status" <> 'APPROVED' OR p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "voucher_refuse_self"(v_s);
  v_ref := "voucher_check_payment"(v_org, p_paid_on, p_reference);
  INSERT INTO "voucher_payments" ("organization_id", "submission_id", "kind", "paid_on", "reference", "recorded_by_user_id")
  VALUES (v_org, v_s."id", 'PAID', p_paid_on, v_ref, "app_user_id"());
  UPDATE "internal_form_submissions" SET "status" = 'PAID', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'PAID', NULL);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_PAID', 'Voucher ' || v_s."number" || ' paid', 'Amount ' || "voucher_amount_text"(v_s) || '.');
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- A payer corrects a payment record by appending a new one with a reason; nothing is edited.
CREATE FUNCTION "app_voucher_correct_payment"(p_submission UUID, p_paid_on DATE, p_reference TEXT, p_note TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "iform_require"('voucher:pay');
  v_s "internal_form_submissions" := "voucher_lock"(p_submission);
  v_note TEXT;
  v_ref TEXT;
BEGIN
  IF v_s."status" <> 'PAID' THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "voucher_refuse_self"(v_s);
  v_note := "iform_note"(p_note, true);
  v_ref := "voucher_check_payment"(v_org, p_paid_on, p_reference);
  INSERT INTO "voucher_payments" ("organization_id", "submission_id", "kind", "paid_on", "reference", "note", "recorded_by_user_id")
  VALUES (v_org, v_s."id", 'CORRECTION', p_paid_on, v_ref, v_note, "app_user_id"());
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'PAYMENT_CORRECTED', v_note);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Vouchers of the caller's organisation waiting for approval that nobody may approve (only the requester holds
-- voucher:approve): listed in the voucher queue and on the Super Admin's home page (design 6.4).
CREATE FUNCTION "app_voucher_waiting_for_approver"() RETURNS TABLE ("submission_id" UUID) AS $$
DECLARE
  v_org UUID := "app_org_id"();
BEGIN
  IF v_org IS NULL OR "app_staff_role"() IS NULL
     OR NOT ("app_has_permission"('form:review') OR "app_has_permission"('voucher:approve') OR "app_has_permission"('voucher:pay')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  SELECT s."id" FROM "internal_form_submissions" s
  WHERE s."organization_id" = v_org AND s."purpose" = 'VOUCHER' AND s."status" = 'PENDING_APPROVAL'
    AND NOT EXISTS (SELECT 1 FROM "voucher_approvers"(s));
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 5. Rights
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION "voucher_label"(UUID, UUID, UUID), "voucher_refuse_self"("internal_form_submissions"),
  "voucher_approvers"("internal_form_submissions"), "voucher_lock"(UUID), "voucher_decision"(UUID, INTEGER),
  "voucher_amount_text"("internal_form_submissions"), "voucher_tell"("internal_form_submissions", "NotificationType", TEXT, TEXT),
  "voucher_check_payment"(UUID, DATE, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_voucher_raise_for"(UUID, UUID, UUID), "app_voucher_approve"(UUID, INTEGER),
  "app_voucher_reject"(UUID, INTEGER, TEXT), "app_voucher_request_changes"(UUID, INTEGER, TEXT),
  "app_voucher_mark_paid"(UUID, INTEGER, DATE, TEXT), "app_voucher_correct_payment"(UUID, DATE, TEXT, TEXT),
  "app_voucher_waiting_for_approver"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_voucher_raise_for"(UUID, UUID, UUID), "app_voucher_approve"(UUID, INTEGER),
  "app_voucher_reject"(UUID, INTEGER, TEXT), "app_voucher_request_changes"(UUID, INTEGER, TEXT),
  "app_voucher_mark_paid"(UUID, INTEGER, DATE, TEXT), "app_voucher_correct_payment"(UUID, DATE, TEXT, TEXT),
  "app_voucher_waiting_for_approver"() TO hr_runtime;

COMMIT;
