-- Invitation hardening, follow-up (review finding I1, owner decision 6 Dec 2026).
--
-- An existing account now joins an organisation only after a normal sign-in (20261206010000_invitation_sign_in_to_join).
-- Sign-in used to refuse an account with no active organisation, so a person whose only membership was deactivated
-- (or whose only organisation is suspended) could not accept a new invitation at all. Sign-in now also succeeds for
-- such an account while it holds a valid open invitation; the session starts with no organisation.
--
-- Copied verbatim from 20261116010000_security_hardening; only the marked block differs. Grants are kept.
CREATE OR REPLACE FUNCTION "app_sign_in"(
  p_email TEXT, p_password TEXT, p_token_hash TEXT, p_expires_at TIMESTAMPTZ, p_absolute_expires_at TIMESTAMPTZ,
  p_now TIMESTAMPTZ, p_ip TEXT, p_user_agent TEXT
) RETURNS TABLE ("session_id" UUID, "user_id" UUID, "email" TEXT, "name" TEXT,
                 "organization_id" UUID, "organization_name" TEXT, "organization_slug" TEXT) AS $$
DECLARE
  v_user RECORD;
  v_org RECORD;
  v_ok BOOLEAN;
  v_session UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_expires_at IS NULL OR p_absolute_expires_at IS NULL
     OR p_expires_at > p_absolute_expires_at OR p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  SELECT u."id", u."email", u."name", u."password_hash", u."status" INTO v_user FROM "users" u WHERE u."email" = lower(btrim(p_email));
  v_ok := "app_password_matches"(p_password, CASE WHEN v_user."status" = 'ACTIVE' THEN v_user."password_hash" END);
  IF NOT COALESCE(v_ok, false) THEN
    RAISE EXCEPTION 'invalid_credentials' USING ERRCODE = 'P0001';
  END IF;
  -- The oldest ACTIVE membership of an ACTIVE organisation becomes the session's organisation.
  SELECT o."id", o."name", o."slug" INTO v_org
  FROM "organization_members" om JOIN "organizations" o ON o."id" = om."organization_id"
  WHERE om."user_id" = v_user."id" AND om."status" = 'ACTIVE' AND o."status" = 'ACTIVE'
  ORDER BY om."created_at", om."id" LIMIT 1;
  -- BEGIN open-invitation change (20261206020000_sign_in_with_open_invitation)
  -- No active organisation: refused as before, unless this person holds a valid open invitation. Then the session
  -- starts with no organisation (it reaches nothing of any company) so that they can accept the invitation as
  -- themselves (app_accept_invitation_as_me). The password has already been checked above.
  IF NOT FOUND AND NOT EXISTS (
       SELECT 1 FROM "staff_invitations" i JOIN "organizations" o ON o."id" = i."organization_id"
       WHERE i."email" = lower(v_user."email") AND i."accepted_at" IS NULL AND i."revoked_at" IS NULL AND i."expires_at" > now()
         AND o."status" = 'ACTIVE' AND "app_invitation_sender_ok"(i."organization_id", i."invited_by_id", i."role_key")) THEN
    RAISE EXCEPTION 'invalid_credentials' USING ERRCODE = 'P0001';
  END IF;
  -- END open-invitation change

  INSERT INTO "sessions" ("id", "user_id", "active_organization_id", "token_hash", "expires_at", "absolute_expires_at",
                          "last_seen_at", "created_at", "ip_address", "user_agent")
  VALUES (gen_random_uuid(), v_user."id", v_org."id", p_token_hash, p_expires_at, p_absolute_expires_at, p_now, p_now, left(p_ip, 64), left(p_user_agent, 512))
  RETURNING "id" INTO v_session;
  UPDATE "users" u SET "last_login_at" = p_now WHERE u."id" = v_user."id";

  RETURN QUERY SELECT v_session, v_user."id", v_user."email", v_user."name", v_org."id", v_org."name", v_org."slug";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;
