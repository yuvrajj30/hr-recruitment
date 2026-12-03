-- Form Builder, step 2: the two new permission keys (design section 6.5), the same lists as src/lib/auth/roles.ts and
-- prisma/seed.ts. form:review (Super Admin, HR Manager): assign, review and cancel internal forms and see all of them.
-- self:form (all three roles): fill in my own forms. form:assign keeps its recruitment meaning.
BEGIN;

INSERT INTO "permissions" ("id", "key", "module", "description") VALUES
  (gen_random_uuid(), 'form:review', 'form', 'Assign, review and cancel internal forms'),
  (gen_random_uuid(), 'self:form', 'self', 'Fill in my forms')
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM "roles" r, "permissions" p
WHERE (r."key" IN ('SUPER_ADMIN', 'HR_MANAGER') AND p."key" = 'form:review')
   OR (r."key" IN ('SUPER_ADMIN', 'HR_MANAGER', 'EMPLOYEE') AND p."key" = 'self:form')
ON CONFLICT DO NOTHING;

COMMIT;
