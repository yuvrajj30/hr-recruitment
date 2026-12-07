-- Milestone 7, WP2 finding W1 (docs/handover/2026-12-07-release-readiness.md): invitation email ownership.
--
-- Until now the invitation link was shown to the person who made it. That person could open it themselves: learn
-- whether an address already has an account, and create an account for an address they do not control.
-- From now on the application emails the link to the invited address and shows it to nobody (src/lib/users/members.ts).
-- This migration is the database's half:
--
--   1. staff_invitations.delivery records how the link reached the person. EMAIL: emailed to the address, held by
--      nobody else. MANUAL: handed over by the person who made it. It cannot change once the row exists.
--   2. A MANUAL invitation proves nothing about the address, so it is for testing only: an open one cannot exist,
--      and none can be accepted, outside a database whose name ends in "_test" (app_is_test_database).
--   3. Every invitation made before this migration was handed over by its maker. They are all recorded as MANUAL
--      and the open ones are closed here; they have to be sent again, by email.
--   4. users.email_verified_at records when a person proved they control their address: set, once, when they accept
--      an EMAIL invitation, either by creating their account from it or by joining while signed in to the account
--      with that same address. Accounts that exist today have never proved it and stay empty.
--
-- The two acceptance functions are verbatim copies of their latest definitions
-- (20261206010000_invitation_sign_in_to_join) with two marked blocks added each; tests in
-- tests/db/invitation-email-ownership.test.ts check that nothing else changed.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. How the link reached the person
-- ---------------------------------------------------------------------------
CREATE TYPE "InvitationDelivery" AS ENUM ('EMAIL', 'MANUAL');

-- The default is the weaker value on purpose: a row that does not say how it was delivered is never treated as proof.
ALTER TABLE "staff_invitations" ADD COLUMN "delivery" "InvitationDelivery" NOT NULL DEFAULT 'MANUAL';

-- 3. Invitations made before links were emailed: closed. (No trigger on this table objects: the organisation guard
--    only acts for the application's account, and the daily limit only on INSERT.)
UPDATE "staff_invitations" SET "revoked_at" = now() WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL;

-- 4. Proof of the address, per account. The application's account is given no right to write this column: only
--    the two acceptance functions below set it.
ALTER TABLE "users" ADD COLUMN "email_verified_at" TIMESTAMPTZ(6);

-- ---------------------------------------------------------------------------
-- 2. MANUAL invitations are for test databases only
-- ---------------------------------------------------------------------------
-- The project's rule for a test database is its name (tests/global-setup.ts and scripts/dev-testdb.mjs refuse
-- anything else). The database decides this itself; nothing the application sends can change the answer.
CREATE FUNCTION "app_is_test_database"() RETURNS boolean AS $$
  SELECT right(current_database(), 5) = '_test';
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "app_is_test_database"() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_is_test_database"() TO hr_runtime;

CREATE FUNCTION "guard_invitation_delivery"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."delivery" IS DISTINCT FROM OLD."delivery" THEN
    RAISE EXCEPTION 'invitation_delivery_fixed' USING ERRCODE = 'P0001';
  END IF;
  IF NEW."delivery" = 'MANUAL' AND NEW."accepted_at" IS NULL AND NEW."revoked_at" IS NULL AND NOT "app_is_test_database"() THEN
    RAISE EXCEPTION 'invitation_manual_test_only' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "guard_invitation_delivery"() FROM PUBLIC;

CREATE TRIGGER "staff_invitations_delivery"
  BEFORE INSERT OR UPDATE ON "staff_invitations"
  FOR EACH ROW EXECUTE FUNCTION "guard_invitation_delivery"();

-- ---------------------------------------------------------------------------
-- 3. Accepting: MANUAL only on a test database; EMAIL proves the address
-- ---------------------------------------------------------------------------
-- Copied verbatim from 20261206010000_invitation_sign_in_to_join; only the two marked blocks differ. Grants are kept.
CREATE OR REPLACE FUNCTION "app_accept_invitation"(
  p_token_hash TEXT, p_name TEXT, p_password TEXT,
  p_session_token_hash TEXT, p_expires_at TIMESTAMPTZ, p_absolute_expires_at TIMESTAMPTZ, p_now TIMESTAMPTZ,
  p_ip TEXT, p_user_agent TEXT
) RETURNS TABLE ("user_id" UUID, "organization_id" UUID, "member_id" UUID, "role_key" TEXT, "new_account" BOOLEAN, "session_id" UUID) AS $$
DECLARE
  inv RECORD;
  v_user RECORD;
  v_user_id UUID;
  v_member_id UUID;
  v_session UUID;
  v_new BOOLEAN := false;
BEGIN
  IF p_session_token_hash IS NULL OR p_session_token_hash !~ '^[0-9a-f]{64}$' OR p_expires_at IS NULL OR p_absolute_expires_at IS NULL
     OR p_expires_at > p_absolute_expires_at OR p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  -- Lock the invitation row: a second, simultaneous acceptance waits here and then finds it used.
  SELECT i.* INTO inv FROM "staff_invitations" i
  JOIN "organizations" o ON o."id" = i."organization_id"
  WHERE i."token_hash" = p_token_hash AND o."status" = 'ACTIVE'
  FOR UPDATE OF i;
  IF NOT FOUND OR inv."accepted_at" IS NOT NULL OR inv."revoked_at" IS NOT NULL OR inv."expires_at" <= now()
     OR NOT "app_invitation_sender_ok"(inv."organization_id", inv."invited_by_id", inv."role_key") THEN
    RAISE EXCEPTION 'invitation_invalid' USING ERRCODE = 'P0001';
  END IF;
  -- BEGIN email-ownership change (20261207070000_invitation_email_ownership)
  -- A link that was handed over instead of emailed proves nothing about the address: test databases only.
  IF inv."delivery" = 'MANUAL' AND NOT "app_is_test_database"() THEN
    RAISE EXCEPTION 'invitation_invalid' USING ERRCODE = 'P0001';
  END IF;
  -- END email-ownership change

  SELECT u."id", u."status", u."password_hash" INTO v_user FROM "users" u WHERE u."email" = inv."email";
  IF FOUND THEN
    -- BEGIN sign-in-to-join change (20261206010000_invitation_sign_in_to_join)
    -- An existing account joins only after a normal sign-in (app_accept_invitation_as_me). It is refused here before
    -- any password is looked at, so this page can no longer be used to guess that account's password.
    RAISE EXCEPTION 'sign_in_required' USING ERRCODE = 'P0001';
    -- END sign-in-to-join change
  ELSE
    IF p_password IS NULL OR length(p_password) < 8 OR length(p_password) > 200 THEN
      RAISE EXCEPTION 'password_required' USING ERRCODE = 'P0001';
    END IF;
    IF p_name IS NULL OR length(btrim(p_name)) < 2 OR length(p_name) > 120 THEN
      RAISE EXCEPTION 'name_required' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO "users" ("id", "email", "name", "password_hash", "status", "updated_at")
    VALUES (gen_random_uuid(), inv."email", btrim(p_name), crypt(p_password, gen_salt('bf', 12)), 'ACTIVE', p_now)
    RETURNING "users"."id" INTO v_user_id;
    v_new := true;
  END IF;

  IF EXISTS (SELECT 1 FROM "organization_members" om WHERE om."organization_id" = inv."organization_id" AND om."user_id" = v_user_id) THEN
    RAISE EXCEPTION 'already_member' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO "organization_members" ("id", "organization_id", "user_id", "status", "invited_by_id", "joined_at", "updated_at")
  VALUES (gen_random_uuid(), inv."organization_id", v_user_id, 'ACTIVE', inv."invited_by_id", p_now, p_now)
  RETURNING "organization_members"."id" INTO v_member_id;

  INSERT INTO "organization_member_roles" ("member_id", "role_id")
  SELECT v_member_id, r."id" FROM "roles" r WHERE r."key" = inv."role_key";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role_missing' USING ERRCODE = 'P0001';
  END IF;

  UPDATE "staff_invitations" SET "accepted_at" = p_now, "accepted_user_id" = v_user_id WHERE "id" = inv."id";
  -- BEGIN email-ownership change (20261207070000_invitation_email_ownership)
  -- The link was emailed to this address and to nobody else, so holding it proves the person controls the address.
  IF inv."delivery" = 'EMAIL' THEN
    UPDATE "users" u SET "email_verified_at" = COALESCE(u."email_verified_at", p_now) WHERE u."id" = v_user_id;
  END IF;
  -- END email-ownership change

  INSERT INTO "sessions" ("id", "user_id", "active_organization_id", "token_hash", "expires_at", "absolute_expires_at",
                          "last_seen_at", "created_at", "ip_address", "user_agent")
  VALUES (gen_random_uuid(), v_user_id, inv."organization_id", p_session_token_hash, p_expires_at, p_absolute_expires_at, p_now, p_now, left(p_ip, 64), left(p_user_agent, 512))
  RETURNING "id" INTO v_session;
  UPDATE "users" u SET "last_login_at" = p_now WHERE u."id" = v_user_id;

  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "ip_address", "user_agent", "created_at")
  VALUES (gen_random_uuid(), inv."organization_id", v_user_id, 'invitation.accepted', 'staff_invitation', inv."id"::TEXT,
          jsonb_build_object('role', inv."role_key", 'newAccount', v_new, 'memberId', v_member_id), left(p_ip, 64), left(p_user_agent, 512), p_now);

  RETURN QUERY SELECT v_user_id, inv."organization_id", v_member_id, inv."role_key", v_new, v_session;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Copied verbatim from 20261206010000_invitation_sign_in_to_join; only the two marked blocks differ. Grants are kept.
CREATE OR REPLACE FUNCTION "app_accept_invitation_as_me"(p_token_hash TEXT, p_now TIMESTAMPTZ, p_ip TEXT, p_user_agent TEXT)
RETURNS TABLE ("organization_id" UUID, "member_id" UUID, "role_key" TEXT) AS $$
DECLARE
  v_me RECORD;
  inv RECORD;
  v_user RECORD;
  v_member_id UUID;
BEGIN
  IF p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  SELECT i."user_id", i."org_id", i."session_id" INTO v_me FROM "app_session_identity"() i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Lock the invitation row (the same lock and checks as the password path): a second, simultaneous acceptance
  -- waits here and then finds it used.
  SELECT i.* INTO inv FROM "staff_invitations" i
  JOIN "organizations" o ON o."id" = i."organization_id"
  WHERE i."token_hash" = p_token_hash AND o."status" = 'ACTIVE'
  FOR UPDATE OF i;
  IF NOT FOUND OR inv."accepted_at" IS NOT NULL OR inv."revoked_at" IS NOT NULL OR inv."expires_at" <= now()
     OR NOT "app_invitation_sender_ok"(inv."organization_id", inv."invited_by_id", inv."role_key") THEN
    RAISE EXCEPTION 'invitation_invalid' USING ERRCODE = 'P0001';
  END IF;
  -- BEGIN email-ownership change (20261207070000_invitation_email_ownership)
  -- A link that was handed over instead of emailed proves nothing about the address: test databases only.
  IF inv."delivery" = 'MANUAL' AND NOT "app_is_test_database"() THEN
    RAISE EXCEPTION 'invitation_invalid' USING ERRCODE = 'P0001';
  END IF;
  -- END email-ownership change

  SELECT u."email", u."status" INTO v_user FROM "users" u WHERE u."id" = v_me."user_id";
  IF NOT FOUND OR v_user."status" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'account_disabled' USING ERRCODE = 'P0001';
  END IF;
  IF lower(v_user."email") <> inv."email" THEN
    RAISE EXCEPTION 'wrong_account' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM "organization_members" om WHERE om."organization_id" = inv."organization_id" AND om."user_id" = v_me."user_id") THEN
    RAISE EXCEPTION 'already_member' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO "organization_members" ("id", "organization_id", "user_id", "status", "invited_by_id", "joined_at", "updated_at")
  VALUES (gen_random_uuid(), inv."organization_id", v_me."user_id", 'ACTIVE', inv."invited_by_id", p_now, p_now)
  RETURNING "organization_members"."id" INTO v_member_id;

  INSERT INTO "organization_member_roles" ("member_id", "role_id")
  SELECT v_member_id, r."id" FROM "roles" r WHERE r."key" = inv."role_key";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role_missing' USING ERRCODE = 'P0001';
  END IF;

  UPDATE "staff_invitations" SET "accepted_at" = p_now, "accepted_user_id" = v_me."user_id" WHERE "id" = inv."id";
  -- BEGIN email-ownership change (20261207070000_invitation_email_ownership)
  -- The link was emailed to this address and to nobody else, so holding it proves the person controls the address.
  IF inv."delivery" = 'EMAIL' THEN
    UPDATE "users" u SET "email_verified_at" = COALESCE(u."email_verified_at", p_now) WHERE u."id" = v_me."user_id";
  END IF;
  -- END email-ownership change

  -- The person's own session moves to the organisation they just joined.
  UPDATE "sessions" s SET "active_organization_id" = inv."organization_id"
  WHERE s."id" = v_me."session_id" AND s."revoked_at" IS NULL;

  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "ip_address", "user_agent", "created_at")
  VALUES (gen_random_uuid(), inv."organization_id", v_me."user_id", 'invitation.accepted', 'staff_invitation', inv."id"::TEXT,
          jsonb_build_object('role', inv."role_key", 'newAccount', false, 'signedIn', true, 'memberId', v_member_id), left(p_ip, 64), left(p_user_agent, 512), p_now),
         (gen_random_uuid(), inv."organization_id", v_me."user_id", 'auth.organization_switched', 'session', v_me."session_id"::TEXT,
          jsonb_build_object('fromOrganizationId', v_me."org_id"), left(p_ip, 64), left(p_user_agent, 512), p_now);

  RETURN QUERY SELECT inv."organization_id", v_member_id, inv."role_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
