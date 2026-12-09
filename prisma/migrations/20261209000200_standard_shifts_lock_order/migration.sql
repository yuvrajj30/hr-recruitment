-- Release readiness A3 and L7.
-- A3: an employee's exit (employee row, then their shifts) and the rota fill (shifts, then each employee) locked in
-- opposite order, so one could be aborted as a deadlock, and the daily job then failed for every organisation. The
-- fill now takes the employees first, in id order, then the shifts; the daily job also retries an organisation after
-- a deadlock instead of failing the run.
-- L7: cancelling leave refilled the whole organisation's rota inside the request; it now fills that employee only.
-- att_sync_standard_shifts gains an employee filter (NULL = whole organisation); the two-argument form stays and fills
-- the whole organisation. Bodies are the applied ones (20261123000100, 20261122000400, 20261123000500) plus the
-- marked changes.
BEGIN;

CREATE FUNCTION "att_sync_standard_shifts"(p_org UUID, p_days INTEGER, p_employee UUID) RETURNS INTEGER AS $$
DECLARE
  v_tz TEXT := "att_org_timezone"(p_org);
  v_now TIMESTAMPTZ := clock_timestamp();
  v_today DATE := (clock_timestamp() AT TIME ZONE "att_org_timezone"(p_org))::date;
  v_created INTEGER := 0;
  r RECORD;
  v_day DATE;
  v_from TIMESTAMPTZ;
  v_to TIMESTAMPTZ;
BEGIN
  IF "app_user_id"() IS NOT NULL OR p_days IS NULL OR p_days < 1 OR p_days > 31 THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('standard-shifts:' || p_org::TEXT, 0));
  -- BEGIN lock order change (20261209000200_standard_shifts_lock_order)
  -- The employees first, in a fixed order, then their shifts: the order an employee's exit and the leave functions
  -- use (employee row, then shift rows). An exit in progress is waited for, instead of a deadlock.
  PERFORM 1 FROM "employees" e
  WHERE e."organization_id" = p_org AND (p_employee IS NULL OR e."id" = p_employee)
    AND EXISTS (SELECT 1 FROM "shifts" s WHERE s."employee_id" = e."id" AND s."organization_id" = p_org AND s."source" = 'STANDARD'
                AND NOT s."edited" AND s."status" = 'PLANNED' AND s."starts_at" > v_now)
  ORDER BY e."id"
  FOR SHARE;
  -- END lock order change

  -- a) Generated shifts nobody has touched, still to come: follow the current standard, or are cancelled.
  --    Rows someone is editing right now are skipped (they are about to become "changed").
  FOR r IN
    SELECT s.*, p."standard_shift" AS want_shift, p."work_days", e."status" AS emp_status, e."exited_on", o AS outlet
    FROM "shifts" s
    JOIN "employees" e ON e."id" = s."employee_id"
    LEFT JOIN "employee_shift_patterns" p ON p."employee_id" = s."employee_id"
    LEFT JOIN "outlets" o ON o."id" = e."outlet_id" AND o."is_active"
    WHERE s."organization_id" = p_org AND s."source" = 'STANDARD' AND NOT s."edited" AND s."status" = 'PLANNED' AND s."starts_at" > v_now
      AND (p_employee IS NULL OR s."employee_id" = p_employee) -- employee filter (20261209000200_standard_shifts_lock_order)
    FOR UPDATE OF s SKIP LOCKED
  LOOP
    v_day := r."standard_day";
    v_from := NULL;
    v_to := NULL;
    IF r.want_shift IS NOT NULL AND (r.outlet)."id" IS NOT NULL AND extract(isodow FROM v_day)::SMALLINT = ANY (r."work_days")
       AND (r.emp_status = 'ACTIVE' OR (r.emp_status = 'EXITED' AND r."exited_on" IS NOT NULL AND v_day <= r."exited_on")) THEN
      SELECT x.starts_at, x.ends_at INTO v_from, v_to FROM "att_standard_period"(r.outlet, r.want_shift, v_day, v_tz) x;
    END IF;
    BEGIN
      IF v_from IS NULL OR v_from <= v_now THEN
        UPDATE "shifts" SET "status" = 'CANCELLED', "cancel_reason" = 'No longer in the standard rota'
        WHERE "id" = r."id" AND "source" = 'STANDARD' AND NOT "edited" AND "status" = 'PLANNED';
      ELSIF v_from IS DISTINCT FROM r."starts_at" OR v_to IS DISTINCT FROM r."ends_at" OR (r.outlet)."id" IS DISTINCT FROM r."outlet_id"
            OR (r.outlet)."shift_break_minutes" IS DISTINCT FROM r."break_minutes" OR r.want_shift IS DISTINCT FROM r."standard_shift" THEN
        UPDATE "shifts" SET "starts_at" = v_from, "ends_at" = v_to, "outlet_id" = (r.outlet)."id",
               "break_minutes" = LEAST((r.outlet)."shift_break_minutes", GREATEST(0, (extract(epoch FROM v_to - v_from) / 60)::INTEGER - 1)),
               "standard_shift" = r.want_shift
        WHERE "id" = r."id" AND "source" = 'STANDARD' AND NOT "edited" AND "status" = 'PLANNED';
      END IF;
    EXCEPTION WHEN exclusion_violation OR check_violation OR raise_exception THEN
      NULL; -- leave it as it is (HR sees it on the rota)
    END;
  END LOOP;

  -- b) Days with no shift yet (a standard shift the system cancelled does not count): add one. The shifts guard
  --    re-checks this under a per-person-and-day lock (standard_day_taken).
  FOR r IN
    SELECT e."id" AS employee_id, e."joined_on", e."status" AS emp_status, e."exited_on", p."standard_shift", p."work_days", o AS outlet
    FROM "employee_shift_patterns" p
    JOIN "employees" e ON e."id" = p."employee_id" AND e."organization_id" = p_org
      AND (e."status" = 'ACTIVE' OR (e."status" = 'EXITED' AND e."exited_on" IS NOT NULL AND e."exited_on" >= v_today))
    JOIN "outlets" o ON o."id" = e."outlet_id" AND o."organization_id" = p_org AND o."is_active" AND o."opening_time" IS NOT NULL
    WHERE p."organization_id" = p_org AND (p_employee IS NULL OR p."employee_id" = p_employee) -- employee filter (20261209000200_standard_shifts_lock_order)
  LOOP
    FOR i IN 0 .. p_days - 1 LOOP
      v_day := v_today + i;
      CONTINUE WHEN v_day < r."joined_on" OR NOT (extract(isodow FROM v_day)::SMALLINT = ANY (r."work_days"));
      CONTINUE WHEN r.emp_status = 'EXITED' AND v_day > r."exited_on";
      CONTINUE WHEN "leave_on_full_leave"(r.employee_id, v_day); -- on approved leave that day
      CONTINUE WHEN EXISTS (SELECT 1 FROM "shifts" s WHERE s."employee_id" = r.employee_id
                              AND (s."standard_day" = v_day OR (s."starts_at" AT TIME ZONE v_tz)::date = v_day)
                              AND NOT (s."status" = 'CANCELLED' AND s."source" = 'STANDARD' AND NOT s."edited"));
      SELECT x.starts_at, x.ends_at INTO v_from, v_to FROM "att_standard_period"(r.outlet, r."standard_shift", v_day, v_tz) x;
      CONTINUE WHEN v_from IS NULL OR v_from <= v_now;
      BEGIN
        INSERT INTO "shifts" ("organization_id", "employee_id", "outlet_id", "starts_at", "ends_at", "break_minutes", "source", "standard_shift", "standard_day")
        VALUES (p_org, r.employee_id, (r.outlet)."id", v_from, v_to,
                LEAST((r.outlet)."shift_break_minutes", GREATEST(0, (extract(epoch FROM v_to - v_from) / 60)::INTEGER - 1)), 'STANDARD', r."standard_shift", v_day);
        v_created := v_created + 1;
      EXCEPTION WHEN exclusion_violation OR check_violation OR raise_exception THEN
        NULL; -- the day is taken, overlaps a shift HR planned by hand, or the employee cannot work that day
      END;
    END LOOP;
  END LOOP;
  RETURN v_created;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The two-argument form: the whole organisation (app_apply_standard_shifts and the daily job call it).
CREATE OR REPLACE FUNCTION "att_sync_standard_shifts"(p_org UUID, p_days INTEGER) RETURNS INTEGER AS $$
  SELECT "att_sync_standard_shifts"(p_org, p_days, NULL::UUID);
$$ LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_generate_standard_shifts"(p_days INTEGER) RETURNS INTEGER AS $$
DECLARE
  v_total INTEGER := 0;
  v_org UUID;
  v_try INTEGER;
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'maintenance' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOR v_org IN SELECT DISTINCT p."organization_id" FROM "employee_shift_patterns" p JOIN "organizations" o ON o."id" = p."organization_id" AND o."status" = 'ACTIVE' LOOP
    -- BEGIN retry change (20261209000200_standard_shifts_lock_order)
    -- A deadlock with someone's change at the same moment costs this organisation one more try (at most 3), not the
    -- whole run: the failed try is rolled back with its locks, and the other organisations still run.
    FOR v_try IN 1 .. 3 LOOP
      BEGIN
        v_total := v_total + "att_sync_standard_shifts"(v_org, p_days);
        EXIT;
      EXCEPTION
        WHEN raise_exception THEN
          EXIT; -- e.g. an organisation whose time zone is not set correctly: the others still run
        WHEN deadlock_detected OR lock_not_available THEN
          IF v_try = 3 THEN
            RAISE WARNING 'standard shifts: an organisation was skipped after 3 deadlocks; the next run fills it';
          ELSE
            PERFORM pg_sleep(0.2 * v_try);
          END IF;
      END;
    END LOOP;
    -- END retry change
  END LOOP;
  RETURN v_total;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "leave_refill_standard_shifts"(p_org UUID, p_employee UUID) RETURNS INTEGER AS $$
DECLARE
  v_token TEXT := current_setting('app.session_token', true);
  v_n INTEGER;
BEGIN
  PERFORM set_config('app.session_token', '', true);
  v_n := "att_sync_standard_shifts"(p_org, 14, p_employee);
  PERFORM set_config('app.session_token', COALESCE(v_token, ''), true);
  RETURN v_n;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- Nobody but the definer functions may call these: they trust the organisation id they are given.
REVOKE ALL ON FUNCTION "att_sync_standard_shifts"(UUID, INTEGER, UUID), "att_sync_standard_shifts"(UUID, INTEGER),
  "leave_refill_standard_shifts"(UUID, UUID) FROM PUBLIC;

COMMIT;
