-- Form Builder, step 3: the two voucher permission keys (design section 6.5, decisions D1 and D3), the same lists as
-- src/lib/auth/roles.ts and prisma/seed.ts. voucher:approve (approve, reject or ask for changes) and voucher:pay (record
-- and correct payments) go to Super Admin and HR Manager. Nobody ever approves or pays their own voucher: that rule is in
-- the voucher functions, not in the role lists.
BEGIN;

INSERT INTO "permissions" ("id", "key", "module", "description") VALUES
  (gen_random_uuid(), 'voucher:approve', 'voucher', 'Approve, reject or ask for changes on vouchers'),
  (gen_random_uuid(), 'voucher:pay', 'voucher', 'Record and correct voucher payments')
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM "roles" r, "permissions" p
WHERE r."key" IN ('SUPER_ADMIN', 'HR_MANAGER') AND p."key" IN ('voucher:approve', 'voucher:pay')
ON CONFLICT DO NOTHING;

COMMIT;
