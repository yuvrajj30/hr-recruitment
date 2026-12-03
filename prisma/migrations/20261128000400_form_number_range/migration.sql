-- Form Builder, step 2: one numeric range for NUMBER fields (regression fix found in review, 28 Nov).
-- The app's parser refused a NUMBER limit JavaScript cannot hold (1e309 parses to Infinity), but form_check_fields
-- accepted any JSON number, because PostgreSQL keeps numbers with arbitrary precision. Both sides now use one range,
-- -1e15 to 1e15 (FORM_LIMITS.numberAbsMax in src/lib/forms/fields.ts; every whole number in it is exact in
-- JavaScript). form_number_in_range is also for the coming submit functions, which check NUMBER answers the same way.
-- form_check_fields is the definition from 20261128000300_form_submit_gate with only the min/max lines changed; it
-- keeps its signature, owner and rights (CREATE OR REPLACE). None of these functions is callable by the app account.
BEGIN;

CREATE FUNCTION "form_number_abs_max"() RETURNS NUMERIC AS $$
  SELECT 1000000000000000::numeric
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- A JSON number from -form_number_abs_max() to form_number_abs_max().
CREATE FUNCTION "form_number_in_range"(p JSONB) RETURNS BOOLEAN AS $$
  SELECT jsonb_typeof(p) = 'number' AND abs(p::numeric) <= "form_number_abs_max"()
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
       OR (v_c ? 'min' AND NOT "form_number_in_range"(v_c->'min'))
       OR (v_c ? 'max' AND NOT "form_number_in_range"(v_c->'max'))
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

REVOKE ALL ON FUNCTION "form_number_abs_max"(), "form_number_in_range"(JSONB) FROM PUBLIC;

COMMIT;
