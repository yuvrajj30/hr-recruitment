-- Milestone 7, WP1 finding A2 (docs/handover/2026-12-07-release-readiness.md). Owner decision, 7 Dec 2026: block it.
--
-- Nobody could decide their own attendance correction request while someone else could, but the three direct HR
-- functions let a person who manages attendance add, change or void their OWN attendance, only marking the change as
-- a self-edit. They now refuse it (own_record) under the same rule: unless that person is the only one in the
-- organisation who manages attendance, in which case it is still allowed and still marked as a self-edit.
--
-- Each function is a verbatim copy of its definition in 20261122000100_attendance_records with one marked line
-- added after the employee lock; a test in tests/db/attendance.test.ts checks that nothing else changed.
BEGIN;

-- Refuses when the employee record is the caller's own and another active member with an active account manages
-- attendance (the same test as in app_decide_attendance_correction).
CREATE FUNCTION "att_refuse_own_edit"(p_org UUID, p_employee UUID) RETURNS void AS $$
BEGIN
  IF COALESCE(p_employee = "app_my_employee_id"(), false) AND EXISTS (
       SELECT 1 FROM "organization_members" om
       JOIN "users" u ON u."id" = om."user_id"
       JOIN "organization_member_roles" omr ON omr."member_id" = om."id"
       JOIN "role_permissions" rp ON rp."role_id" = omr."role_id"
       JOIN "permissions" p ON p."id" = rp."permission_id" AND p."key" = 'attendance:manage'
       WHERE om."organization_id" = p_org AND om."status" = 'ACTIVE' AND u."status" = 'ACTIVE' AND om."user_id" <> "app_user_id"()) THEN
    RAISE EXCEPTION 'own_record' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION "att_refuse_own_edit"(UUID, UUID) FROM PUBLIC;

CREATE OR REPLACE FUNCTION "app_hr_record_attendance"(p_employee UUID, p_outlet UUID, p_in TIMESTAMPTZ, p_out TIMESTAMPTZ, p_break INTEGER, p_reason TEXT) RETURNS UUID AS $$
DECLARE
  v_org UUID := "att_require_hr"();
  v_emp "employees";
  v_tz TEXT;
  v_shift "shifts";
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_id UUID;
BEGIN
  v_emp := "att_lock_employee"(v_org, p_employee);
  -- BEGIN own-record change (20261207030000_attendance_no_own_direct_edit)
  PERFORM "att_refuse_own_edit"(v_org, v_emp."id");
  -- END own-record change
  v_tz := "att_org_timezone"(v_org);
  IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'reason_too_long' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "att_check_period"(v_emp, v_tz, p_in, p_out, p_break);
  IF p_out IS NULL AND NOT "att_can_work_on"(v_emp, clock_timestamp(), v_tz) THEN
    RAISE EXCEPTION 'employee_not_active' USING ERRCODE = 'P0001';
  END IF;
  IF p_outlet IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "outlets" o WHERE o."id" = p_outlet AND o."organization_id" = v_org) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_shift := "att_match_shift"(v_org, v_emp."id", p_in);
  PERFORM "att_say"('HR_RECORDED', v_reason, NULL, COALESCE(v_emp."id" = "app_my_employee_id"(), false));
  BEGIN
    INSERT INTO "attendance_records" ("organization_id", "employee_id", "outlet_id", "shift_id", "clock_in_at", "clock_out_at", "status",
                                      "break_minutes", "in_source", "out_source")
    VALUES (v_org, v_emp."id", COALESCE(p_outlet, v_shift."outlet_id", v_emp."outlet_id"), v_shift."id", p_in, p_out,
            CASE WHEN p_out IS NULL THEN 'OPEN' ELSE 'CLOSED' END::"AttendanceStatus",
            p_break, 'HR', CASE WHEN p_out IS NULL THEN NULL ELSE 'HR' END::"AttendanceSource")
    RETURNING "id" INTO v_id;
  EXCEPTION WHEN exclusion_violation OR unique_violation THEN
    RAISE EXCEPTION 'attendance_overlap' USING ERRCODE = 'P0001';
  END;
  PERFORM "att_say"(NULL);
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_hr_correct_attendance"(p_record UUID, p_in TIMESTAMPTZ, p_out TIMESTAMPTZ, p_outlet UUID, p_set_break BOOLEAN, p_break INTEGER, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "att_require_hr"();
  v_employee UUID;
  v_emp "employees";
  v_rec "attendance_records";
  v_reason TEXT := btrim(COALESCE(p_reason, ''));
BEGIN
  IF char_length(v_reason) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  SELECT r."employee_id" INTO v_employee FROM "attendance_records" r WHERE r."id" = p_record AND r."organization_id" = v_org;
  IF v_employee IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_emp := "att_lock_employee"(v_org, v_employee);
  -- BEGIN own-record change (20261207030000_attendance_no_own_direct_edit)
  PERFORM "att_refuse_own_edit"(v_org, v_emp."id");
  -- END own-record change
  SELECT r.* INTO v_rec FROM "attendance_records" r WHERE r."id" = p_record AND r."organization_id" = v_org FOR UPDATE;
  PERFORM "att_apply_correction"(v_rec, v_emp, "att_org_timezone"(v_org), p_in, p_out, p_outlet, COALESCE(p_set_break, false), p_break,
                                 v_reason, NULL, COALESCE(v_emp."id" = "app_my_employee_id"(), false));
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION "app_hr_void_attendance"(p_record UUID, p_reason TEXT) RETURNS void AS $$
DECLARE
  v_org UUID := "att_require_hr"();
  v_employee UUID;
  v_emp "employees";
  v_reason TEXT := btrim(COALESCE(p_reason, ''));
BEGIN
  IF char_length(v_reason) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'P0001';
  END IF;
  SELECT r."employee_id" INTO v_employee FROM "attendance_records" r WHERE r."id" = p_record AND r."organization_id" = v_org;
  IF v_employee IS NULL THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_emp := "att_lock_employee"(v_org, v_employee);
  -- BEGIN own-record change (20261207030000_attendance_no_own_direct_edit)
  PERFORM "att_refuse_own_edit"(v_org, v_emp."id");
  -- END own-record change
  PERFORM 1 FROM "attendance_records" r WHERE r."id" = p_record FOR UPDATE;
  UPDATE "attendance_breaks" SET "ends_at" = GREATEST(clock_timestamp(), "starts_at" + INTERVAL '1 microsecond')
  WHERE "record_id" = p_record AND "ends_at" IS NULL;
  PERFORM "att_say"('VOIDED', v_reason, NULL, COALESCE(v_emp."id" = "app_my_employee_id"(), false));
  UPDATE "attendance_records" SET "status" = 'VOID' WHERE "id" = p_record;
  PERFORM "att_supersede_requests"(v_org, p_record);
  PERFORM "att_say"(NULL);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
