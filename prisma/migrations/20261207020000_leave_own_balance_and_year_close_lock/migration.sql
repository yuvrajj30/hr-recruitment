-- Milestone 7, WP1 findings L1 and L2 (docs/handover/2026-12-07-release-readiness.md).
--
-- L1. app_adjust_leave let a person with leave:manage add days to their own balance. Deciding and recording leave
--     already refuse one's own; adjusting now does too, unless nobody else in the organisation can adjust.
-- L2. The year close in app_leave_housekeeping read each balance without the per-employee leave lock, so an
--     approval or adjustment committed during the close was left behind in the closed year, or carried over twice.
--     It now takes the lock for each employee and reads the balance again under it.
--
-- Both functions are verbatim copies of their latest definitions (20261123000100_leave_functions and
-- 20261123000300_leave_review_fixes) with only the marked blocks changed; a test in tests/db/leave.test.ts checks it.
BEGIN;

-- Someone else in the organisation (an active member with an active account) can adjust leave balances.
CREATE FUNCTION "leave_other_manager_exists"(p_org UUID) RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM "organization_members" om
    JOIN "users" u ON u."id" = om."user_id"
    JOIN "organization_member_roles" omr ON omr."member_id" = om."id"
    JOIN "role_permissions" rp ON rp."role_id" = omr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id" AND p."key" = 'leave:manage'
    WHERE om."organization_id" = p_org AND om."status" = 'ACTIVE' AND u."status" = 'ACTIVE' AND om."user_id" <> "app_user_id"());
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "leave_other_manager_exists"(UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION "app_adjust_leave"(p_employee UUID, p_type UUID, p_year INTEGER, p_days NUMERIC, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "leave_require"('leave:manage');
  v_emp "employees" := "leave_lock_employee"(v_org, p_employee);
  v_type "leave_types" := "leave_type_of"(v_org, p_type);
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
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
  IF "leave_balance"(v_emp."id", v_type."id", p_year) + p_days < 0 THEN
    RAISE EXCEPTION 'adjust_negative_balance' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "leave_ledger" ("organization_id", "employee_id", "leave_type_id", "year", "kind", "days", "reason", "created_by_id")
  VALUES (v_org, v_emp."id", v_type."id", p_year, 'ADJUSTMENT', p_days, v_reason, "app_user_id"());
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_leave_housekeeping"(p_today DATE DEFAULT NULL) RETURNS INTEGER AS $$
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
  IF "app_mode"() IS DISTINCT FROM 'maintenance' OR (p_today IS NOT NULL AND p_today > (clock_timestamp() AT TIME ZONE 'UTC')::date + 1) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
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
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
