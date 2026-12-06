-- Milestone 7, WP1 finding A1, third part (review of 7 Dec 2026): the same check on five more tables.
--
-- The review of 20261207010000_own_organization_first found the same weakness elsewhere: SECURITY DEFINER BEFORE
-- triggers that read by the organisation the row names, or by none, before the row-level-security check runs:
--   interviews              guard_interview_changes, pin_interview_evaluation
--   interview_participants  guard_interview_participants (also locked the named interview)
--   hiring_decisions        guard_hiring_decisions
--   applications            guard_application_candidate_removed (no organisation filter: any candidate record)
--   staff_invitations       guard_invitation_daily_limit
-- The app's account, naming another organisation's ids, got a different refusal depending on what is true there.
-- No row could be read or written.
--
-- guard_own_organization (not security definer; see 20261207010000) now fires first on each of them. The names sort
-- before every existing BEFORE trigger on the table. Nothing writes these tables as the app's account outside a
-- staff session: the public careers form, invitation acceptance and candidate removal work inside definer functions,
-- where row-level security does not apply and the check does not either.
-- interview_participants: INSERT only. Its rows cannot be updated by the app, and a DELETE has no new row; a row
-- that can be deleted is already one the caller's own organisation shows them.
BEGIN;

CREATE TRIGGER "interviews_a_own_organization" BEFORE INSERT OR UPDATE ON "interviews"
  FOR EACH ROW EXECUTE FUNCTION "guard_own_organization"();
CREATE TRIGGER "interview_participants_a_own_organization" BEFORE INSERT ON "interview_participants"
  FOR EACH ROW EXECUTE FUNCTION "guard_own_organization"();
CREATE TRIGGER "hiring_decisions_a_own_organization" BEFORE INSERT OR UPDATE ON "hiring_decisions"
  FOR EACH ROW EXECUTE FUNCTION "guard_own_organization"();
CREATE TRIGGER "applications_a_own_organization" BEFORE INSERT OR UPDATE ON "applications"
  FOR EACH ROW EXECUTE FUNCTION "guard_own_organization"();
CREATE TRIGGER "staff_invitations_a_own_organization" BEFORE INSERT OR UPDATE ON "staff_invitations"
  FOR EACH ROW EXECUTE FUNCTION "guard_own_organization"();

COMMIT;
