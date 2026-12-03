-- Form Builder step 3b: sign-off vouchers. A voucher form either needs payment (review APPROVAL: raise → approve → pay,
-- as in step 3) or is sign-off only (review SIGN_OFF: raise → sign off, final; nobody is paid). Each voucher keeps the
-- mode its form had when it was started (internal_form_submissions.needs_payment), so switching a form later never
-- changes vouchers in flight. Sign-off forms require only "what it was for"; an amount or date, when the form has one
-- and it is answered, is still recorded on the revision.
-- Functions redefined with CREATE OR REPLACE keep their signature, owner and rights; each is the earlier definition
-- (named in its comment) plus the sign-off branch.
-- Spec: docs/superpowers/specs/2026-12-02-voucher-sign-off-design.md; plan: docs/superpowers/plans/2026-12-03-voucher-sign-off.md.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Settings: a voucher form is APPROVAL or SIGN_OFF; nothing else may use either
-- ---------------------------------------------------------------------------
ALTER TABLE "form_templates" DROP CONSTRAINT "form_templates_settings_check";
ALTER TABLE "form_templates" ADD CONSTRAINT "form_templates_settings_check" CHECK (
    ("starter" IS NULL OR "starter" IN ('HR_ASSIGNS', 'STAFF_STARTS'))
    AND ("subject" IS NULL OR "subject" IN ('OUTLET', 'EMPLOYEE', 'OUTLET_AND_EMPLOYEE', 'NONE'))
    AND ("review" IS NULL OR "review" IN ('NONE', 'HR_REVIEW', 'APPROVAL', 'SIGN_OFF'))
    AND ("family" <> 'INTERNAL' OR ("starter" IS NOT NULL AND "subject" IS NOT NULL AND "review" IS NOT NULL))
    AND (("purpose" = 'VOUCHER') = (COALESCE("review", '') IN ('APPROVAL', 'SIGN_OFF')))
    AND ("purpose" <> 'VOUCHER' OR "starter" = 'STAFF_STARTS'));

-- 20261130000300_vouchers_functions, plus SIGN_OFF for vouchers.
CREATE OR REPLACE FUNCTION "form_check_settings"(p_purpose "FormPurpose", p_starter TEXT, p_subject TEXT, p_review TEXT) RETURNS void AS $$
BEGIN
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
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. Each voucher keeps its own mode
-- ---------------------------------------------------------------------------
ALTER TABLE "internal_form_submissions" ADD COLUMN "needs_payment" BOOLEAN;
-- Step 3 vouchers were all payment vouchers.
UPDATE "internal_form_submissions" SET "needs_payment" = true WHERE "purpose" = 'VOUCHER';
ALTER TABLE "internal_form_submissions" ADD CONSTRAINT "internal_form_submissions_needs_payment_check"
  CHECK (("purpose" = 'VOUCHER') = ("needs_payment" IS NOT NULL));

-- Set when the row is created, from the form's review at that moment (every way of starting a voucher goes through
-- this, so the start functions need no change). A value given explicitly is kept; the CHECK refuses one on a non-voucher.
CREATE FUNCTION "iform_set_needs_payment"() RETURNS trigger AS $$
BEGIN
  IF NEW."purpose" = 'VOUCHER' AND NEW."needs_payment" IS NULL THEN
    SELECT t."review" = 'APPROVAL' INTO NEW."needs_payment" FROM "form_templates" t WHERE t."id" = NEW."template_id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "internal_form_submissions_needs_payment" BEFORE INSERT ON "internal_form_submissions"
  FOR EACH ROW EXECUTE FUNCTION "iform_set_needs_payment"();
REVOKE ALL ON FUNCTION "iform_set_needs_payment"() FROM PUBLIC;

-- The mode never changes after the start.
CREATE FUNCTION "iform_keep_needs_payment"() RETURNS trigger AS $$
BEGIN
  IF NEW."needs_payment" IS DISTINCT FROM OLD."needs_payment" THEN
    RAISE EXCEPTION 'voucher_mode_fixed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "internal_form_submissions_keep_needs_payment" BEFORE UPDATE OF "needs_payment" ON "internal_form_submissions"
  FOR EACH ROW EXECUTE FUNCTION "iform_keep_needs_payment"();
REVOKE ALL ON FUNCTION "iform_keep_needs_payment"() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. Revisions: a sign-off voucher may record an amount, a date, both or neither
-- ---------------------------------------------------------------------------
ALTER TABLE "internal_form_revisions" DROP CONSTRAINT "internal_form_revisions_voucher_check";
ALTER TABLE "internal_form_revisions" ADD CONSTRAINT "internal_form_revisions_voucher_check"
  CHECK ("amount" IS NULL OR ("amount" > 0 AND "amount" <= 1000000));

-- 20261130000200_vouchers_tables, plus: for a sign-off voucher each of amount and date equals its answer when the form
-- has that question and it is answered, and is NULL otherwise. A payment voucher needs both, as before.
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
  SELECT NULLIF(NEW."answers" ->> (f->>'key'), '') INTO v_day FROM jsonb_array_elements(v_fields) f
  WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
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

-- ---------------------------------------------------------------------------
-- 4. Publishing: a sign-off form needs only a required description
-- ---------------------------------------------------------------------------
-- 20261128000100_form_builder_definitions, plus: on a SIGN_OFF form the description is required (exactly one,
-- required, short or long text) and every other voucher role is optional (at most one, of its type).
CREATE OR REPLACE FUNCTION "form_check_publish"(p_t "form_templates", p_fields JSONB) RETURNS void AS $$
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
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 5. Submitting, cancelling, deciding and paying follow the voucher's own mode
-- ---------------------------------------------------------------------------
-- 20261130000300_vouchers_functions, plus: a SIGN_OFF voucher is a voucher; amount and date are required only when the
-- voucher needs payment (otherwise each is recorded when answered); the approvers' notice names the sign-off.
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
    SELECT NULLIF(v_s."draft_answers" ->> (f->>'key'), '')::date INTO v_day FROM jsonb_array_elements(v_fields) f
    WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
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

-- 20261130000300_vouchers_functions, plus: for a voucher its own mode decides (not the form's current review); HR may
-- cancel an approved voucher only while it waits for payment — a signed-off voucher is final.
CREATE OR REPLACE FUNCTION "app_iform_cancel"(p_submission UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_in_order"(p_submission);
  v_review TEXT;
  v_voucher BOOLEAN := v_s."purpose" = 'VOUCHER';
  v_note TEXT;
BEGIN
  SELECT t."review" INTO v_review FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF "app_has_permission"('self:form') AND v_s."raised_by_user_id" = "app_user_id"()
     AND (v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'PENDING_APPROVAL' AND v_voucher)) THEN
    v_note := "iform_note"(p_reason, false);
  ELSIF "app_has_permission"('form:review')
        AND (v_s."status" IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'SUBMITTED' AND NOT v_voucher AND v_review = 'HR_REVIEW')
             OR (v_s."status" = 'PENDING_APPROVAL' AND v_voucher)
             OR (v_s."status" = 'APPROVED' AND v_voucher AND v_s."needs_payment")) THEN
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

-- The notice body for a decision: the amount when there is one (a sign-off voucher may have none).
CREATE FUNCTION "voucher_notice_body"(p_s "internal_form_submissions", p_tail TEXT) RETURNS TEXT AS $$
  SELECT COALESCE('Amount ' || "voucher_amount_text"(p_s) || '.' || COALESCE(' ' || p_tail, ''), COALESCE(p_tail, 'Open it to see the details.'));
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "voucher_notice_body"("internal_form_submissions", TEXT) FROM PUBLIC;

-- 20261130000300_vouchers_functions, plus: a sign-off voucher is "signed off"; the body copes with no amount.
CREATE OR REPLACE FUNCTION "app_voucher_approve"(p_submission UUID, p_expected_revision INTEGER) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  INSERT INTO "voucher_approvals" ("organization_id", "submission_id", "revision", "approver_user_id")
  VALUES (v_s."organization_id", v_s."id", v_s."current_revision", "app_user_id"());
  -- One approval is enough for now (D2); the step column is there for a second one above an amount later.
  UPDATE "internal_form_submissions" SET "status" = 'APPROVED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'APPROVED', NULL);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_APPROVED',
                         'Voucher ' || v_s."number" || CASE WHEN v_s."needs_payment" THEN ' approved' ELSE ' signed off' END,
                         "voucher_notice_body"(v_s, NULL));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- 20261130000300_vouchers_functions, plus: the body copes with no amount.
CREATE OR REPLACE FUNCTION "app_voucher_reject"(p_submission UUID, p_expected_revision INTEGER, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_note TEXT := "iform_note"(p_reason, true);
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'REJECTED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'REJECTED', v_note);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_REJECTED', 'Voucher ' || v_s."number" || ' rejected', "voucher_notice_body"(v_s, 'Open it to see why.'));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- 20261130000300_vouchers_functions, plus: the body copes with no amount.
CREATE OR REPLACE FUNCTION "app_voucher_request_changes"(p_submission UUID, p_expected_revision INTEGER, p_note TEXT) RETURNS void AS $$
DECLARE
  v_note TEXT := "iform_note"(p_note, true);
  v_s "internal_form_submissions" := "voucher_decision"(p_submission, p_expected_revision);
BEGIN
  UPDATE "internal_form_submissions" SET "status" = 'CHANGES_REQUESTED', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'CHANGES_REQUESTED', v_note);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_CHANGES_REQUESTED', 'Voucher ' || v_s."number" || ': changes asked',
                         "voucher_notice_body"(v_s, 'Open it to see what to change.'));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- 20261130000300_vouchers_functions, plus: a sign-off voucher is never paid (form_bad_transition, before the stale check).
CREATE OR REPLACE FUNCTION "app_voucher_mark_paid"(p_submission UUID, p_expected_revision INTEGER, p_paid_on DATE, p_reference TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "iform_require"('voucher:pay');
  v_s "internal_form_submissions" := "voucher_lock"(p_submission);
  v_ref TEXT;
BEGIN
  IF v_s."needs_payment" IS NOT TRUE THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  IF v_s."status" <> 'APPROVED' OR p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "voucher_refuse_self"(v_s);
  v_ref := "voucher_check_payment"(v_org, p_paid_on, p_reference);
  INSERT INTO "voucher_payments" ("organization_id", "submission_id", "kind", "paid_on", "reference", "recorded_by_user_id")
  VALUES (v_org, v_s."id", 'PAID', p_paid_on, v_ref, "app_user_id"());
  UPDATE "internal_form_submissions" SET "status" = 'PAID', "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
  PERFORM "iform_event"(v_s."organization_id", v_s."id", NULL, 'PAID', NULL);
  PERFORM "voucher_tell"(v_s, 'VOUCHER_PAID', 'Voucher ' || v_s."number" || ' paid', "voucher_notice_body"(v_s, NULL));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
