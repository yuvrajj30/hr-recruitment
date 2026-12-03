-- Form Builder, step 2 (CafeOS Milestone 6): enum values and types for outlet audits, supervision checks and general forms
-- (internal family). Design: docs/superpowers/specs/2026-11-28-form-builder-design.md section 6; plan:
-- docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 1. Enum values are added on their own,
-- outside a transaction; nothing in this migration uses them (design section 9).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IFORM_ASSIGNED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IFORM_SUBMITTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IFORM_CHANGES_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'IFORM_REVIEWED';

CREATE TYPE "InternalAssignmentStatus" AS ENUM ('OPEN', 'SUBMITTED', 'CANCELLED', 'FILLER_UNAVAILABLE');
CREATE TYPE "InternalSubmissionStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'CHANGES_REQUESTED', 'REVIEWED', 'CANCELLED');
CREATE TYPE "InternalEventKind" AS ENUM ('ASSIGNED', 'SUBMITTED', 'CHANGES_REQUESTED', 'REVIEWED', 'CANCELLED', 'REASSIGNED',
  'FILLER_UNAVAILABLE');
