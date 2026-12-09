-- Release readiness L3, L4, L7 (call site) and L8. Every changed function is its applied body plus marked blocks.
-- L3: approving leave checks again that the leave type is still active and configured.
-- L4: days given back (cancel, exit) or adjusted into a closed year go into the current year (leave_credit_year).
-- L7: cancelling leave refills that employee's rota only (see 20261209000200).
-- L8: app_leave_housekeeping refuses a date more than 3 days back; the work itself moves to leave_housekeeping_run,
--     which only the owner can call.
BEGIN;

CREATE OR REPLACE FUNCTION "leave_approve"(p_req "leave_requests", p_emp "employees", p_self BOOLEAN) RETURNS void AS $$
DECLARE
  v_type "leave_types" := "leave_type_of"(p_req."organization_id", p_req."leave_type_id");
  v_days NUMERIC := "leave_count_days"(p_req."organization_id", p_emp."id", p_req."start_day", p_req."end_day", p_req."start_half", p_req."end_half");
  v_year INTEGER := extract(year FROM p_req."start_day")::INTEGER;
BEGIN
  -- BEGIN type check change (20261209000300_leave_batch_b)
  -- The type may have been retired or unconfigured since the request was made: approving is refused (rejecting is not).
  IF NOT v_type."is_active" THEN
    RAISE EXCEPTION 'leave_type_inactive' USING ERRCODE = 'P0001';
  END IF;
  IF NOT v_type."configured" THEN
    RAISE EXCEPTION 'leave_type_not_configured' USING ERRCODE = 'P0001';
  END IF;
  -- END type check change
  IF v_days <= 0 THEN
    RAISE EXCEPTION 'leave_zero_days' USING ERRCODE = 'P0001';
  END IF;
  IF v_type."paid" AND v_days > "leave_balance"(p_emp."id", v_type."id", v_year) THEN
    RAISE EXCEPTION 'leave_insufficient_balance' USING ERRCODE = 'P0001';
  END IF;
  UPDATE "leave_requests" SET "status" = 'APPROVED', "days" = v_days, "decided_by_id" = "app_user_id"(), "decided_at" = clock_timestamp(),
         "self_decided" = p_self, "updated_at" = clock_timestamp()
  WHERE "id" = p_req."id";
  INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "request_id", "created_by_id")
  VALUES (p_req."organization_id", p_emp."id", v_type."id", v_year, 'TAKEN', -v_days, p_req."id", "app_user_id"());
  -- What each day was charged, so a later cancel gives back exactly the charge of the days not yet taken.
  INSERT INTO "leave_request_days" ("organization_id", "request_id", "day", "weight")
  SELECT p_req."organization_id", p_req."id", w."day", w."weight"
  FROM "leave_day_weights"(p_req."organization_id", p_emp."id", p_req."start_day", p_req."end_day", p_req."start_half", p_req."end_half") w;
  PERFORM "leave_cancel_shifts"(p_req."id");
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- L4: the year days given back are written into. A year is closed when it is before last year (the close only ever
-- handles last year), or it is last year and the close has already run for this employee and type (an EXPIRED row).
-- Days given back into a closed year could never be used or carried over; they go into the current year instead.
-- Before the close has run they stay in last year, and the close then expires or carries them as usual. Callers
-- hold leave_lock_employee, the lock the close takes.
CREATE FUNCTION "leave_credit_year"(p_org UUID, p_employee UUID, p_type UUID, p_year INTEGER) RETURNS INTEGER AS $$
DECLARE
  v_cur INTEGER := extract(year FROM (clock_timestamp() AT TIME ZONE "att_org_timezone"(p_org))::date)::INTEGER;
BEGIN
  IF p_year < v_cur - 1
     OR (p_year = v_cur - 1 AND EXISTS (SELECT 1 FROM "leave_ledger" l WHERE l."organization_id" = p_org AND l."employee_id" = p_employee
                                         AND l."leave_type_id" = p_type AND l."year" = p_year AND l."kind" = 'EXPIRED')) THEN
    RETURN v_cur;
  END IF;
  RETURN p_year;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_cancel_leave"(p_request UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_hr BOOLEAN := "app_staff_role"() IS NOT NULL AND "app_has_permission"('leave:approve');
  v_org UUID;
  v_employee UUID;
  v_emp "employees";
  v_req "leave_requests";
  v_today DATE;
  v_past NUMERIC := 0;
  v_back NUMERIC;
BEGIN
  IF NOT v_hr THEN
    v_org := "leave_require"('self:leave_apply');
  ELSE
    v_org := "app_org_id"();
  END IF;
  IF v_reason IS NULL OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  SELECT q."employee_id" INTO v_employee FROM "leave_requests" q
  WHERE q."id" = p_request AND q."organization_id" = v_org AND (v_hr OR q."employee_id" = "app_my_employee_id"());
  IF v_employee IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_emp := "leave_lock_employee"(v_org, v_employee);
  SELECT q.* INTO v_req FROM "leave_requests" q WHERE q."id" = p_request FOR UPDATE;
  IF v_req."status" <> 'APPROVED' THEN
    RAISE EXCEPTION 'request_not_pending' USING ERRCODE = 'P0001';
  END IF;
  v_today := (clock_timestamp() AT TIME ZONE "att_org_timezone"(v_org))::date;
  IF NOT v_hr AND v_today >= v_req."start_day" THEN
    RAISE EXCEPTION 'leave_already_started' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM "leave_request_days" r WHERE r."request_id" = v_req."id") THEN
    -- The charge recorded at approval for today and later: later holiday or standard changes cannot move it.
    v_back := COALESCE((SELECT sum(r."weight") FROM "leave_request_days" r WHERE r."request_id" = v_req."id" AND r."day" >= v_today), 0);
  ELSE
    -- Approved before the per-day charges existed: recount the days already passed.
    IF v_today > v_req."start_day" THEN
      v_past := "leave_count_days"(v_org, v_emp."id", v_req."start_day", LEAST(v_today - 1, v_req."end_day"), v_req."start_half",
                                   v_req."end_day" <= v_today - 1 AND v_req."end_half");
    END IF;
    v_back := GREATEST(v_req."days" - v_past, 0);
  END IF;
  v_back := LEAST(v_back, v_req."days");
  UPDATE "leave_requests" SET "status" = 'CANCELLED', "cancelled_by_id" = "app_user_id"(), "cancelled_at" = clock_timestamp(),
         "cancel_reason" = v_reason, "updated_at" = clock_timestamp()
  WHERE "id" = v_req."id";
  IF v_back > 0 THEN
    INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "request_id", "reason", "created_by_id")
    -- BEGIN closed-year change (20261209000300_leave_batch_b)
    VALUES (v_org, v_emp."id", v_req."leave_type_id", "leave_credit_year"(v_org, v_emp."id", v_req."leave_type_id", extract(year FROM v_req."start_day")::INTEGER),
            'RESTORED', v_back, v_req."id", v_reason, "app_user_id"());
    -- END closed-year change
  END IF;
  -- The standard shifts this leave cancelled come back now (only days still to come within the rota's 14 days).
  IF v_req."end_day" >= v_today THEN
    -- BEGIN one-employee refill change (20261209000300_leave_batch_b)
    PERFORM "leave_refill_standard_shifts"(v_org, v_emp."id");
    -- END one-employee refill change
  END IF;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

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

CREATE OR REPLACE FUNCTION "app_adjust_leave"(p_employee UUID, p_type UUID, p_year INTEGER, p_days NUMERIC, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "leave_require"('leave:manage');
  v_emp "employees" := "leave_lock_employee"(v_org, p_employee);
  v_type "leave_types" := "leave_type_of"(v_org, p_type);
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_year INTEGER; -- closed-year change (20261209000300_leave_batch_b)
BEGIN
  -- BEGIN own-balance change (20261207020000_leave_own_balance_and_year_close_lock)
  IF v_emp."id" = "app_my_employee_id"() AND "leave_other_manager_exists"(v_org) THEN
    RAISE EXCEPTION 'own_balance' USING ERRCODE = 'P0001';
  END IF;
  -- END own-balance change
  IF v_reason IS NULL OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  IF NOT v_type."paid" THEN
    RAISE EXCEPTION 'leave_type_unpaid' USING ERRCODE = 'P0001';
  END IF;
  IF p_days IS NULL OR p_days = 0 OR p_days * 2 <> trunc(p_days * 2) OR abs(p_days) > 400 OR p_year IS NULL OR p_year NOT BETWEEN 2000 AND 2200 THEN
    RAISE EXCEPTION 'adjust_bad_days' USING ERRCODE = 'P0001';
  END IF;
  -- BEGIN closed-year change (20261209000300_leave_batch_b)
  -- A closed year cannot take days any more: the adjustment goes into the current year, and its reason says which year
  -- it was meant for.
  v_year := "leave_credit_year"(v_org, v_emp."id", v_type."id", p_year);
  IF v_year <> p_year THEN
    v_reason := left(v_reason, 480) || ' (for ' || p_year || ')';
  END IF;
  IF "leave_balance"(v_emp."id", v_type."id", v_year) + p_days < 0 THEN
    RAISE EXCEPTION 'adjust_negative_balance' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason", "created_by_id")
  VALUES (v_org, v_emp."id", v_type."id", v_year, 'ADJUSTMENT', p_days, v_reason, "app_user_id"());
  -- END closed-year change
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "leave_housekeeping_run"(p_today DATE) RETURNS INTEGER AS $$
DECLARE
  v_n INTEGER := 0;
  v_rows INTEGER;
  o RECORD;
  e RECORD;
  t RECORD;
  v_today DATE;
  v_year INTEGER;
  v_from INTEGER;
  v_days NUMERIC;
  m INTEGER;
  v_bal NUMERIC;
  v_carry NUMERIC;
BEGIN
  -- BEGIN date-limit change (20261209000300_leave_batch_b)
  -- No check here: app_leave_housekeeping checks the caller and the date, and only the owner can call this directly.
  -- END date-limit change
  FOR o IN SELECT org."id", org."timezone" FROM "organizations" org
           WHERE org."status" = 'ACTIVE' AND (EXISTS (SELECT 1 FROM "time_zone_names" z WHERE z."name" = org."timezone")
                OR EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z."name" = org."timezone")) LOOP
    v_today := COALESCE(p_today, (clock_timestamp() AT TIME ZONE o."timezone")::date);
    v_year := extract(year FROM v_today)::INTEGER;
    FOR t IN SELECT lt.* FROM "leave_types" lt WHERE lt."organization_id" = o."id" AND lt."is_active" AND lt."configured" AND lt."paid" LOOP
      FOR e IN SELECT emp.* FROM "employees" emp WHERE emp."organization_id" = o."id" AND emp."joined_on" <= v_today
                 AND (emp."status" = 'ACTIVE' OR emp."exited_on" >= make_date(v_year, 1, 1)) LOOP
        -- First counting month of this year: January, or the joining month (if joined by the 15th) or the next one.
        v_from := CASE WHEN e."joined_on" < make_date(v_year, 1, 1) THEN 1
                       WHEN extract(day FROM e."joined_on") <= 15 THEN extract(month FROM e."joined_on")::INTEGER
                       ELSE extract(month FROM e."joined_on")::INTEGER + 1 END;
        IF t."accrual" = 'YEARLY' AND t."days_per_year" > 0 AND e."status" = 'ACTIVE' AND v_from <= 12 THEN
          v_days := floor(t."days_per_year" * (13 - v_from) / 12 * 2) / 2;
          IF v_days > 0 THEN
            INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason")
            VALUES (o."id", e."id", t."id", v_year, 'GRANT', v_days, 'Yearly leave')
            ON CONFLICT DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_n := v_n + v_rows;
          END IF;
        ELSIF t."accrual" = 'MONTHLY' AND t."days_per_year" > 0 THEN
          FOR m IN v_from .. extract(month FROM v_today)::INTEGER LOOP
            CONTINUE WHEN e."exited_on" IS NOT NULL AND e."exited_on" < make_date(v_year, m, 15);
            -- Cumulative rounding to half days, so twelve months add up to exactly the yearly number.
            v_days := floor(t."days_per_year" * m / 12 * 2) / 2 - floor(t."days_per_year" * (m - 1) / 12 * 2) / 2;
            CONTINUE WHEN v_days <= 0;
            INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "month", "reason")
            VALUES (o."id", e."id", t."id", v_year, 'ACCRUAL', v_days, m, 'Monthly leave')
            ON CONFLICT DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_n := v_n + v_rows;
          END LOOP;
        END IF;
      END LOOP;
      -- Close the previous year from 1 February on (after the 31 days in which past leave can still be asked for).
      IF v_today >= make_date(v_year, 2, 1) THEN
        FOR e IN SELECT l."employee_id" AS id, sum(l."days") AS bal FROM "leave_ledger" l
                 WHERE l."organization_id" = o."id" AND l."leave_type_id" = t."id" AND l."year" = v_year - 1
                 GROUP BY l."employee_id" HAVING sum(l."days") > 0 LOOP
          -- BEGIN year-close lock change (20261207020000_leave_own_balance_and_year_close_lock)
          -- The same lock as leave_lock_employee: an approval, adjustment or cancellation in progress finishes first,
          -- and the balance is read again after it.
          PERFORM pg_advisory_xact_lock(hashtextextended('leave:' || o."id"::TEXT || ':' || e.id::TEXT, 0));
          v_bal := "leave_balance"(e.id, t."id", v_year - 1);
          CONTINUE WHEN v_bal <= 0;
          -- END year-close lock change
          -- Types with no accrual (comp-off, HR credits) never expire by themselves: the whole balance moves on.
          v_carry := CASE WHEN t."accrual" = 'NONE' THEN v_bal ELSE LEAST(v_bal, t."carry_over_max") END;
          INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason")
          VALUES (o."id", e.id, t."id", v_year - 1, 'EXPIRED', -v_bal, 'Year closed')
          ON CONFLICT DO NOTHING;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          v_n := v_n + v_rows;
          IF v_rows > 0 AND v_carry > 0 THEN
            INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason")
            VALUES (o."id", e.id, t."id", v_year, 'CARRY_OVER', v_carry, 'Carried over from ' || (v_year - 1))
            ON CONFLICT DO NOTHING;
            GET DIAGNOSTICS v_rows = ROW_COUNT;
            v_n := v_n + v_rows;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;
  RETURN v_n;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_leave_housekeeping"(p_today DATE DEFAULT NULL) RETURNS INTEGER AS $$
BEGIN
  -- The maintenance account only. A test date may be at most a day ahead (time zones) and at most 3 days back: an older
  -- date would write permanent ledger rows (grants, accruals, a year close) for a day long gone. The daily job passes
  -- no date. The owner can still run leave_housekeeping_run(date) by hand.
  IF "app_mode"() IS DISTINCT FROM 'maintenance'
     OR (p_today IS NOT NULL AND (p_today > (clock_timestamp() AT TIME ZONE 'UTC')::date + 1
                                  OR p_today < (clock_timestamp() AT TIME ZONE 'UTC')::date - 3)) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN "leave_housekeeping_run"(p_today);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "leave_credit_year"(UUID, UUID, UUID, INTEGER), "leave_housekeeping_run"(DATE) FROM PUBLIC;

-- The one-organisation refill is no longer used.
DROP FUNCTION "leave_refill_standard_shifts"(UUID);

COMMIT;
