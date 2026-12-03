-- Form Builder, step 3 (CafeOS Milestone 6): enum values and types for vouchers (expense claims). Design:
-- docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.3 and 6.4; plan:
-- docs/superpowers/plans/2026-11-30-form-builder-step3-vouchers.md task 1. Enum values are added on their own, outside a
-- transaction; nothing in this migration uses them (design section 9).
ALTER TYPE "InternalSubmissionStatus" ADD VALUE IF NOT EXISTS 'PENDING_APPROVAL';
ALTER TYPE "InternalSubmissionStatus" ADD VALUE IF NOT EXISTS 'APPROVED';
ALTER TYPE "InternalSubmissionStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "InternalSubmissionStatus" ADD VALUE IF NOT EXISTS 'PAID';

ALTER TYPE "InternalEventKind" ADD VALUE IF NOT EXISTS 'APPROVED';
ALTER TYPE "InternalEventKind" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "InternalEventKind" ADD VALUE IF NOT EXISTS 'PAID';
ALTER TYPE "InternalEventKind" ADD VALUE IF NOT EXISTS 'PAYMENT_CORRECTED';

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VOUCHER_SUBMITTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VOUCHER_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VOUCHER_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VOUCHER_CHANGES_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'VOUCHER_PAID';

CREATE TYPE "VoucherPaymentKind" AS ENUM ('PAID', 'CORRECTION');
