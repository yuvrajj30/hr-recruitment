-- Release readiness, WP6 (candidate privacy): the coded fingerprints kept when someone applies go every day.
--
-- public_apply_rate_events holds a coded fingerprint (keyed hash) of the applicant's connection address and email, to
-- limit repeated submissions. Rows older than an hour are useless, but until now they were deleted only when the next
-- application arrived: after the last application of a quiet period they stayed for ever.
--
--   app_rform_housekeeping (run every day by the scheduled job's own account): the definition of
--   20261204000300_screening_removal word for word, plus one block that deletes those rows, as it already does for the
--   screening links' counters. A test strips the block and compares the rest. Owner, grants (hr_maintenance only) and
--   SECURITY DEFINER are unchanged by CREATE OR REPLACE.
BEGIN;

CREATE OR REPLACE FUNCTION "app_rform_housekeeping"() RETURNS TABLE ("storage_key" TEXT) AS $$
#variable_conflict use_column
BEGIN
  IF "app_mode"() IS DISTINCT FROM 'maintenance' THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE "form_assignments" a SET "status" = 'EXPIRED', "access_token_hash" = NULL
  WHERE a."id" IN (SELECT x."id" FROM "form_assignments" x WHERE x."status" = 'PENDING' AND x."token_expires_at" <= clock_timestamp()
                   FOR UPDATE SKIP LOCKED);
  UPDATE "form_assignments" a SET "access_token_hash" = NULL
  WHERE a."id" IN (SELECT x."id" FROM "form_assignments" x WHERE x."status" <> 'PENDING' AND x."access_token_hash" IS NOT NULL
                   FOR UPDATE SKIP LOCKED);
  DELETE FROM "form_link_rate_events" e WHERE e."created_at" < clock_timestamp() - interval '1 hour';
  -- BEGIN apply block (20261217000000_apply_rate_rows_daily_delete)
  DELETE FROM "public_apply_rate_events" p WHERE p."created_at" < clock_timestamp() - interval '1 hour';
  -- END apply block
  RETURN QUERY
  WITH links AS (SELECT x."id" FROM "form_assignments" x
                 WHERE EXISTS (SELECT 1 FROM "form_upload_stage" st WHERE st."assignment_id" = x."id"
                                 AND st."created_at" < clock_timestamp() - interval '24 hours')
                 FOR UPDATE SKIP LOCKED)
  DELETE FROM "form_upload_stage" st USING links l
  WHERE st."assignment_id" = l."id" AND st."created_at" < clock_timestamp() - interval '24 hours'
  RETURNING st."storage_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

COMMIT;
