-- Form Builder, step 2 (CafeOS Milestone 6): the people who fill in internal forms may read those forms' definitions.
-- Until now form_templates and form_template_versions were readable only with form:read (HR), so an employee could not
-- see the questions of the audit they were asked to fill in, or which forms they may start themselves.
-- A self:form holder now reads, in their own organisation and the internal family only:
--   - a template and its versions when they have an assignment or a submission on it (through the policies of those
--     tables, so exactly the work they can already see), and
--   - a published STAFF_STARTS template (not a voucher, until step 3) and its current version, so they can start one.
-- form_fields (the builder's working copy) stays HR-only. Nothing else changes; the app account still only reads.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.2 and 6.5;
-- plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 6.
BEGIN;

CREATE POLICY "fillers_read" ON "form_templates" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form')) AND "family" = 'INTERNAL'
         AND (("status" = 'PUBLISHED' AND "starter" = 'STAFF_STARTS' AND "purpose" <> 'VOUCHER')
              OR EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."template_id" = "form_templates"."id")
              OR EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."template_id" = "form_templates"."id")));

CREATE POLICY "fillers_read" ON "form_template_versions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('self:form'))
         AND (EXISTS (SELECT 1 FROM "internal_form_assignments" a WHERE a."version_id" = "form_template_versions"."id")
              OR EXISTS (SELECT 1 FROM "internal_form_submissions" s WHERE s."version_id" = "form_template_versions"."id")
              OR EXISTS (SELECT 1 FROM "form_templates" t
                         WHERE t."current_version_id" = "form_template_versions"."id" AND t."family" = 'INTERNAL'
                           AND t."status" = 'PUBLISHED' AND t."starter" = 'STAFF_STARTS' AND t."purpose" <> 'VOUCHER')));

COMMIT;
