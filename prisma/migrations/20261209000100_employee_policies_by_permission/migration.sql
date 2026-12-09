-- Release readiness A8: the HR policies on outlets, designations, employees and employee_assignments asked for role
-- names (app_is_hr()). They now ask for permission keys, like every later policy: employee:read to read,
-- employee:manage to add or change. SUPER_ADMIN and HR_MANAGER hold both keys and EMPLOYEE neither, so the result for
-- the three roles is the same as before. There is no DELETE policy: the app account has no DELETE right on these
-- tables (20261121000000), so deleting stays impossible. The employee's own-row policies are unchanged.
BEGIN;

-- Stop if a role that passed app_is_hr() would lose access (the keys come from the three-roles seed).
DO $$
BEGIN
  IF (SELECT count(*) FROM "role_permissions" rp JOIN "roles" r ON r."id" = rp."role_id" JOIN "permissions" p ON p."id" = rp."permission_id"
      WHERE r."key" IN ('SUPER_ADMIN', 'HR_MANAGER') AND p."key" IN ('employee:read', 'employee:manage')) <> 4 THEN
    RAISE EXCEPTION 'SUPER_ADMIN and HR_MANAGER must both hold employee:read and employee:manage before this migration';
  END IF;
END $$;

DROP POLICY "hr_same_org" ON "outlets";
CREATE POLICY "hr_reads" ON "outlets" FOR SELECT USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:read')));
CREATE POLICY "hr_adds" ON "outlets" FOR INSERT WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));
CREATE POLICY "hr_changes" ON "outlets" FOR UPDATE USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')))
  WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));

DROP POLICY "hr_same_org" ON "designations";
CREATE POLICY "hr_reads" ON "designations" FOR SELECT USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:read')));
CREATE POLICY "hr_adds" ON "designations" FOR INSERT WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));
CREATE POLICY "hr_changes" ON "designations" FOR UPDATE USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')))
  WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));

DROP POLICY "hr_same_org" ON "employees";
CREATE POLICY "hr_reads" ON "employees" FOR SELECT USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:read')));
CREATE POLICY "hr_adds" ON "employees" FOR INSERT WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));
CREATE POLICY "hr_changes" ON "employees" FOR UPDATE USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')))
  WITH CHECK ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:manage')));

-- The assignment history is written only by its trigger: reading is all the app does.
DROP POLICY "hr_same_org" ON "employee_assignments";
CREATE POLICY "hr_reads" ON "employee_assignments" FOR SELECT USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('employee:read')));

COMMIT;
