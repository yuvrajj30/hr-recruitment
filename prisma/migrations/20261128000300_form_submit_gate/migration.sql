-- Form Builder, step 2 (CafeOS Milestone 6), first part: the submit gate. Design:
-- docs/superpowers/specs/2026-11-28-form-builder-design.md section 4.2 ("Required before any form can be submitted").
-- Step 1 left two gaps, deferred from its review:
--   1. form_check_fields checked keys, labels, types and options, but not a field's config. It now refuses config that
--      is wrong for the field's type, with the same rules and limits as src/lib/forms/fields.ts (parseConfig,
--      FORM_LIMITS), and refuses unknown properties on fields and choices.
--   2. There was no size limit in the database (labels are checked after trimming, so padding could make a form of any
--      size). form_json_max() is the one limit, in UTF-8 bytes of the JSON text, for a form's fields and for a
--      submission's answers; FORM_LIMITS.jsonMaxBytes in the app is the same number. The largest legal form is about
--      1.46 MB and the largest legal answers about 1.44 MB, so every legal form and answer set fits.
-- form_check_answers_size is for the submit functions this step adds next; nothing calls it yet.
-- form_check_fields keeps its signature, owner and rights (CREATE OR REPLACE); none of these functions is callable by
-- the app account.
BEGIN;

CREATE FUNCTION "form_json_max"() RETURNS INTEGER AS $$
  SELECT 1500000
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- A real calendar day written as YYYY-MM-DD (the app's isDay).
CREATE FUNCTION "form_is_day"(p TEXT) RETURNS BOOLEAN AS $$
BEGIN
  IF p IS NULL OR p !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RETURN false;
  END IF;
  RETURN to_char(make_date(substr(p, 1, 4)::int, substr(p, 6, 2)::int, substr(p, 9, 2)::int), 'YYYY-MM-DD') = p;
EXCEPTION WHEN others THEN
  RETURN false;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- A whole JSON number from p_lo to p_hi.
CREATE FUNCTION "form_int_between"(p JSONB, p_lo NUMERIC, p_hi NUMERIC) RETURNS BOOLEAN AS $$
  SELECT jsonb_typeof(p) = 'number' AND p::numeric = trunc(p::numeric) AND p::numeric BETWEEN p_lo AND p_hi
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The structure of a list of fields (the full rules, with messages, live in src/lib/forms/fields.ts).
CREATE OR REPLACE FUNCTION "form_check_fields"(p_fields JSONB) RETURNS void AS $$
DECLARE
  v_f JSONB;
  v_o JSONB;
  v_c JSONB;
  v_type TEXT;
  v_keys TEXT[] := '{}';
  v_opt_keys TEXT[];
  v_allowed TEXT[];
  v_n INT;
BEGIN
  IF p_fields IS NULL OR jsonb_typeof(p_fields) <> 'array' THEN
    RAISE EXCEPTION 'form_bad_field' USING ERRCODE = 'P0001';
  END IF;
  IF octet_length(p_fields::text) > "form_json_max"() THEN
    RAISE EXCEPTION 'form_too_large' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_array_length(p_fields) > 60 THEN
    RAISE EXCEPTION 'form_too_many_fields' USING ERRCODE = 'P0001';
  END IF;
  FOR v_f IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
    v_type := v_f->>'type';
    IF jsonb_typeof(v_f) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_f) k
                  WHERE k NOT IN ('key', 'label', 'description', 'type', 'required', 'options', 'config'))
       OR COALESCE(v_f->>'key', '') !~ '^[a-z][a-z0-9_]{0,39}$'
       OR char_length(btrim(COALESCE(v_f->>'label', ''))) NOT BETWEEN 1 AND 200
       OR (jsonb_typeof(v_f->'description') = 'string' AND char_length(v_f->>'description') > 500)
       OR (v_f ? 'description' AND jsonb_typeof(v_f->'description') NOT IN ('string', 'null'))
       OR v_type IS NULL OR NOT (v_type = ANY (enum_range(NULL::"FieldType")::text[]))
       OR (v_f ? 'required' AND jsonb_typeof(v_f->'required') <> 'boolean')
       OR (v_f ? 'config' AND jsonb_typeof(v_f->'config') NOT IN ('object', 'null')) THEN
      RAISE EXCEPTION 'form_bad_field' USING ERRCODE = 'P0001';
    END IF;
    IF (v_f->>'key') = ANY (v_keys) THEN
      RAISE EXCEPTION 'form_duplicate_key' USING ERRCODE = 'P0001';
    END IF;
    v_keys := v_keys || (v_f->>'key');
    IF v_type IN ('DROPDOWN', 'RADIO', 'CHECKBOXES') THEN
      IF jsonb_typeof(v_f->'options') IS DISTINCT FROM 'array' OR jsonb_array_length(v_f->'options') NOT BETWEEN 1 AND 30 THEN
        RAISE EXCEPTION 'form_bad_option' USING ERRCODE = 'P0001';
      END IF;
      v_opt_keys := '{}';
      FOR v_o IN SELECT value FROM jsonb_array_elements(v_f->'options') LOOP
        IF jsonb_typeof(v_o) <> 'object'
           OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_o) k WHERE k NOT IN ('key', 'label'))
           OR COALESCE(v_o->>'key', '') !~ '^[a-z][a-z0-9_]{0,39}$'
           OR char_length(btrim(COALESCE(v_o->>'label', ''))) NOT BETWEEN 1 AND 100 OR (v_o->>'key') = ANY (v_opt_keys) THEN
          RAISE EXCEPTION 'form_bad_option' USING ERRCODE = 'P0001';
        END IF;
        v_opt_keys := v_opt_keys || (v_o->>'key');
      END LOOP;
    ELSIF v_f ? 'options' AND jsonb_typeof(v_f->'options') <> 'null' THEN
      RAISE EXCEPTION 'form_bad_option' USING ERRCODE = 'P0001';
    END IF;

    -- Config: only the keys the type uses (plus a voucher role), each of the right kind and within the app's limits.
    v_c := COALESCE(NULLIF(v_f->'config', 'null'::jsonb), '{}'::jsonb);
    v_allowed := CASE v_type
      WHEN 'SHORT_TEXT' THEN ARRAY['maxLength'] WHEN 'LONG_TEXT' THEN ARRAY['maxLength']
      WHEN 'NUMBER' THEN ARRAY['min', 'max', 'integer'] WHEN 'DATE' THEN ARRAY['minDate', 'maxDate']
      WHEN 'CHECKBOXES' THEN ARRAY['minChoices', 'maxChoices'] WHEN 'RATING' THEN ARRAY['scale']
      WHEN 'FILE_UPLOAD' THEN ARRAY['maxFiles', 'kinds'] ELSE ARRAY[]::text[] END || ARRAY['role'];
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_c) k WHERE NOT (k = ANY (v_allowed)))
       OR (v_c ? 'role' AND (jsonb_typeof(v_c->'role') <> 'string' OR NOT (v_c->>'role' = ANY (ARRAY['voucher_amount', 'voucher_date',
           'voucher_description', 'voucher_category', 'voucher_receipt']))))
       OR (v_c ? 'maxLength' AND NOT "form_int_between"(v_c->'maxLength', 1, CASE WHEN v_type = 'SHORT_TEXT' THEN 200 ELSE 4000 END))
       OR (v_c ? 'min' AND jsonb_typeof(v_c->'min') <> 'number')
       OR (v_c ? 'max' AND jsonb_typeof(v_c->'max') <> 'number')
       OR (v_c ? 'integer' AND jsonb_typeof(v_c->'integer') <> 'boolean')
       OR (v_c ? 'minDate' AND (jsonb_typeof(v_c->'minDate') <> 'string' OR NOT "form_is_day"(v_c->>'minDate')))
       OR (v_c ? 'maxDate' AND (jsonb_typeof(v_c->'maxDate') <> 'string' OR NOT "form_is_day"(v_c->>'maxDate')))
       OR (v_c ? 'scale' AND NOT "form_int_between"(v_c->'scale', 3, 10))
       OR (v_c ? 'maxFiles' AND NOT "form_int_between"(v_c->'maxFiles', 1, 3))
       OR (v_c ? 'kinds' AND (jsonb_typeof(v_c->'kinds') <> 'array' OR jsonb_array_length(v_c->'kinds') = 0
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_c->'kinds') e WHERE e NOT IN ('"photo"'::jsonb, '"pdf"'::jsonb))
           OR (SELECT count(DISTINCT e) FROM jsonb_array_elements(v_c->'kinds') e) <> jsonb_array_length(v_c->'kinds'))) THEN
      RAISE EXCEPTION 'form_bad_config' USING ERRCODE = 'P0001';
    END IF;
    -- Comparisons only once both sides are known to be of the right kind.
    IF (v_c ? 'min' AND v_c ? 'max' AND (v_c->'min')::numeric > (v_c->'max')::numeric)
       OR (v_c ? 'minDate' AND v_c ? 'maxDate' AND (v_c->>'minDate') > (v_c->>'maxDate')) THEN
      RAISE EXCEPTION 'form_bad_config' USING ERRCODE = 'P0001';
    END IF;
    IF v_type = 'CHECKBOXES' THEN
      v_n := jsonb_array_length(v_f->'options');
      IF (v_c ? 'minChoices' AND NOT "form_int_between"(v_c->'minChoices', 0, v_n))
         OR (v_c ? 'maxChoices' AND NOT "form_int_between"(v_c->'maxChoices', 0, v_n)) THEN
        RAISE EXCEPTION 'form_bad_config' USING ERRCODE = 'P0001';
      END IF;
      IF v_c ? 'minChoices' AND v_c ? 'maxChoices' AND (v_c->'minChoices')::numeric > (v_c->'maxChoices')::numeric THEN
        RAISE EXCEPTION 'form_bad_config' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- A submission's answers: one JSON object (field key -> value), within the one size limit. The per-field checks are
-- the submit functions' own.
CREATE FUNCTION "form_check_answers_size"(p_answers JSONB) RETURNS void AS $$
BEGIN
  IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'object' THEN
    RAISE EXCEPTION 'form_bad_answers' USING ERRCODE = 'P0001';
  END IF;
  IF octet_length(p_answers::text) > "form_json_max"() THEN
    RAISE EXCEPTION 'form_answers_too_large' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

REVOKE ALL ON FUNCTION "form_json_max"(), "form_is_day"(TEXT), "form_int_between"(JSONB, NUMERIC, NUMERIC),
  "form_check_answers_size"(JSONB) FROM PUBLIC;

COMMIT;
