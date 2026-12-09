-- Release readiness A5: the history snapshots render their timestamps as text in the session's time zone, so the
-- functions are STABLE, not IMMUTABLE. Nothing (index, generated column, constraint) depends on them; only the
-- attendance and shift history triggers call them. Body, owner and rights are unchanged.
BEGIN;
ALTER FUNCTION "att_snapshot"("attendance_records") STABLE;
ALTER FUNCTION "shift_snapshot"("shifts") STABLE;
COMMIT;
