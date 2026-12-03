-- Form Builder, step 3 (CafeOS Milestone 6): the records of vouchers (expense claims). Design:
-- docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.1 and 6.4; plan:
-- docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md task 2.
-- A voucher is an internal submission of purpose VOUCHER (step 2 tables). This adds:
--   - amount and spent_on on each revision, which must equal that revision's answers to the fields marked voucher_amount
--     and voucher_date (trigger check_voucher_revision), so an approver approves exactly the amount they saw;
--   - voucher_approvals: one row per approval of one revision (append-only); a resubmit (next revision) needs new ones;
--   - voucher_payments: the payment record and any corrections, appended, never edited (the latest row is current).
-- The app account only READS these; the voucher functions (next migration) write them. Holders of voucher:approve or
-- voucher:pay read every voucher of their organisation, and nothing else of the internal forms.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Columns and tables
-- ---------------------------------------------------------------------------
ALTER TABLE "internal_form_revisions"
  ADD COLUMN "amount" NUMERIC(10, 2),
  ADD COLUMN "spent_on" DATE,
  ADD CONSTRAINT "internal_form_revisions_voucher_check" CHECK ((("amount" IS NULL) = ("spent_on" IS NULL))
    AND ("amount" IS NULL OR ("amount" > 0 AND "amount" <= 1000000)));

CREATE TABLE "voucher_approvals" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "approver_user_id" UUID,
  -- One step for now (decision D2); the column is there for a second approval above an amount later.
  "step" SMALLINT NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "voucher_approvals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "voucher_approvals_check" CHECK ("revision" >= 1 AND "step" >= 1)
);
CREATE UNIQUE INDEX "voucher_approvals_submission_id_revision_approver_user_id_key" ON "voucher_approvals"("submission_id", "revision", "approver_user_id");

CREATE TABLE "voucher_payments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "submission_id" UUID NOT NULL,
  "kind" "VoucherPaymentKind" NOT NULL,
  "paid_on" DATE NOT NULL,
  "reference" TEXT NOT NULL,
  -- Why a payment record was corrected (typed by people: shown only to those who can see the voucher).
  "note" TEXT,
  "recorded_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT "voucher_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "voucher_payments_check" CHECK (char_length(btrim("reference")) BETWEEN 1 AND 100
    AND ("note" IS NULL OR char_length("note") BETWEEN 1 AND 1000) AND (("kind" = 'CORRECTION') = ("note" IS NOT NULL)))
);
CREATE INDEX "voucher_payments_submission_id_idx" ON "voucher_payments"("submission_id");

ALTER TABLE "voucher_approvals"
  ADD CONSTRAINT "voucher_approvals_submission_fkey" FOREIGN KEY ("organization_id", "submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "voucher_approvals_approver_fkey" FOREIGN KEY ("approver_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "voucher_payments"
  ADD CONSTRAINT "voucher_payments_submission_fkey" FOREIGN KEY ("organization_id", "submission_id") REFERENCES "internal_form_submissions"("organization_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
  ADD CONSTRAINT "voucher_payments_recorded_by_fkey" FOREIGN KEY ("recorded_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- 2. A voucher revision's amount and date are its answers
-- ---------------------------------------------------------------------------
-- A revision of a voucher must carry the amount and the date spent from its answers to the fields marked voucher_amount
-- and voucher_date in the pinned version; a revision of any other form carries neither.
CREATE FUNCTION "check_voucher_revision"() RETURNS trigger AS $$
DECLARE
  v_purpose TEXT;
  v_fields JSONB;
  v_amount TEXT;
  v_day TEXT;
BEGIN
  SELECT s."purpose"::text, v."fields" INTO v_purpose, v_fields
  FROM "internal_form_submissions" s JOIN "form_template_versions" v ON v."id" = s."version_id"
  WHERE s."id" = NEW."submission_id";
  IF v_purpose IS DISTINCT FROM 'VOUCHER' THEN
    IF NEW."amount" IS NOT NULL OR NEW."spent_on" IS NOT NULL THEN
      RAISE EXCEPTION 'voucher_amount_mismatch' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT btrim(NEW."answers" ->> (f->>'key')) INTO v_amount FROM jsonb_array_elements(v_fields) f
  WHERE f #>> '{config,role}' = 'voucher_amount' AND f->>'type' = 'AMOUNT' LIMIT 1;
  SELECT NEW."answers" ->> (f->>'key') INTO v_day FROM jsonb_array_elements(v_fields) f
  WHERE f #>> '{config,role}' = 'voucher_date' AND f->>'type' = 'DATE' LIMIT 1;
  IF NEW."amount" IS NULL OR NEW."spent_on" IS NULL OR v_amount IS NULL OR v_day IS NULL
     OR v_amount !~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$' OR NOT "form_is_day"(v_day)
     OR v_amount::numeric <> NEW."amount" OR v_day::date <> NEW."spent_on" THEN
    RAISE EXCEPTION 'voucher_amount_mismatch' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "internal_form_revisions_voucher_check" BEFORE INSERT ON "internal_form_revisions"
  FOR EACH ROW EXECUTE FUNCTION "check_voucher_revision"();

-- ---------------------------------------------------------------------------
-- 3. Append-only: the step 2 guard also covers approvals and payments
-- ---------------------------------------------------------------------------
-- Same as 20261129000200_internal_forms_tables, with two more tables (only their user column may be cleared by
-- ON DELETE SET NULL; rows are deleted only by a cascade).
CREATE OR REPLACE FUNCTION "block_internal_form_changes"() RETURNS trigger AS $$
DECLARE
  v_free TEXT[] := CASE TG_TABLE_NAME
    WHEN 'internal_form_revisions' THEN ARRAY['submitted_by_user_id']
    WHEN 'internal_form_events' THEN ARRAY['actor_user_id']
    WHEN 'internal_form_files' THEN ARRAY['uploaded_by_user_id', 'first_revision']
    WHEN 'voucher_approvals' THEN ARRAY['approver_user_id']
    WHEN 'voucher_payments' THEN ARRAY['recorded_by_user_id']
    ELSE ARRAY[]::TEXT[] END;
  v_user TEXT := v_free[1];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - v_free) IS DISTINCT FROM (to_jsonb(OLD) - v_free)
     OR (to_jsonb(NEW) ->> v_user) IS NOT NULL AND (to_jsonb(NEW) ->> v_user) IS DISTINCT FROM (to_jsonb(OLD) ->> v_user)
     OR (to_jsonb(OLD) ->> 'first_revision') IS NOT NULL
        AND (to_jsonb(NEW) ->> 'first_revision') IS DISTINCT FROM (to_jsonb(OLD) ->> 'first_revision') THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

CREATE TRIGGER "voucher_approvals_append_only" BEFORE UPDATE OR DELETE ON "voucher_approvals" FOR EACH ROW EXECUTE FUNCTION "block_internal_form_changes"();
CREATE TRIGGER "voucher_payments_append_only" BEFORE UPDATE OR DELETE ON "voucher_payments" FOR EACH ROW EXECUTE FUNCTION "block_internal_form_changes"();
CREATE TRIGGER "voucher_approvals_no_truncate" BEFORE TRUNCATE ON "voucher_approvals" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();
CREATE TRIGGER "voucher_payments_no_truncate" BEFORE TRUNCATE ON "voucher_payments" FOR EACH STATEMENT EXECUTE FUNCTION "block_attendance_truncate"();

-- ---------------------------------------------------------------------------
-- 4. Who reads what
-- ---------------------------------------------------------------------------
-- Approvers and payers read every voucher of their organisation (and, through the step 2 policies, its revisions,
-- files and events); nothing else of the internal forms unless they also hold form:review.
CREATE POLICY "voucher_readers" ON "internal_form_submissions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND "purpose" = 'VOUCHER'
         AND ((SELECT "app_has_permission"('voucher:approve')) OR (SELECT "app_has_permission"('voucher:pay'))));

ALTER TABLE "voucher_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "voucher_payments" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "with_submission" ON "voucher_approvals" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"())
         AND EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."id" = "voucher_approvals"."submission_id"));
CREATE POLICY "with_submission" ON "voucher_payments" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"())
         AND EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."id" = "voucher_payments"."submission_id"));

REVOKE ALL ON "voucher_approvals", "voucher_payments" FROM hr_runtime;
GRANT SELECT ON "voucher_approvals", "voucher_payments" TO hr_runtime;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "voucher_approvals", "voucher_payments" FROM hr_runtime;
REVOKE ALL ON FUNCTION "check_voucher_revision"() FROM PUBLIC;

COMMIT;
