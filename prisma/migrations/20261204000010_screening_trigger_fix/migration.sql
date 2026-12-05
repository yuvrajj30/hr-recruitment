-- Form Builder, step 4, fix to 20261204000000_screening_tables (found by its own test before release): the trigger
-- block_screening_changes read NEW."value" on form_submissions too, which has no such column, so an UPDATE of a
-- submission failed with "record new has no field value" instead of being refused with the intended message. The
-- form_answers check now uses only jsonb, so it works on both tables. Same rules, signature, owner and triggers.
BEGIN;

CREATE OR REPLACE FUNCTION "block_screening_changes"() RETURNS trigger AS $$
DECLARE
  v_new JSONB;
  v_old JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% cannot be changed', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF TG_TABLE_NAME = 'form_answers' THEN
    v_new := to_jsonb(NEW);
    v_old := to_jsonb(OLD);
    -- Only the value and the file link may change, and only to NULL (the candidate removal, design 5.5).
    IF (v_new - ARRAY['value', 'document_id']) IS NOT DISTINCT FROM (v_old - ARRAY['value', 'document_id'])
       AND (v_new->'value' = 'null'::jsonb OR v_new->'value' IS NOT DISTINCT FROM v_old->'value')
       AND (v_new->'document_id' = 'null'::jsonb OR v_new->'document_id' IS NOT DISTINCT FROM v_old->'document_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '% cannot be changed', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;

COMMIT;
