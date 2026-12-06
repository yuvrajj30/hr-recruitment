-- Milestone 7, WP1 finding A1: guard triggers answered questions about another organisation.
--
-- guard_shift, guard_employee_manager and guard_employee_status are SECURITY DEFINER BEFORE triggers. They trusted the
-- row's organization_id and ran before the row-level-security check, so the app's account, naming another
-- organisation's ids, got a different refusal for "no such employee", "has left", "outlet closed" or "manager
-- not active", and briefly held that organisation's locks. No row could be read or written.
--
-- Each function below is a verbatim copy of its latest definition (20261122000500_standard_shifts_fixes,
-- 20261121010000_employee_management_fixes, 20261123000100_leave_functions) with only the marked blocks added: for the
-- app's account (hr_runtime) the row must belong to the organisation of the live staff session, else one fixed
-- refusal. The owner account and the maintenance job (hr_maintenance) are not affected.
-- A test (tests/db/guard-foreign-organization.test.ts) checks that nothing else changed.
BEGIN;

CREATE OR REPLACE FUNCTION "guard_shift"() RETURNS trigger AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_person UUID := "app_user_id"();
  v_emp RECORD;
  -- BEGIN own-organisation declaration (20261207000000_guard_triggers_own_organization): read only after the check below
  v_tz TEXT;
  -- END own-organisation declaration
  v_day DATE;
BEGIN
  -- BEGIN own-organisation change (20261207000000_guard_triggers_own_organization)
  -- The app's account may only write rows of the signed-in person's organisation. Refused here, before anything of
  -- the named organisation is read or locked: this trigger runs before the row-level-security check.
  IF session_user = 'hr_runtime' AND NEW."organization_id" IS DISTINCT FROM (SELECT i."org_id" FROM "app_session_identity"() i) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_tz := "att_org_timezone"(NEW."organization_id");
  -- END own-organisation change
  IF TG_OP = 'UPDATE' THEN
    IF NEW."organization_id" IS DISTINCT FROM OLD."organization_id" OR NEW."employee_id" IS DISTINCT FROM OLD."employee_id"
       OR NEW."created_by_id" IS DISTINCT FROM OLD."created_by_id" OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
       OR NEW."source" IS DISTINCT FROM OLD."source" OR NEW."standard_day" IS DISTINCT FROM OLD."standard_day" THEN
      RAISE EXCEPTION 'shift_fixed_fields' USING ERRCODE = 'P0001';
    END IF;
    IF OLD."status" = 'CANCELLED' THEN
      RAISE EXCEPTION 'shift_cancelled' USING ERRCODE = 'P0001';
    END IF;
    IF v_person IS NOT NULL THEN
      NEW."standard_shift" := OLD."standard_shift";
      NEW."edited" := OLD."edited" OR OLD."source" = 'STANDARD';
    ELSE
      NEW."edited" := OLD."edited";
    END IF;
    NEW."updated_by_id" := v_person;
    NEW."updated_at" := v_now;
    IF NEW."status" = 'CANCELLED' THEN
      IF NEW."starts_at" IS DISTINCT FROM OLD."starts_at" OR NEW."ends_at" IS DISTINCT FROM OLD."ends_at"
         OR NEW."outlet_id" IS DISTINCT FROM OLD."outlet_id" OR NEW."break_minutes" IS DISTINCT FROM OLD."break_minutes" THEN
        RAISE EXCEPTION 'shift_cancel_only' USING ERRCODE = 'P0001';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD."ends_at" <= v_now THEN
      RAISE EXCEPTION 'shift_over' USING ERRCODE = 'P0001';
    END IF;
    IF OLD."starts_at" <= v_now AND (NEW."starts_at" IS DISTINCT FROM OLD."starts_at" OR NEW."outlet_id" IS DISTINCT FROM OLD."outlet_id") THEN
      RAISE EXCEPTION 'shift_started' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    NEW."created_by_id" := v_person;
    NEW."updated_by_id" := v_person;
    NEW."created_at" := v_now;
    NEW."updated_at" := v_now;
    IF v_person IS NOT NULL THEN
      NEW."source" := 'MANUAL';
      NEW."standard_shift" := NULL;
      NEW."standard_day" := NULL;
    END IF;
    NEW."edited" := false;
    IF NEW."status" <> 'PLANNED' THEN
      RAISE EXCEPTION 'shift_must_be_planned' USING ERRCODE = 'P0001';
    END IF;
    IF NEW."starts_at" < v_now - INTERVAL '5 minutes' THEN
      RAISE EXCEPTION 'shift_in_past' USING ERRCODE = 'P0001';
    END IF;
    -- One person, one day: a new shift by hand and a new standard shift wait for each other; a standard shift is
    -- not added to a day that already has a shift (other than a standard one the system cancelled).
    v_day := COALESCE(NEW."standard_day", (NEW."starts_at" AT TIME ZONE v_tz)::date);
    PERFORM pg_advisory_xact_lock(hashtextextended('shift-day:' || NEW."employee_id"::TEXT || ':' || v_day::TEXT, 0));
    IF NEW."source" = 'STANDARD' AND EXISTS (
         SELECT 1 FROM "shifts" s WHERE s."employee_id" = NEW."employee_id"
           AND (s."standard_day" = v_day OR (s."starts_at" AT TIME ZONE v_tz)::date = v_day)
           AND NOT (s."status" = 'CANCELLED' AND s."source" = 'STANDARD' AND NOT s."edited")) THEN
      RAISE EXCEPTION 'standard_day_taken' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW."ends_at" <= v_now THEN
    RAISE EXCEPTION 'shift_in_past' USING ERRCODE = 'P0001';
  END IF;
  SELECT e."status", e."joined_on", e."exited_on" INTO v_emp FROM "employees" e
  WHERE e."id" = NEW."employee_id" AND e."organization_id" = NEW."organization_id" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW."starts_at" AT TIME ZONE v_tz)::date < v_emp."joined_on" THEN
    RAISE EXCEPTION 'shift_before_joining' USING ERRCODE = 'P0001';
  END IF;
  IF v_emp."status" = 'EXITED' AND (v_emp."exited_on" IS NULL OR (NEW."starts_at" AT TIME ZONE v_tz)::date > v_emp."exited_on") THEN
    RAISE EXCEPTION 'employee_not_active' USING ERRCODE = 'P0001';
  END IF;
  IF (TG_OP = 'INSERT' OR NEW."outlet_id" IS DISTINCT FROM OLD."outlet_id")
     AND NOT EXISTS (SELECT 1 FROM "outlets" o WHERE o."id" = NEW."outlet_id" AND o."organization_id" = NEW."organization_id" AND o."is_active") THEN
    RAISE EXCEPTION 'outlet_not_active' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "guard_employee_manager"() RETURNS trigger AS $$
DECLARE
  v_cur UUID := NEW."manager_id";
  v_depth INT := 0;
BEGIN
  -- BEGIN own-organisation change (20261207000000_guard_triggers_own_organization)
  -- The app's account may only write rows of the signed-in person's organisation. Refused here, before anything of
  -- the named organisation is read or locked: this trigger runs before the row-level-security check.
  IF session_user = 'hr_runtime' AND NEW."organization_id" IS DISTINCT FROM (SELECT i."org_id" FROM "app_session_identity"() i) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  -- END own-organisation change
  -- Serialise manager changes and exits per organisation; every statement below then sees what the others committed.
  PERFORM pg_advisory_xact_lock(hashtextextended('employees:' || NEW."organization_id"::text, 0));
  IF (TG_OP = 'INSERT' OR NEW."manager_id" IS DISTINCT FROM OLD."manager_id")
     AND NOT EXISTS (SELECT 1 FROM "employees" m WHERE m."id" = NEW."manager_id" AND m."organization_id" = NEW."organization_id" AND m."status" = 'ACTIVE') THEN
    RAISE EXCEPTION 'manager_not_active' USING ERRCODE = 'P0001';
  END IF;
  WHILE v_cur IS NOT NULL LOOP
    IF v_cur = NEW."id" THEN
      RAISE EXCEPTION 'manager_loop' USING ERRCODE = 'P0001';
    END IF;
    v_depth := v_depth + 1;
    IF v_depth > 100 THEN
      RAISE EXCEPTION 'manager_chain_too_long' USING ERRCODE = 'P0001';
    END IF;
    SELECT e."manager_id" INTO v_cur FROM "employees" e WHERE e."id" = v_cur;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "guard_employee_status"() RETURNS trigger AS $$
DECLARE
  v_tz TEXT;
BEGIN
  -- BEGIN own-organisation change (20261207000000_guard_triggers_own_organization)
  -- The app's account may only write rows of the signed-in person's organisation. Refused here, before anything of
  -- the named organisation is read or locked: this trigger runs before the row-level-security check.
  IF session_user = 'hr_runtime' AND NEW."organization_id" IS DISTINCT FROM (SELECT i."org_id" FROM "app_session_identity"() i) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  -- END own-organisation change
  IF OLD."status" = 'EXITED' THEN
    IF NEW."employee_code" IS DISTINCT FROM OLD."employee_code" OR NEW."full_name" IS DISTINCT FROM OLD."full_name"
       OR NEW."email" IS DISTINCT FROM OLD."email" OR NEW."phone" IS DISTINCT FROM OLD."phone"
       OR NEW."employment_type" IS DISTINCT FROM OLD."employment_type" OR NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."joined_on" IS DISTINCT FROM OLD."joined_on" OR NEW."exited_on" IS DISTINCT FROM OLD."exited_on"
       OR NEW."outlet_id" IS DISTINCT FROM OLD."outlet_id" OR NEW."department_id" IS DISTINCT FROM OLD."department_id"
       OR NEW."designation_id" IS DISTINCT FROM OLD."designation_id" OR NEW."manager_id" IS DISTINCT FROM OLD."manager_id"
       OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
       OR (NEW."member_id" IS NOT NULL AND NEW."member_id" IS DISTINCT FROM OLD."member_id") THEN
      RAISE EXCEPTION 'employee_exited' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."joined_on" > OLD."joined_on" THEN
    v_tz := "att_org_timezone"(NEW."organization_id");
    IF EXISTS (SELECT 1 FROM "attendance_records" a WHERE a."employee_id" = NEW."id" AND a."status" <> 'VOID'
                 AND (a."clock_in_at" AT TIME ZONE v_tz)::date < NEW."joined_on")
       OR EXISTS (SELECT 1 FROM "shifts" s WHERE s."employee_id" = NEW."id" AND s."status" = 'PLANNED'
                 AND (s."starts_at" AT TIME ZONE v_tz)::date < NEW."joined_on") THEN
      RAISE EXCEPTION 'employee_joined_after_attendance' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW."status" = 'EXITED' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('employees:' || NEW."organization_id"::text, 0));
    IF EXISTS (SELECT 1 FROM "employees" r WHERE r."manager_id" = NEW."id" AND r."status" = 'ACTIVE') THEN
      RAISE EXCEPTION 'employee_has_reports' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM "attendance_records" a WHERE a."employee_id" = NEW."id" AND a."status" = 'OPEN') THEN
      RAISE EXCEPTION 'employee_clocked_in' USING ERRCODE = 'P0001';
    END IF;
    v_tz := "att_org_timezone"(NEW."organization_id");
    IF EXISTS (SELECT 1 FROM "attendance_records" a WHERE a."employee_id" = NEW."id" AND a."status" <> 'VOID'
                 AND (a."clock_in_at" AT TIME ZONE v_tz)::date > NEW."exited_on") THEN
      RAISE EXCEPTION 'employee_attendance_after_exit' USING ERRCODE = 'P0001';
    END IF;
    UPDATE "shifts" SET "status" = 'CANCELLED', "cancel_reason" = 'Employee left', "updated_at" = clock_timestamp()
    WHERE "employee_id" = NEW."id" AND "organization_id" = NEW."organization_id" AND "status" = 'PLANNED'
      AND ("starts_at" AT TIME ZONE v_tz)::date > NEW."exited_on";
    -- Leave after the last working day: approved leave is cancelled and its days come back; pending is withdrawn.
    INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "request_id", "reason", "created_by_id")
    SELECT q."organization_id", q."employee_id", q."leave_type_id", extract(year FROM q."start_day")::INTEGER, 'RESTORED', q."days", q."id",
           'Employee left', "app_user_id"()
    FROM "leave_requests" q WHERE q."employee_id" = NEW."id" AND q."status" = 'APPROVED' AND q."start_day" > NEW."exited_on";
    UPDATE "leave_requests" SET "status" = 'CANCELLED', "cancelled_at" = clock_timestamp(), "cancelled_by_id" = "app_user_id"(),
           "cancel_reason" = 'Employee left', "updated_at" = clock_timestamp()
    WHERE "employee_id" = NEW."id" AND "status" = 'APPROVED' AND "start_day" > NEW."exited_on";
    UPDATE "leave_requests" SET "status" = 'WITHDRAWN', "updated_at" = clock_timestamp()
    WHERE "employee_id" = NEW."id" AND "status" = 'PENDING' AND "end_day" > NEW."exited_on";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "guard_shift"(), "guard_employee_manager"(), "guard_employee_status"() FROM PUBLIC;

COMMIT;
