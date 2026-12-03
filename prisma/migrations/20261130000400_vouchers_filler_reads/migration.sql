-- Form Builder, step 3 (CafeOS Milestone 6): staff may read the voucher forms they can start. The step 2 policies
-- "fillers_read" (20261129000500_internal_forms_filler_reads) left vouchers out until this step, so an employee could not
-- see the Petty cash form in My forms. They are recreated identically, without that exclusion. Everything else stays: own
-- organisation, internal family only, published STAFF_STARTS forms plus the forms the person already has work on;
-- form_fields (the builder's working copy) stays HR-only.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.2 and 6.5;
-- plan: docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md task 5.
BEGIN;

DROP POLICY "fillers_read" ON "form_templates";
CREATE POLICY "fillers_read" ON "form_templates" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form')) AND "family" = 'INTERNAL'
         AND (("status" = 'PUBLISHED' AND "starter" = 'STAFF_STARTS')
              OR EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."template_id" = "form_templates"."id")
              OR EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."template_id" = "form_templates"."id")));

DROP POLICY "fillers_read" ON "form_template_versions";
CREATE POLICY "fillers_read" ON "form_template_versions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form'))
         AND (EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."version_id" = "form_template_versions"."id")
              OR EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."version_id" = "form_template_versions"."id")
              OR EXISTS (SELECT 1 FROM "form_templates" t
                         WHERE t."current_version_id" = "form_template_versions"."id" AND t."family" = 'INTERNAL'
                           AND t."status" = 'PUBLISHED' AND t."starter" = 'STAFF_STARTS')));

COMMIT;
