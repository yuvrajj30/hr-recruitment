-- Milestone 7, WP3 finding B6 (docs/handover/2026-12-07-release-readiness.md).
--
-- The Users page showed users.last_login_at. That time belongs to the account, not to a company: for someone who
-- works in two organisations, each one's admin saw the time of a sign-in that may have been to the other.
--
-- The last sign-in is now also kept per membership (organization_members.last_sign_in_at) and the Users page shows
-- only that. It is written by the database itself, whenever a session starts in an organisation or is moved to
-- one, so every way in is covered without touching the sign-in functions: app_sign_in, app_accept_invitation
-- (both INSERT a session), app_accept_invitation_as_me and the organisation switch (both UPDATE it).
-- users.last_login_at stays as it is: a person still sees their own on "My details".
BEGIN;

ALTER TABLE "organization_members" ADD COLUMN "last_sign_in_at" TIMESTAMPTZ(6);

-- What is known already. Someone with exactly one membership can only have signed in to that organisation.
-- For someone with several the account's time cannot be assigned to any one of them, so theirs stay empty until
-- the next sign-in ("No sign-in recorded" on the page).
UPDATE "organization_members" om SET "last_sign_in_at" = u."last_login_at"
FROM "users" u
WHERE u."id" = om."user_id" AND u."last_login_at" IS NOT NULL
  AND (SELECT count(*) FROM "organization_members" x WHERE x."user_id" = om."user_id") = 1;

-- A new session carries the application's own time of the sign-in (created_at). A move to another organisation
-- carries no time of its own, so the database's clock is used.
CREATE FUNCTION "record_member_sign_in"() RETURNS trigger AS $$
BEGIN
  IF NEW."active_organization_id" IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."active_organization_id" IS NOT DISTINCT FROM OLD."active_organization_id" THEN
    RETURN NULL;
  END IF;
  UPDATE "organization_members" om
  SET "last_sign_in_at" = CASE WHEN TG_OP = 'INSERT' THEN NEW."created_at" ELSE now() END
  WHERE om."organization_id" = NEW."active_organization_id" AND om."user_id" = NEW."user_id";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "record_member_sign_in"() FROM PUBLIC;

CREATE TRIGGER "sessions_record_member_sign_in"
  AFTER INSERT OR UPDATE OF "active_organization_id" ON "sessions"
  FOR EACH ROW
  EXECUTE FUNCTION "record_member_sign_in"();

-- The application's account may change a membership (status, through the user-management policies) but never
-- this time: only the trigger above writes it, as the owner. It cannot INSERT memberships at all.
CREATE FUNCTION "guard_member_last_sign_in"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'the last sign-in is recorded by the database only' USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "guard_member_last_sign_in"() FROM PUBLIC;

CREATE TRIGGER "organization_members_guard_last_sign_in"
  BEFORE UPDATE ON "organization_members"
  FOR EACH ROW WHEN (current_user = 'hr_runtime' AND NEW."last_sign_in_at" IS DISTINCT FROM OLD."last_sign_in_at")
  EXECUTE FUNCTION "guard_member_last_sign_in"();

COMMIT;
