-- Form Builder, step 1 of the milestone (CafeOS Milestone 6), part 1 of 2: new enum values only.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 4.1 and 4.2 (approved 28 Nov 2026).
-- PostgreSQL cannot use a value added with ADD VALUE in the same transaction, so these lines run on their own, outside
-- any BEGIN, and nothing in this migration uses them. Part 2 (20261128000100_form_builder_definitions) uses them.

-- Internal CafeOS purposes (the recruitment purposes stay as they are).
ALTER TYPE "FormPurpose" ADD VALUE IF NOT EXISTS 'OUTLET_AUDIT';
ALTER TYPE "FormPurpose" ADD VALUE IF NOT EXISTS 'SUPERVISION_CHECK';
ALTER TYPE "FormPurpose" ADD VALUE IF NOT EXISTS 'VOUCHER';
ALTER TYPE "FormPurpose" ADD VALUE IF NOT EXISTS 'GENERAL';

-- An amount in rupees (vouchers) and a heading or instruction with no answer.
ALTER TYPE "FieldType" ADD VALUE IF NOT EXISTS 'AMOUNT';
ALTER TYPE "FieldType" ADD VALUE IF NOT EXISTS 'SECTION';
