-- Invitation hardening (hand-over 2026-12-05 §4, owner decision 6 Dec 2026; plan docs/superpowers/plans/2026-12-06-invitation-hardening.md).
--
--   1. An existing account joins only after a normal sign-in: the invite page's password path refuses it
--      (app_accept_invitation, verbatim copy with one marked block), and a new function accepts for the
--      signed-in person (app_accept_invitation_as_me), who comes from the session, never from the application.
--   2. At most 5 invitation links per email per organisation in 24 hours (a trigger on staff_invitations).

-- ---------------------------------------------------------------------------
-- 1a. The password path: new accounts only
-- ---------------------------------------------------------------------------
-- Copied verbatim from 20261116010000_security_hardening; only the marked block differs. Grants are kept.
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

-- ---------------------------------------------------------------------------
-- 1b. Accepting as the signed-in person
-- ---------------------------------------------------------------------------
-- Who is accepting comes from the session (app_session_identity, set by staffDb). The invitation must be for that
-- account's own email. On success the person is a member with the invited role and their session moves to the
-- new organisation, all in one step.
CREATE FUNCTION "app_accept_invitation_as_me"(p_token_hash TEXT, p_now TIMESTAMPTZ, p_ip TEXT, p_user_agent TEXT)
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

REVOKE ALL ON FUNCTION "app_accept_invitation_as_me"(TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_accept_invitation_as_me"(TEXT, TIMESTAMPTZ, TEXT, TEXT) TO hr_runtime;

-- ---------------------------------------------------------------------------
-- 2. At most 5 links per email per organisation in 24 hours
-- ---------------------------------------------------------------------------
-- Every new link is a row (a resend revokes the old row and adds a new one), so counting rows created in the last
-- 24 hours by the database's own clock counts links, whatever happened to them since. Runs with the owner's rights so
-- the count includes rows the sender's row-level security hides (an HR Manager does not see HR Manager invitations).
-- One advisory lock per (organisation, email) makes two simultaneous sends count each other.
CREATE FUNCTION "guard_invitation_daily_limit"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('staff_invitation:' || NEW."organization_id"::TEXT || ':' || NEW."email", 0));
  IF (SELECT count(*) FROM "staff_invitations" i
      WHERE i."organization_id" = NEW."organization_id" AND i."email" = NEW."email"
        AND i."created_at" > now() - interval '24 hours') >= 5 THEN
    RAISE EXCEPTION 'invitation_limit' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "guard_invitation_daily_limit"() FROM PUBLIC;

CREATE TRIGGER "staff_invitations_daily_limit"
  BEFORE INSERT ON "staff_invitations"
  FOR EACH ROW EXECUTE FUNCTION "guard_invitation_daily_limit"();
