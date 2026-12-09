-- Release readiness F4: "paid once" and the status steps of forms and vouchers were enforced only by the functions.
-- Now also by the database: one PAID payment row per voucher (corrections are separate rows and stay unlimited), a
-- correction needs an earlier payment, and a status may only move along the steps the functions use. Same-status
-- updates (draft saves, a deleted user's id set to NULL) are not affected. No function changes: every path already
-- follows these rules.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "voucher_payments" WHERE "kind" = 'PAID' GROUP BY "submission_id" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'a voucher has more than one PAID payment row: fix it by hand before this migration';
  END IF;
END $$;

CREATE UNIQUE INDEX "voucher_payments_one_paid_per_submission" ON "voucher_payments"("submission_id") WHERE "kind" = 'PAID';

CREATE FUNCTION "voucher_payment_order"() RETURNS trigger AS $$
BEGIN
  IF NEW."kind" = 'CORRECTION' AND NOT EXISTS (SELECT 1 FROM "voucher_payments" p WHERE p."submission_id" = NEW."submission_id" AND p."kind" = 'PAID') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "voucher_payments_order" BEFORE INSERT ON "voucher_payments" FOR EACH ROW EXECUTE FUNCTION "voucher_payment_order"();

-- The steps:
--   DRAFT, CHANGES_REQUESTED -> SUBMITTED (form) or PENDING_APPROVAL (voucher), or CANCELLED
--   SUBMITTED (form)          -> REVIEWED, CHANGES_REQUESTED, CANCELLED
--   PENDING_APPROVAL (voucher)-> APPROVED, REJECTED, CHANGES_REQUESTED, CANCELLED
--   APPROVED (voucher to pay) -> PAID, CANCELLED          (a sign-off voucher ends at APPROVED)
--   REVIEWED, REJECTED, PAID, CANCELLED are final.
CREATE FUNCTION "iform_guard_status"() RETURNS trigger AS $$
DECLARE
  v_from TEXT := OLD."status"::TEXT;
  v_to TEXT := NEW."status"::TEXT;
  v_voucher BOOLEAN := NEW."purpose" = 'VOUCHER';
  v_ok BOOLEAN;
BEGIN
  v_ok := CASE
    WHEN v_from IN ('DRAFT', 'CHANGES_REQUESTED') THEN
      v_to = 'CANCELLED' OR (v_voucher AND v_to = 'PENDING_APPROVAL') OR (NOT v_voucher AND v_to = 'SUBMITTED')
    WHEN v_from = 'SUBMITTED' THEN
      NOT v_voucher AND v_to IN ('REVIEWED', 'CHANGES_REQUESTED', 'CANCELLED')
    WHEN v_from = 'PENDING_APPROVAL' THEN
      v_voucher AND v_to IN ('APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'CANCELLED')
    WHEN v_from = 'APPROVED' THEN
      v_voucher AND NEW."needs_payment" IS TRUE AND v_to IN ('PAID', 'CANCELLED')
    ELSE FALSE
  END;
  IF v_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  -- The record a step stands on is written first by the function that takes it.
  IF v_to = 'APPROVED' AND NOT EXISTS (SELECT 1 FROM "voucher_approvals" a WHERE a."submission_id" = NEW."id" AND a."revision" = NEW."current_revision") THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  IF v_to = 'PAID' AND NOT EXISTS (SELECT 1 FROM "voucher_payments" p WHERE p."submission_id" = NEW."id" AND p."kind" = 'PAID') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "internal_form_submissions_guard_status" BEFORE UPDATE OF "status" ON "internal_form_submissions"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status") EXECUTE FUNCTION "iform_guard_status"();

REVOKE ALL ON FUNCTION "voucher_payment_order"(), "iform_guard_status"() FROM PUBLIC;

COMMIT;
