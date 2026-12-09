-- Review of release-readiness leftovers, batch B: an employee exit gives back the days of future approved leave
-- through leave_credit_year, which relies on the per-employee leave lock that the year close takes. The exit did not
-- take it, so an exit during the 1 February close could write days into a year the close had just ended. The exit now
-- takes that lock before it writes them. Order: the employee row (the exit's own update), then the leave lock: the same
-- order as approvals, adjustments and cancellations (leave_lock_employee). The year close takes only the leave lock.
--
-- guard_employee_status: the body applied in 20261209000300_leave_batch_b plus one marked block.

CREATE OR REPLACE FUNCTION "guard_employee_status"() RETURNS trigger AS $$
DECLARE
  v_tz TEXT;
BEGIN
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
    -- BEGIN exit leave lock change (20261209000500_exit_leave_lock)
    -- The lock leave_lock_employee and the year close take: a close in progress for this person finishes first, so
    -- leave_credit_year below sees whether last year is closed, and days given back never land in a closed year.
    PERFORM pg_advisory_xact_lock(hashtextextended('leave:' || NEW."organization_id"::TEXT || ':' || NEW."id"::TEXT, 0));
    -- END exit leave lock change
    -- Leave after the last working day: approved leave is cancelled and its days come back; pending is withdrawn.
    INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "request_id", "reason", "created_by_id")
    -- BEGIN closed-year change (20261209000300_leave_batch_b)
    SELECT q."organization_id", q."employee_id", q."leave_type_id",
           "leave_credit_year"(q."organization_id", q."employee_id", q."leave_type_id", extract(year FROM q."start_day")::INTEGER), 'RESTORED', q."days", q."id",
    -- END closed-year change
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
