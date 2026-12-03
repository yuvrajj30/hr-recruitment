-- Form Builder, step 2 (CafeOS Milestone 6): the only way to fill in internal forms (outlet audits, supervision checks,
-- general forms). HR assigns a published form to an employee with a linked, active login, or staff start a form
-- themselves; the person who raised it saves drafts, attaches files and submits. Every entry function finds out who is
-- asking from the session, checks the permission key in SQL, resolves every id within the caller's organisation (a
-- missing and a foreign id give the same 'not_found'), locks rows in one order (template FOR SHARE, then assignment, then
-- submission), and writes the history and notifications itself. Vouchers are refused until step 3.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 4.2, 6.1-6.3, 8 and 9;
-- plan: docs/superpowers/plans/2026-11-28-form-builder-step2-audits-checks.md task 4.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Helpers (internal: not callable by the app account)
-- ---------------------------------------------------------------------------
-- The caller holds this permission (an active member of an active organisation); returns their organisation.
CREATE FUNCTION "iform_require"(p_permission TEXT) RETURNS UUID AS $$
BEGIN
  IF "app_staff_role"() IS NULL OR NOT "app_has_permission"(p_permission) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN "app_org_id"();
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- A template of the caller's organisation, locked FOR SHARE (so it cannot be republished half-way through a write).
-- Internal family only; vouchers wait for step 3.
CREATE FUNCTION "iform_template"(p_org UUID, p_template UUID) RETURNS "form_templates" AS $$
DECLARE
  v_t "form_templates";
BEGIN
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = p_template AND t."organization_id" = p_org FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  IF v_t."family" <> 'INTERNAL' THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  IF v_t."purpose" = 'VOUCHER' THEN
    RAISE EXCEPTION 'form_voucher_not_available' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- New work starts only on a published form (an archived one lets started work finish: design 6.3).
CREATE FUNCTION "iform_require_published"(p_t "form_templates") RETURNS void AS $$
BEGIN
  IF p_t."status" <> 'PUBLISHED' OR p_t."current_version_id" IS NULL THEN
    RAISE EXCEPTION 'form_not_published' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- What the form is about, checked against the template's setting and purpose, as a snapshot label ("Main",
-- "Asha Rao (EMP-001)", "Main · Asha Rao (EMP-001)", or the form's title when it is about nothing in particular).
CREATE FUNCTION "iform_subject_label"(p_t "form_templates", p_outlet UUID, p_employee UUID) RETURNS TEXT AS $$
DECLARE
  v_outlet TEXT;
  v_emp TEXT;
  v_wants_outlet BOOLEAN := p_t."subject" IN ('OUTLET', 'OUTLET_AND_EMPLOYEE');
  v_wants_emp BOOLEAN := p_t."subject" IN ('EMPLOYEE', 'OUTLET_AND_EMPLOYEE');
BEGIN
  IF (p_outlet IS NOT NULL) <> v_wants_outlet OR (p_employee IS NOT NULL) <> v_wants_emp
     OR (p_t."purpose" = 'OUTLET_AUDIT' AND p_t."subject" <> 'OUTLET')
     OR (p_t."purpose" = 'SUPERVISION_CHECK' AND p_t."subject" NOT IN ('EMPLOYEE', 'OUTLET_AND_EMPLOYEE')) THEN
    RAISE EXCEPTION 'form_bad_subject' USING ERRCODE = 'P0001';
  END IF;
  IF p_outlet IS NOT NULL THEN
    PERFORM "task_active_outlet"(p_t."organization_id", p_outlet);
    SELECT o."name" INTO v_outlet FROM "outlets" o WHERE o."id" = p_outlet;
  END IF;
  IF p_employee IS NOT NULL THEN
    PERFORM "task_active_employee"(p_t."organization_id", p_employee);
    SELECT e."full_name" || ' (' || e."employee_code" || ')' INTO v_emp FROM "employees" e WHERE e."id" = p_employee;
  END IF;
  RETURN left(COALESCE(NULLIF(concat_ws(' · ', v_outlet, v_emp), ''), p_t."title"), 200);
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The submission, locked, if the caller may see it (HR: form:review; anyone else: the person who raised it). Else not_found.
CREATE FUNCTION "iform_lock_submission"(p_submission UUID) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_org UUID := "app_org_id"();
  v_s "internal_form_submissions";
BEGIN
  IF v_org IS NULL OR "app_staff_role"() IS NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.* INTO v_s FROM "internal_form_submissions" s WHERE s."id" = p_submission AND s."organization_id" = v_org FOR UPDATE;
  IF NOT FOUND OR NOT ("app_has_permission"('form:review')
                       OR ("app_has_permission"('self:form') AND v_s."raised_by_user_id" = "app_user_id"())) THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_s;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- The submission locked in the fixed order (its template FOR SHARE, its assignment FOR UPDATE, then the submission).
CREATE FUNCTION "iform_lock_in_order"(p_submission UUID) RETURNS "internal_form_submissions" AS $$
DECLARE
  v_org UUID := "app_org_id"();
  v_template UUID;
  v_assignment UUID;
BEGIN
  SELECT s."template_id", s."assignment_id" INTO v_template, v_assignment
  FROM "internal_form_submissions" s WHERE s."id" = p_submission AND s."organization_id" = v_org;
  IF FOUND THEN
    PERFORM 1 FROM "form_templates" t WHERE t."id" = v_template FOR SHARE;
    IF v_assignment IS NOT NULL THEN
      PERFORM 1 FROM "internal_form_assignments" a WHERE a."id" = v_assignment FOR UPDATE;
    END IF;
  END IF;
  RETURN "iform_lock_submission"(p_submission);
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- Only the person who raised it works on it (save, upload, submit). Anyone else who can see it (HR): form_not_yours.
CREATE FUNCTION "iform_require_raiser"(p_s "internal_form_submissions") RETURNS void AS $$
BEGIN
  IF NOT ("app_has_permission"('self:form') AND p_s."raised_by_user_id" = "app_user_id"()) THEN
    RAISE EXCEPTION 'form_not_yours' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "iform_require_editable"(p_s "internal_form_submissions") RETURNS void AS $$
BEGIN
  IF p_s."status" NOT IN ('DRAFT', 'CHANGES_REQUESTED') THEN
    RAISE EXCEPTION 'form_not_editable' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The fields of the version a submission is pinned to.
CREATE FUNCTION "iform_version_fields"(p_s "internal_form_submissions") RETURNS JSONB AS $$
  SELECT v."fields" FROM "form_template_versions" v WHERE v."id" = p_s."version_id" AND v."organization_id" = p_s."organization_id";
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- An answer counts as empty when it is missing, null, blank text or an empty list (the app's isEmpty).
CREATE FUNCTION "iform_empty"(p JSONB) RETURNS BOOLEAN AS $$
  SELECT p IS NULL OR p = 'null'::jsonb OR (jsonb_typeof(p) = 'string' AND btrim(p #>> '{}') = '')
         OR (jsonb_typeof(p) = 'array' AND jsonb_array_length(p) = 0);
$$ LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The structure of a set of answers against a version's fields (design 4.2: the key exists in the version, the value
-- has the shape of its type, required answers are present, lengths, numbers and file counts are within limits, and file
-- ids are files of this submission and field). The full rules and messages are src/lib/forms/fields.ts validateAnswers.
CREATE FUNCTION "iform_check_answers"(p_fields JSONB, p_answers JSONB, p_submission UUID) RETURNS void AS $$
DECLARE
  f JSONB;
  v JSONB;
  c JSONB;
  t TEXT;
  s TEXT;
  n NUMERIC;
  v_cap INTEGER;
BEGIN
  PERFORM "form_check_answers_size"(p_answers);
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_answers) k
             WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) x WHERE x->>'key' = k AND x->>'type' <> 'SECTION')) THEN
    RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
  END IF;
  FOR f IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
    t := f->>'type';
    CONTINUE WHEN t = 'SECTION';
    v := p_answers -> (f->>'key');
    c := COALESCE(NULLIF(f->'config', 'null'::jsonb), '{}'::jsonb);
    IF "iform_empty"(v) THEN
      IF COALESCE((f->>'required')::boolean, false) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      CONTINUE;
    END IF;
    IF t IN ('SHORT_TEXT', 'LONG_TEXT', 'EMAIL', 'PHONE', 'URL', 'DATE', 'DROPDOWN', 'RADIO', 'AMOUNT') THEN
      IF jsonb_typeof(v) <> 'string' THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      s := v #>> '{}';
    END IF;
    IF (t IN ('SHORT_TEXT', 'LONG_TEXT') AND char_length(btrim(s)) > LEAST(COALESCE((c->>'maxLength')::int, 4000), CASE WHEN t = 'SHORT_TEXT' THEN 200 ELSE 4000 END))
       OR (t = 'EMAIL' AND (char_length(s) > 254 OR btrim(s) !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'))
       OR (t = 'PHONE' AND btrim(s) !~ '^\+?[0-9 ()-]{7,20}$')
       OR (t = 'URL' AND (char_length(s) > 500 OR btrim(s) !~* '^https://[^\s]+$'))
       OR (t = 'DATE' AND (NOT "form_is_day"(s) OR (c ? 'minDate' AND s < c->>'minDate') OR (c ? 'maxDate' AND s > c->>'maxDate')))
       OR (t IN ('DROPDOWN', 'RADIO') AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f->'options') o WHERE o->>'key' = s))
       OR (t = 'YES_NO' AND jsonb_typeof(v) <> 'boolean')
       OR (t = 'RESUME_UPLOAD') THEN
      RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
    END IF;
    IF t = 'AMOUNT' THEN
      IF btrim(s) !~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,2})?$' THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      IF btrim(s)::numeric <= 0 OR btrim(s)::numeric > 1000000 THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t = 'NUMBER' THEN
      IF NOT "form_number_in_range"(v) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      n := v::numeric;
      IF (COALESCE((c->>'integer')::boolean, false) AND n <> trunc(n)) OR (c ? 'min' AND n < (c->>'min')::numeric)
         OR (c ? 'max' AND n > (c->>'max')::numeric) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t = 'RATING' THEN
      IF NOT "form_int_between"(v, 1, COALESCE((c->>'scale')::int, 5)) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
    ELSIF t IN ('CHECKBOXES', 'FILE_UPLOAD') THEN
      IF jsonb_typeof(v) <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(v) e WHERE jsonb_typeof(e) <> 'string')
         OR (SELECT count(DISTINCT e) FROM jsonb_array_elements(v) e) <> jsonb_array_length(v) THEN
        RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
      END IF;
      IF t = 'CHECKBOXES' THEN
        IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v) e
                   WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f->'options') o WHERE o->>'key' = e))
           OR (c ? 'minChoices' AND jsonb_array_length(v) < (c->>'minChoices')::int)
           OR (c ? 'maxChoices' AND jsonb_array_length(v) > (c->>'maxChoices')::int) THEN
          RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_cap := COALESCE((c->>'maxFiles')::int, 1);
        IF jsonb_array_length(v) > v_cap
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(v) e
                      WHERE e !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                         OR NOT EXISTS (SELECT 1 FROM "internal_form_files" ff
                                        WHERE ff."id" = e::uuid AND ff."submission_id" = p_submission AND ff."field_key" = f->>'key')) THEN
          RAISE EXCEPTION 'form_answer_invalid' USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- The next number for a purpose, in the organisation's current year (row-locked counter: no gaps, no duplicates).
CREATE FUNCTION "iform_next_number"(p_org UUID, p_purpose "FormPurpose") RETURNS TEXT AS $$
DECLARE
  v_year INTEGER := extract(year FROM clock_timestamp() AT TIME ZONE "att_org_timezone"(p_org))::int;
  v_n INTEGER;
BEGIN
  INSERT INTO "form_counters" ("organization_id", "purpose", "year", "last_number") VALUES (p_org, p_purpose, v_year, 1)
  ON CONFLICT ("organization_id", "purpose", "year") DO UPDATE SET "last_number" = "form_counters"."last_number" + 1
  RETURNING "last_number" INTO v_n;
  RETURN CASE p_purpose WHEN 'OUTLET_AUDIT' THEN 'AUD' WHEN 'SUPERVISION_CHECK' THEN 'SUP' WHEN 'VOUCHER' THEN 'VCH' ELSE 'FRM' END
         || '-' || v_year || '-' || lpad(v_n::text, GREATEST(4, char_length(v_n::text)), '0');
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "iform_event"(p_org UUID, p_submission UUID, p_assignment UUID, p_kind "InternalEventKind", p_note TEXT) RETURNS void AS $$
  INSERT INTO "internal_form_events" ("organization_id", "submission_id", "assignment_id", "kind", "note", "actor_user_id")
  VALUES (p_org, p_submission, p_assignment, p_kind, p_note, "app_user_id"());
$$ LANGUAGE sql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- An in-app notification. Subjects and bodies carry the number and the form's title only, never an answer.
CREATE FUNCTION "iform_notify"(p_org UUID, p_user UUID, p_type "NotificationType", p_submission UUID, p_subject TEXT, p_body TEXT)
RETURNS void AS $$
BEGIN
  IF p_user IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO "notifications" ("id", "organization_id", "type", "channel", "recipient_user_id", "subject", "body", "status", "sent_at",
                               "internal_submission_id", "created_at")
  VALUES (gen_random_uuid(), p_org, p_type, 'IN_APP', p_user, left(p_subject, 200), left(p_body, 1000), 'SENT', clock_timestamp(),
          p_submission, clock_timestamp());
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

-- Active logins holding form:review in the organisation, except the given users (the person who submitted, and the
-- subject of a check, who must not even hear of it: design D5 and D9).
CREATE FUNCTION "iform_reviewers"(p_org UUID, p_except UUID[]) RETURNS SETOF UUID AS $$
  SELECT DISTINCT om."user_id" FROM "organization_members" om
  JOIN "users" u ON u."id" = om."user_id" AND u."status" = 'ACTIVE'
  JOIN "organization_member_roles" omr ON omr."member_id" = om."id"
  JOIN "role_permissions" rp ON rp."role_id" = omr."role_id"
  JOIN "permissions" p ON p."id" = rp."permission_id" AND p."key" = 'form:review'
  WHERE om."organization_id" = p_org AND om."status" = 'ACTIVE' AND NOT (om."user_id" = ANY (array_remove(COALESCE(p_except, '{}'), NULL)));
$$ LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 2. Entry points for the app
-- ---------------------------------------------------------------------------
-- HR assigns a published HR_ASSIGNS form to an employee with a linked, active login. Returns the assignment's id.
CREATE FUNCTION "app_iform_assign"(p_template UUID, p_filler UUID, p_subject_outlet UUID, p_subject_employee UUID, p_due_on DATE)
RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('form:review');
  v_t "form_templates" := "iform_template"(v_org, p_template);
  v_label TEXT;
  v_login UUID;
  v_id UUID;
BEGIN
  PERFORM "iform_require_published"(v_t);
  IF v_t."starter" IS DISTINCT FROM 'HR_ASSIGNS' THEN
    RAISE EXCEPTION 'form_not_assignable' USING ERRCODE = 'P0001';
  END IF;
  v_login := "task_owner_with_login"(v_org, p_filler);
  v_label := "iform_subject_label"(v_t, p_subject_outlet, p_subject_employee);
  INSERT INTO "internal_form_assignments" ("organization_id", "template_id", "version_id", "filler_employee_id", "subject_outlet_id",
                                           "subject_employee_id", "subject_label", "due_on", "assigned_by_user_id")
  VALUES (v_org, v_t."id", v_t."current_version_id", p_filler, p_subject_outlet, p_subject_employee, v_label, p_due_on, "app_user_id"())
  RETURNING "id" INTO v_id;
  PERFORM "iform_event"(v_org, NULL, v_id, 'ASSIGNED', NULL);
  PERFORM "iform_notify"(v_org, v_login, 'IFORM_ASSIGNED', NULL, 'New form to fill in: ' || v_t."title",
                         'About ' || v_label || COALESCE('. Due ' || to_char(p_due_on, 'DD Mon YYYY'), '') || '.');
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- The filler opens their assignment: returns its live submission, or starts a draft on the pinned version. Works on an
-- assignment whose form was archived afterwards (started work finishes on its version).
CREATE FUNCTION "app_iform_start"(p_assignment UUID) RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('self:form');
  v_template UUID;
  v_a "internal_form_assignments";
  v_t "form_templates";
  v_id UUID;
BEGIN
  SELECT a."template_id" INTO v_template FROM "internal_form_assignments" a WHERE a."id" = p_assignment AND a."organization_id" = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = v_template FOR SHARE;
  SELECT a.* INTO v_a FROM "internal_form_assignments" a WHERE a."id" = p_assignment FOR UPDATE;
  IF v_a."filler_employee_id" IS DISTINCT FROM "app_my_employee_id"() THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  SELECT s."id" INTO v_id FROM "internal_form_submissions" s WHERE s."assignment_id" = v_a."id" AND s."status" <> 'CANCELLED';
  IF FOUND THEN
    RETURN v_id;
  END IF;
  IF v_a."status" <> 'OPEN' THEN
    RAISE EXCEPTION 'form_not_editable' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "internal_form_submissions" ("organization_id", "template_id", "version_id", "purpose", "assignment_id", "raised_by_user_id",
                                           "requester_employee_id", "requester_user_id", "subject_outlet_id", "subject_employee_id", "subject_label")
  VALUES (v_org, v_a."template_id", v_a."version_id", v_t."purpose", v_a."id", "app_user_id"(), v_a."filler_employee_id", "app_user_id"(),
          v_a."subject_outlet_id", v_a."subject_employee_id", v_a."subject_label")
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Staff start a published STAFF_STARTS form themselves (they need a linked, active employee record). Returns the draft.
CREATE FUNCTION "app_iform_start_own"(p_template UUID, p_subject_outlet UUID, p_subject_employee UUID) RETURNS UUID AS $$
DECLARE
  v_org UUID := "iform_require"('self:form');
  v_t "form_templates" := "iform_template"(v_org, p_template);
  v_me UUID := "app_my_employee_id"();
  v_label TEXT;
  v_id UUID;
BEGIN
  PERFORM "iform_require_published"(v_t);
  IF v_t."starter" IS DISTINCT FROM 'STAFF_STARTS' THEN
    RAISE EXCEPTION 'form_not_assignable' USING ERRCODE = 'P0001';
  END IF;
  IF v_me IS NULL THEN
    RAISE EXCEPTION 'employee_no_login' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "task_active_employee"(v_org, v_me);
  v_label := "iform_subject_label"(v_t, p_subject_outlet, p_subject_employee);
  INSERT INTO "internal_form_submissions" ("organization_id", "template_id", "version_id", "purpose", "raised_by_user_id",
                                           "requester_employee_id", "requester_user_id", "subject_outlet_id", "subject_employee_id", "subject_label")
  VALUES (v_org, v_t."id", v_t."current_version_id", v_t."purpose", "app_user_id"(), v_me, "app_user_id"(), p_subject_outlet,
          p_subject_employee, v_label)
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- The person who raised it saves their draft (any shape within the size limit; the answers are checked on submit).
CREATE FUNCTION "app_iform_save_draft"(p_submission UUID, p_answers JSONB) RETURNS void AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_submission"(p_submission);
BEGIN
  PERFORM "iform_require_raiser"(v_s);
  PERFORM "iform_require_editable"(v_s);
  PERFORM "form_check_answers_size"(p_answers);
  UPDATE "internal_form_submissions" SET "draft_answers" = p_answers, "updated_at" = clock_timestamp() WHERE "id" = v_s."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- A file the app has already stored (checked by its content) is recorded for a file field of the pinned version.
-- Limits (design 8): the field's kinds; at most twice the field's maxFiles not yet submitted; 15 MB per submission.
CREATE FUNCTION "app_iform_add_file"(p_submission UUID, p_field_key TEXT, p_storage_key TEXT, p_name TEXT, p_mime TEXT, p_size INTEGER,
                                     p_sha256 TEXT) RETURNS UUID AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_submission"(p_submission);
  v_field JSONB;
  v_kind TEXT := CASE WHEN p_mime = 'application/pdf' THEN 'pdf' WHEN p_mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/heic') THEN 'photo' END;
  v_id UUID;
BEGIN
  PERFORM "iform_require_raiser"(v_s);
  PERFORM "iform_require_editable"(v_s);
  SELECT x INTO v_field FROM jsonb_array_elements("iform_version_fields"(v_s)) x WHERE x->>'key' = p_field_key AND x->>'type' = 'FILE_UPLOAD';
  IF v_field IS NULL OR v_kind IS NULL
     OR NOT (COALESCE(v_field #> '{config,kinds}', '["photo", "pdf"]'::jsonb) ? v_kind) THEN
    RAISE EXCEPTION 'form_file_not_allowed' USING ERRCODE = 'P0001';
  END IF;
  IF p_storage_key IS NULL OR p_storage_key !~ '^forms/[0-9]{4}/[0-9a-f-]{36}$' OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' OR char_length(btrim(COALESCE(p_name, ''))) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'form_bad_file' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM "internal_form_files" ff WHERE ff."submission_id" = v_s."id" AND ff."field_key" = p_field_key AND ff."first_revision" IS NULL)
     >= 2 * COALESCE((v_field #>> '{config,maxFiles}')::int, 1) THEN
    RAISE EXCEPTION 'form_files_too_many' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT COALESCE(sum(ff."size_bytes"), 0) FROM "internal_form_files" ff WHERE ff."submission_id" = v_s."id") + p_size > 15728640 THEN
    RAISE EXCEPTION 'form_files_too_large' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO "internal_form_files" ("organization_id", "submission_id", "field_key", "storage_key", "original_name", "mime_type", "size_bytes",
                                     "sha256", "uploaded_by_user_id")
  VALUES (v_s."organization_id", v_s."id", p_field_key, p_storage_key, btrim(p_name), p_mime, p_size, p_sha256, "app_user_id"())
  RETURNING "id" INTO v_id;
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- The uploader removes a file that no submit has included yet; it is also taken out of the draft's answers.
-- Returns its storage key, so the app can delete the stored file.
CREATE FUNCTION "app_iform_remove_file"(p_file UUID) RETURNS TEXT AS $$
DECLARE
  v_sub UUID;
  v_s "internal_form_submissions";
  v_f "internal_form_files";
BEGIN
  SELECT ff."submission_id" INTO v_sub FROM "internal_form_files" ff WHERE ff."id" = p_file AND ff."organization_id" = "app_org_id"();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  v_s := "iform_lock_submission"(v_sub);
  PERFORM "iform_require_raiser"(v_s);
  PERFORM "iform_require_editable"(v_s);
  SELECT ff.* INTO v_f FROM "internal_form_files" ff WHERE ff."id" = p_file;
  IF v_f."first_revision" IS NOT NULL OR v_f."uploaded_by_user_id" IS DISTINCT FROM "app_user_id"() THEN
    RAISE EXCEPTION 'form_not_editable' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM "internal_form_files" WHERE "id" = v_f."id";
  IF jsonb_typeof(v_s."draft_answers" -> v_f."field_key") = 'array' THEN
    UPDATE "internal_form_submissions"
    SET "draft_answers" = jsonb_set("draft_answers", ARRAY[v_f."field_key"],
                                    COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements("draft_answers" -> v_f."field_key") e
                                              WHERE e <> to_jsonb(v_f."id"::text)), '[]'::jsonb)),
        "updated_at" = clock_timestamp()
    WHERE "id" = v_s."id";
  END IF;
  RETURN v_f."storage_key";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- The person who raised it submits the draft as the next revision. The number is given on the first submit.
-- p_expected_revision is the revision the screen showed (0 for a first submit): anything else is stale_revision.
CREATE FUNCTION "app_iform_submit"(p_submission UUID, p_expected_revision INTEGER) RETURNS TEXT AS $$
DECLARE
  v_s "internal_form_submissions" := "iform_lock_in_order"(p_submission);
  v_t "form_templates";
  v_rev INTEGER;
  v_number TEXT;
  v_subject_user UUID;
  u UUID;
BEGIN
  PERFORM "iform_require_raiser"(v_s);
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = v_s."template_id";
  IF v_s."status" NOT IN ('DRAFT', 'CHANGES_REQUESTED') OR (v_s."status" = 'CHANGES_REQUESTED' AND v_t."review" <> 'HR_REVIEW') THEN
    RAISE EXCEPTION 'form_bad_transition' USING ERRCODE = 'P0001';
  END IF;
  IF p_expected_revision IS DISTINCT FROM v_s."current_revision" THEN
    RAISE EXCEPTION 'stale_revision' USING ERRCODE = 'P0001';
  END IF;
  -- The filler is still here: an active employee whose linked login is the caller (design 6.3).
  IF v_s."requester_employee_id" IS NULL
     OR NOT EXISTS (SELECT 1 FROM "employees" e WHERE e."id" = v_s."requester_employee_id" AND e."status" = 'ACTIVE')
     OR "task_owner_login"(v_s."organization_id", v_s."requester_employee_id") IS DISTINCT FROM "app_user_id"() THEN
    RAISE EXCEPTION 'filler_unavailable' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "iform_check_answers"("iform_version_fields"(v_s), v_s."draft_answers", v_s."id");
  v_rev := v_s."current_revision" + 1;
  v_number := COALESCE(v_s."number", "iform_next_number"(v_s."organization_id", v_s."purpose"));
  INSERT INTO "internal_form_revisions" ("organization_id", "submission_id", "revision", "answers", "submitted_by_user_id")
  VALUES (v_s."organization_id", v_s."id", v_rev, v_s."draft_answers", "app_user_id"());
  UPDATE "internal_form_files" ff SET "first_revision" = v_rev
  WHERE ff."submission_id" = v_s."id" AND ff."first_revision" IS NULL
    AND EXISTS (SELECT 1 FROM jsonb_each(v_s."draft_answers") a
                WHERE jsonb_typeof(a.value) = 'array' AND a.value ? ff."id"::text AND a.key = ff."field_key");
  UPDATE "internal_form_submissions" SET "status" = 'SUBMITTED', "current_revision" = v_rev, "number" = v_number, "updated_at" = clock_timestamp()
  WHERE "id" = v_s."id";
  IF v_s."assignment_id" IS NOT NULL THEN
    UPDATE "internal_form_assignments" SET "status" = 'SUBMITTED', "closed_at" = COALESCE("closed_at", clock_timestamp())
    WHERE "id" = v_s."assignment_id" AND "status" IN ('OPEN', 'FILLER_UNAVAILABLE');
  END IF;
  PERFORM "iform_event"(v_s."organization_id", v_s."id", v_s."assignment_id", 'SUBMITTED', NULL);
  IF v_s."subject_employee_id" IS NOT NULL THEN
    v_subject_user := "task_owner_login"(v_s."organization_id", v_s."subject_employee_id");
  END IF;
  FOR u IN SELECT * FROM "iform_reviewers"(v_s."organization_id", ARRAY["app_user_id"(), v_subject_user]) LOOP
    PERFORM "iform_notify"(v_s."organization_id", u, 'IFORM_SUBMITTED', v_s."id",
                           v_number || ' submitted: ' || v_t."title", CASE WHEN v_rev > 1 THEN 'Revision ' || v_rev || '.' ELSE 'New submission.' END);
  END LOOP;
  RETURN v_number;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 3. Rights
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION "iform_require"(TEXT), "iform_template"(UUID, UUID), "iform_require_published"("form_templates"),
  "iform_subject_label"("form_templates", UUID, UUID), "iform_lock_submission"(UUID), "iform_lock_in_order"(UUID),
  "iform_require_raiser"("internal_form_submissions"), "iform_require_editable"("internal_form_submissions"),
  "iform_version_fields"("internal_form_submissions"), "iform_empty"(JSONB), "iform_check_answers"(JSONB, JSONB, UUID),
  "iform_next_number"(UUID, "FormPurpose"), "iform_event"(UUID, UUID, UUID, "InternalEventKind", TEXT),
  "iform_notify"(UUID, UUID, "NotificationType", UUID, TEXT, TEXT), "iform_reviewers"(UUID, UUID[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_iform_assign"(UUID, UUID, UUID, UUID, DATE), "app_iform_start"(UUID), "app_iform_start_own"(UUID, UUID, UUID),
  "app_iform_save_draft"(UUID, JSONB), "app_iform_add_file"(UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT), "app_iform_remove_file"(UUID),
  "app_iform_submit"(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_iform_assign"(UUID, UUID, UUID, UUID, DATE), "app_iform_start"(UUID), "app_iform_start_own"(UUID, UUID, UUID),
  "app_iform_save_draft"(UUID, JSONB), "app_iform_add_file"(UUID, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT), "app_iform_remove_file"(UUID),
  "app_iform_submit"(UUID, INTEGER) TO hr_runtime;

COMMIT;
