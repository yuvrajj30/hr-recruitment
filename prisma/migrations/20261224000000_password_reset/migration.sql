-- Forgot password: a one-time link, emailed to the account's own address.
--
-- The person is not signed in, so there is no session for row-level security to check. As for invitations, three
-- narrow functions do this one job, and the app's account cannot touch the table itself. Only the SHA-256 fingerprint
-- of the link is stored.
--
--   app_password_reset_request   Makes a link for an ACTIVE account with an active workspace (the accounts that can
--                                sign in), and returns where to send it. For any other email, or past the limits, it
--                                returns nothing, and the app answers the person the same way either way.
--                                Limits: while a link made in the last 10 minutes still works, no new one is made (the
--                                person already has it); at most 5 per account and 10 per network address (an IPv6
--                                address counts as its /64, as for sign-in) in one hour. A new link does NOT stop the
--                                older ones: someone else asking for this account's links could otherwise keep
--                                cancelling the one the person is about to use. Using any link closes them all.
--   app_password_reset_lookup    Whether a link still works, and for which address (the page shows it).
--   app_password_reset_complete  In ONE locked step: re-checks the link, stores the new password (bcrypt, as everywhere),
--                                closes every link of that account, ends ALL its sessions and writes the audit record.
--                                A link works once, even when it is used twice at the same moment.
--
-- delivery says how the link reached the person, as for invitations (20261207070000_invitation_email_ownership):
-- EMAIL proves the person controls the address, so the account's email_verified_at is set when the link is used.
-- MANUAL (the test site prints the link on its own computer's screen instead) proves nothing, and is refused outside a
-- database whose name ends in "_test".
BEGIN;

CREATE TABLE "password_resets" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "token_hash" TEXT NOT NULL,
  "delivery" "InvitationDelivery" NOT NULL,
  "requested_ip" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "used_at" TIMESTAMPTZ(6),
  "closed_at" TIMESTAMPTZ(6),
  CONSTRAINT "password_resets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "password_resets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "password_resets_token_hash_shape" CHECK ("token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "password_resets_expiry" CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '1 hour')
);
CREATE UNIQUE INDEX "password_resets_token_hash_key" ON "password_resets"("token_hash");
CREATE INDEX "password_resets_user_id_created_at_idx" ON "password_resets"("user_id", "created_at");
CREATE INDEX "password_resets_requested_ip_created_at_idx" ON "password_resets"("requested_ip", "created_at");

-- Nobody but these functions: row-level security on with no policy, and no rights for the app's account (the default
-- privileges would otherwise give it full access to a new table).
ALTER TABLE "password_resets" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "password_resets" FROM hr_runtime;

CREATE FUNCTION "app_password_reset_request"(
  p_email TEXT, p_token_hash TEXT, p_delivery TEXT, p_now TIMESTAMPTZ, p_ip TEXT
) RETURNS TABLE ("email" TEXT, "name" TEXT) AS $$
DECLARE
  v_user RECORD;
  v_ip TEXT := left(p_ip, 64);
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_now IS NULL OR p_delivery NOT IN ('EMAIL', 'MANUAL') THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  IF p_delivery = 'MANUAL' AND NOT "app_is_test_database"() THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  -- Rows hold a network address: none is kept longer than a day (the limits above look back one hour).
  DELETE FROM "password_resets" r WHERE r."created_at" < p_now - interval '1 day';

  -- Only accounts that can sign in (as in app_sign_in): ACTIVE, with an active membership of an active organisation.
  -- Locked, so two requests at the same moment are counted one after the other.
  SELECT u."id", u."email", u."name" INTO v_user FROM "users" u
  WHERE u."email" = lower(btrim(p_email)) AND u."status" = 'ACTIVE'
    AND EXISTS (SELECT 1 FROM "organization_members" om JOIN "organizations" o ON o."id" = om."organization_id"
                WHERE om."user_id" = u."id" AND om."status" = 'ACTIVE' AND o."status" = 'ACTIVE')
  FOR UPDATE OF u;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "password_resets" r WHERE r."user_id" = v_user."id" AND r."created_at" > p_now - interval '10 minutes'
             AND r."used_at" IS NULL AND r."closed_at" IS NULL AND r."expires_at" > p_now) THEN
    RETURN;
  END IF;
  IF (SELECT count(*) FROM "password_resets" r WHERE r."user_id" = v_user."id" AND r."created_at" > p_now - interval '1 hour') >= 5 THEN
    RETURN;
  END IF;
  IF v_ip IS NOT NULL AND (SELECT count(*) FROM "password_resets" r WHERE r."requested_ip" = v_ip AND r."created_at" > p_now - interval '1 hour') >= 10 THEN
    RETURN;
  END IF;

  INSERT INTO "password_resets" ("user_id", "token_hash", "delivery", "requested_ip", "created_at", "expires_at")
  VALUES (v_user."id", p_token_hash, p_delivery::"InvitationDelivery", v_ip, p_now, p_now + interval '30 minutes');

  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "ip_address", "created_at")
  VALUES (gen_random_uuid(), NULL, v_user."id", 'auth.password_reset_requested', 'user', v_user."id"::TEXT,
          jsonb_build_object('delivery', p_delivery), v_ip, p_now);

  RETURN QUERY SELECT v_user."email"::TEXT, v_user."name"::TEXT;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_password_reset_lookup"(p_token_hash TEXT) RETURNS TABLE ("email" TEXT) AS $$
  SELECT u."email"::TEXT FROM "password_resets" r JOIN "users" u ON u."id" = r."user_id"
  WHERE r."token_hash" = p_token_hash AND r."used_at" IS NULL AND r."closed_at" IS NULL AND r."expires_at" > now()
    AND u."status" = 'ACTIVE' AND (r."delivery" = 'EMAIL' OR "app_is_test_database"());
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_password_reset_complete"(
  p_token_hash TEXT, p_password TEXT, p_now TIMESTAMPTZ, p_ip TEXT, p_user_agent TEXT
) RETURNS TABLE ("email" TEXT, "sessions_ended" INT) AS $$
DECLARE
  v_owner UUID;
  v_reset RECORD;
  v_user RECORD;
  v_ended INT;
BEGIN
  IF p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = 'P0001';
  END IF;
  -- Locks in the same order as app_password_reset_request (the account, then its links), so the two never deadlock.
  -- A second, simultaneous use of the same link waits on the account and then finds the link used.
  SELECT r."user_id" INTO v_owner FROM "password_resets" r WHERE r."token_hash" = p_token_hash;
  SELECT u."id", u."email" INTO v_user FROM "users" u WHERE u."id" = v_owner AND u."status" = 'ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reset_invalid' USING ERRCODE = 'P0001';
  END IF;
  SELECT r.* INTO v_reset FROM "password_resets" r WHERE r."token_hash" = p_token_hash FOR UPDATE;
  IF NOT FOUND OR v_reset."user_id" <> v_user."id" OR v_reset."used_at" IS NOT NULL OR v_reset."closed_at" IS NOT NULL
     OR v_reset."expires_at" <= now() OR (v_reset."delivery" = 'MANUAL' AND NOT "app_is_test_database"()) THEN
    RAISE EXCEPTION 'reset_invalid' USING ERRCODE = 'P0001';
  END IF;
  -- The strength rules are checked by the application first; this is the last guard.
  IF p_password IS NULL OR length(p_password) < 8 OR length(p_password) > 200 THEN
    RAISE EXCEPTION 'password_required' USING ERRCODE = 'P0001';
  END IF;

  UPDATE "users" u SET "password_hash" = crypt(p_password, gen_salt('bf', 12)), "updated_at" = p_now,
         "email_verified_at" = CASE WHEN v_reset."delivery" = 'EMAIL' THEN COALESCE(u."email_verified_at", p_now) ELSE u."email_verified_at" END
  WHERE u."id" = v_user."id";
  UPDATE "password_resets" r SET "used_at" = p_now WHERE r."id" = v_reset."id";
  UPDATE "password_resets" r SET "closed_at" = p_now WHERE r."user_id" = v_user."id" AND r."used_at" IS NULL AND r."closed_at" IS NULL;
  UPDATE "sessions" s SET "revoked_at" = p_now, "revoked_reason" = 'password_reset' WHERE s."user_id" = v_user."id" AND s."revoked_at" IS NULL;
  GET DIAGNOSTICS v_ended = ROW_COUNT;

  INSERT INTO "audit_logs" ("id", "organization_id", "actor_user_id", "action", "entity_type", "entity_id", "metadata", "ip_address", "user_agent", "created_at")
  VALUES (gen_random_uuid(), NULL, v_user."id", 'auth.password_reset_completed', 'user', v_user."id"::TEXT,
          jsonb_build_object('delivery', v_reset."delivery", 'sessionsEnded', v_ended), left(p_ip, 64), left(p_user_agent, 512), p_now);

  RETURN QUERY SELECT v_user."email"::TEXT, v_ended;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "app_password_reset_request"(TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_password_reset_lookup"(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_password_reset_complete"(TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_password_reset_request"(TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO hr_runtime;
GRANT EXECUTE ON FUNCTION "app_password_reset_lookup"(TEXT) TO hr_runtime;
GRANT EXECUTE ON FUNCTION "app_password_reset_complete"(TEXT, TEXT, TIMESTAMPTZ, TEXT, TEXT) TO hr_runtime;

COMMIT;
