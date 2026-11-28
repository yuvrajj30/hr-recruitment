-- Form Builder, step 1 of the milestone (CafeOS Milestone 6), part 2 of 2: the shared form definitions.
-- Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 4.1-4.3 and the grants rule of 6.1 (approved 28 Nov 2026).
--
--   - form_templates gains a family (INTERNAL or RECRUITMENT, fixed for life), the internal settings (who starts it, what
--     it is about, how it is reviewed), "unpublished changes" and the version new work uses.
--   - form_template_versions (new): every publish freezes the fields as a numbered, unchangeable snapshot, so a form
--     that was filled in can always be shown exactly as it was asked. form_fields is the builder's working copy.
--   - The app account (hr_runtime) only READS form tables. Every change is an app_form_* function that checks
--     form:manage in the database, takes the organisation from the session, answers 'not_found' for anything outside it,
--     and locks the template while it works (two publishes queue; they do not collide).
--   - Step 1 builds internal forms only: a RECRUITMENT template is refused until the candidate-form step.
--   - A job opening's application form may only be a recruitment form.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Templates
-- ---------------------------------------------------------------------------
ALTER TABLE "form_templates"
  ADD COLUMN "family" TEXT NOT NULL DEFAULT 'RECRUITMENT',
  ADD COLUMN "starter" TEXT,
  ADD COLUMN "subject" TEXT,
  ADD COLUMN "review" TEXT,
  ADD COLUMN "has_unpublished_changes" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "current_version_id" UUID;
ALTER TABLE "form_templates" ALTER COLUMN "family" DROP DEFAULT;

ALTER TABLE "form_templates"
  ADD CONSTRAINT "form_templates_family_check" CHECK ("family" IN ('INTERNAL', 'RECRUITMENT')),
  ADD CONSTRAINT "form_templates_purpose_family_check" CHECK (
    ("family" = 'INTERNAL') = ("purpose" IN ('OUTLET_AUDIT', 'SUPERVISION_CHECK', 'VOUCHER', 'GENERAL'))),
  ADD CONSTRAINT "form_templates_settings_check" CHECK (
    ("starter" IS NULL OR "starter" IN ('HR_ASSIGNS', 'STAFF_STARTS'))
    AND ("subject" IS NULL OR "subject" IN ('OUTLET', 'EMPLOYEE', 'OUTLET_AND_EMPLOYEE', 'NONE'))
    AND ("review" IS NULL OR "review" IN ('NONE', 'HR_REVIEW', 'APPROVAL'))
    AND ("family" <> 'INTERNAL' OR ("starter" IS NOT NULL AND "subject" IS NOT NULL AND "review" IS NOT NULL))
    AND (("purpose" = 'VOUCHER') = (COALESCE("review", '') = 'APPROVAL'))
    AND ("purpose" <> 'VOUCHER' OR "starter" = 'STAFF_STARTS')),
  ADD CONSTRAINT "form_templates_text_check" CHECK (
    char_length(btrim("title")) BETWEEN 1 AND 120 AND ("description" IS NULL OR char_length("description") <= 1000));

-- The family and purpose of a template never change (a recruitment and an internal version of "the same" form are two
-- templates), and neither does its organisation.
CREATE FUNCTION "guard_form_template"() RETURNS trigger AS $$
BEGIN
  IF NEW."family" IS DISTINCT FROM OLD."family" OR NEW."purpose" IS DISTINCT FROM OLD."purpose"
     OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id" THEN
    RAISE EXCEPTION 'form_fixed_fields' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "form_templates_family_fixed" BEFORE UPDATE ON "form_templates" FOR EACH ROW EXECUTE FUNCTION "guard_form_template"();

-- ---------------------------------------------------------------------------
-- 2. Versions: frozen snapshots of the fields
-- ---------------------------------------------------------------------------
CREATE TABLE "form_template_versions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "template_id" UUID NOT NULL,
  "number" INTEGER NOT NULL,
  "fields" JSONB NOT NULL,
  "published_by_id" UUID,
  "published_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "form_template_versions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "form_template_versions_number_check" CHECK ("number" >= 1),
  CONSTRAINT "form_template_versions_fields_check" CHECK (jsonb_typeof("fields") = 'array')
);
CREATE UNIQUE INDEX "form_template_versions_organization_id_template_id_number_key"
  ON "form_template_versions" ("organization_id", "template_id", "number");
CREATE UNIQUE INDEX "form_template_versions_organization_id_template_id_id_key"
  ON "form_template_versions" ("organization_id", "template_id", "id");
ALTER TABLE "form_template_versions"
  ADD CONSTRAINT "form_template_versions_template_fkey" FOREIGN KEY ("organization_id", "template_id")
    REFERENCES "form_templates" ("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "form_template_versions_published_by_id_fkey" FOREIGN KEY ("published_by_id")
    REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- The version new work uses belongs to the same template and organisation.
ALTER TABLE "form_templates"
  ADD CONSTRAINT "form_templates_current_version_fkey" FOREIGN KEY ("organization_id", "id", "current_version_id")
    REFERENCES "form_template_versions" ("organization_id", "template_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- A version never changes and is never deleted on its own. Only a cascade (the template deleted by its owner account, or
-- a user deleted, which clears published_by_id) may touch it.
CREATE FUNCTION "block_form_version_changes"() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'form_version_frozen' USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "form_template_versions_frozen" BEFORE UPDATE OR DELETE ON "form_template_versions"
  FOR EACH ROW EXECUTE FUNCTION "block_form_version_changes"();
CREATE FUNCTION "block_form_version_truncate"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'form_version_frozen' USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "form_template_versions_no_truncate" BEFORE TRUNCATE ON "form_template_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION "block_form_version_truncate"();

-- ---------------------------------------------------------------------------
-- 3. A job opening's application form must be a recruitment form
-- ---------------------------------------------------------------------------
CREATE FUNCTION "guard_job_application_form"() RETURNS trigger AS $$
BEGIN
  IF NEW."application_form_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "form_templates" t
       WHERE t."organization_id" = NEW."organization_id" AND t."id" = NEW."application_form_id" AND t."family" = 'RECRUITMENT') THEN
    RAISE EXCEPTION 'job_form_not_recruitment' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp;
CREATE TRIGGER "job_openings_form_family" BEFORE INSERT OR UPDATE OF "application_form_id" ON "job_openings"
  FOR EACH ROW EXECUTE FUNCTION "guard_job_application_form"();

-- ---------------------------------------------------------------------------
-- 4. Who may read; the app account reads only
-- ---------------------------------------------------------------------------
DROP POLICY "hr_same_org" ON "form_templates";
DROP POLICY "hr_same_org" ON "form_fields";
CREATE POLICY "form_readers" ON "form_templates" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:read')));
CREATE POLICY "form_readers" ON "form_fields" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:read')));
ALTER TABLE "form_template_versions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "form_readers" ON "form_template_versions" FOR SELECT
  USING ("organization_id" = (SELECT "app_org_id"()) AND (SELECT "app_has_permission"('form:read')));

-- Every form table: SELECT only (the default privileges would otherwise give the new table full DML). The recruitment
-- record tables keep their HR-only policy and get their own functions in a later step.
GRANT SELECT ON "form_templates", "form_fields", "form_template_versions", "form_assignments", "form_submissions", "form_answers" TO hr_runtime;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON "form_templates", "form_fields", "form_template_versions", "form_assignments", "form_submissions", "form_answers" FROM hr_runtime;

-- ---------------------------------------------------------------------------
-- 5. Helpers (internal: not callable by the app account)
-- ---------------------------------------------------------------------------
-- The caller holds the permission (an active member of an active organisation); returns their organisation.
CREATE FUNCTION "form_require"(p_permission TEXT) RETURNS UUID AS $$
BEGIN
  IF "app_staff_role"() IS NULL OR NOT "app_has_permission"(p_permission) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN "app_org_id"();
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- The template, locked, if it belongs to the caller's organisation and the caller may manage forms. Otherwise not_found.
CREATE FUNCTION "form_lock"(p_template UUID) RETURNS "form_templates" AS $$
DECLARE
  v_org UUID := "form_require"('form:manage');
  v_t "form_templates";
BEGIN
  SELECT t.* INTO v_t FROM "form_templates" t WHERE t."id" = p_template AND t."organization_id" = v_org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_t;
END;
$$ LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "form_check_title"(p_title TEXT, p_description TEXT) RETURNS void AS $$
BEGIN
  IF p_title IS NULL OR char_length(btrim(p_title)) NOT BETWEEN 1 AND 120
     OR (p_description IS NOT NULL AND char_length(p_description) > 1000) THEN
    RAISE EXCEPTION 'form_title_invalid' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- Internal settings fit together: only vouchers are approved, and vouchers are always started by staff.
CREATE FUNCTION "form_check_settings"(p_purpose "FormPurpose", p_starter TEXT, p_subject TEXT, p_review TEXT) RETURNS void AS $$
BEGIN
  IF p_purpose NOT IN ('OUTLET_AUDIT', 'SUPERVISION_CHECK', 'VOUCHER', 'GENERAL')
     OR p_starter IS NULL OR p_starter NOT IN ('HR_ASSIGNS', 'STAFF_STARTS')
     OR p_subject IS NULL OR p_subject NOT IN ('OUTLET', 'EMPLOYEE', 'OUTLET_AND_EMPLOYEE', 'NONE')
     OR p_review IS NULL OR p_review NOT IN ('NONE', 'HR_REVIEW', 'APPROVAL')
     OR (p_purpose = 'VOUCHER') <> (p_review = 'APPROVAL')
     OR (p_purpose = 'VOUCHER' AND p_starter <> 'STAFF_STARTS') THEN
    RAISE EXCEPTION 'form_bad_settings' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- The structure of a list of fields (the full rules, with messages, live in src/lib/forms/fields.ts).
CREATE FUNCTION "form_check_fields"(p_fields JSONB) RETURNS void AS $$
DECLARE
  v_f JSONB;
  v_o JSONB;
  v_type TEXT;
  v_keys TEXT[] := '{}';
  v_opt_keys TEXT[];
BEGIN
  IF p_fields IS NULL OR jsonb_typeof(p_fields) <> 'array' THEN
    RAISE EXCEPTION 'form_bad_field' USING ERRCODE = 'P0001';
  END IF;
  IF jsonb_array_length(p_fields) > 60 THEN
    RAISE EXCEPTION 'form_too_many_fields' USING ERRCODE = 'P0001';
  END IF;
  FOR v_f IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
    v_type := v_f->>'type';
    IF jsonb_typeof(v_f) <> 'object'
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
        IF jsonb_typeof(v_o) <> 'object' OR COALESCE(v_o->>'key', '') !~ '^[a-z][a-z0-9_]{0,39}$'
           OR char_length(btrim(COALESCE(v_o->>'label', ''))) NOT BETWEEN 1 AND 100 OR (v_o->>'key') = ANY (v_opt_keys) THEN
          RAISE EXCEPTION 'form_bad_option' USING ERRCODE = 'P0001';
        END IF;
        v_opt_keys := v_opt_keys || (v_o->>'key');
      END LOOP;
    ELSIF v_f ? 'options' AND jsonb_typeof(v_f->'options') <> 'null' THEN
      RAISE EXCEPTION 'form_bad_option' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp;

-- What must hold before a version is frozen: a question, at most 5 file fields, no résumé field in an internal form, a key
-- keeps the type it had in every earlier version, and a voucher has exactly one required field for each voucher role, of
-- the right type (roles mean nothing outside a voucher form).
CREATE FUNCTION "form_check_publish"(p_t "form_templates", p_fields JSONB) RETURNS void AS $$
DECLARE
  v_role TEXT;
  v_types TEXT[];
  v_n INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' <> 'SECTION') THEN
    RAISE EXCEPTION 'form_no_fields' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(p_fields) f WHERE f->>'type' IN ('FILE_UPLOAD', 'RESUME_UPLOAD')) > 5 THEN
    RAISE EXCEPTION 'form_too_many_file_fields' USING ERRCODE = 'P0001';
  END IF;
  IF p_t."family" = 'INTERNAL' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'type' = 'RESUME_UPLOAD') THEN
    RAISE EXCEPTION 'form_field_not_allowed' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_fields) f
       JOIN "form_template_versions" v ON v."organization_id" = p_t."organization_id" AND v."template_id" = p_t."id"
       CROSS JOIN LATERAL jsonb_array_elements(v."fields") old
       WHERE old->>'key' = f->>'key' AND old->>'type' <> f->>'type') THEN
    RAISE EXCEPTION 'form_key_type_changed' USING ERRCODE = 'P0001';
  END IF;
  IF p_t."purpose" = 'VOUCHER' THEN
    FOREACH v_role IN ARRAY ARRAY['voucher_amount', 'voucher_date', 'voucher_description', 'voucher_category', 'voucher_receipt'] LOOP
      v_types := CASE v_role WHEN 'voucher_amount' THEN ARRAY['AMOUNT'] WHEN 'voucher_date' THEN ARRAY['DATE']
                             WHEN 'voucher_description' THEN ARRAY['SHORT_TEXT', 'LONG_TEXT'] WHEN 'voucher_category' THEN ARRAY['DROPDOWN']
                             ELSE ARRAY['FILE_UPLOAD'] END;
      SELECT count(*) INTO v_n FROM jsonb_array_elements(p_fields) f WHERE f->'config'->>'role' = v_role;
      IF v_n <> 1 OR NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(p_fields) f
           WHERE f->'config'->>'role' = v_role AND f->>'type' = ANY (v_types) AND (f->>'required')::boolean IS TRUE) THEN
        RAISE EXCEPTION 'form_voucher_fields_missing' USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
    IF (SELECT count(*) FROM jsonb_array_elements(p_fields) f WHERE f->>'type' = 'AMOUNT') > 1 THEN
      RAISE EXCEPTION 'form_voucher_fields_missing' USING ERRCODE = 'P0001';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE COALESCE(f->'config'->>'role', '') <> '') THEN
    RAISE EXCEPTION 'form_bad_field' USING ERRCODE = 'P0001';
  END IF;
END;
$$ LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 6. Entry functions (the only way the app changes form definitions)
-- ---------------------------------------------------------------------------
CREATE FUNCTION "app_form_create_template"(p_title TEXT, p_description TEXT, p_family TEXT, p_purpose "FormPurpose",
                                           p_starter TEXT, p_subject TEXT, p_review TEXT) RETURNS UUID AS $$
DECLARE
  v_org UUID := "form_require"('form:manage');
  v_id UUID := gen_random_uuid();
BEGIN
  IF p_family IS DISTINCT FROM 'INTERNAL' THEN
    RAISE EXCEPTION 'form_family_not_available' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_title"(p_title, p_description);
  PERFORM "form_check_settings"(p_purpose, p_starter, p_subject, p_review);
  INSERT INTO "form_templates" ("id", "organization_id", "title", "description", "purpose", "family", "starter", "subject", "review",
                                "status", "created_by_id", "updated_at")
  VALUES (v_id, v_org, btrim(p_title), NULLIF(btrim(p_description), ''), p_purpose, 'INTERNAL', p_starter, p_subject, p_review,
          'DRAFT', "app_user_id"(), now());
  RETURN v_id;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_form_update_template"(p_template UUID, p_title TEXT, p_description TEXT, p_starter TEXT, p_subject TEXT,
                                           p_review TEXT) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_archived' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_title"(p_title, p_description);
  PERFORM "form_check_settings"(v_t."purpose", p_starter, p_subject, p_review);
  UPDATE "form_templates" SET "title" = btrim(p_title), "description" = NULLIF(btrim(p_description), ''), "starter" = p_starter,
    "subject" = p_subject, "review" = p_review, "updated_at" = now()
  WHERE "id" = v_t."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Replaces the working copy with the given list (position = order in the list). Published versions are not touched.
CREATE FUNCTION "app_form_save_fields"(p_template UUID, p_fields JSONB) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_archived' USING ERRCODE = 'P0001';
  END IF;
  PERFORM "form_check_fields"(p_fields);
  DELETE FROM "form_fields" ff
  WHERE ff."template_id" = v_t."id" AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_fields) f WHERE f->>'key' = ff."key");
  INSERT INTO "form_fields" ("id", "organization_id", "template_id", "key", "label", "description", "type", "required", "options",
                             "config", "position", "updated_at")
  SELECT gen_random_uuid(), v_t."organization_id", v_t."id", f.value->>'key', btrim(f.value->>'label'),
         NULLIF(btrim(f.value->>'description'), ''), (f.value->>'type')::"FieldType",
         COALESCE((f.value->>'required')::boolean, false) AND f.value->>'type' <> 'SECTION',
         CASE WHEN jsonb_typeof(f.value->'options') = 'array' THEN f.value->'options' END,
         COALESCE(NULLIF(f.value->'config', 'null'::jsonb), '{}'::jsonb), (f.ordinality - 1)::int, now()
  FROM jsonb_array_elements(p_fields) WITH ORDINALITY f
  ON CONFLICT ("template_id", "key") DO UPDATE SET
    "label" = EXCLUDED."label", "description" = EXCLUDED."description", "type" = EXCLUDED."type", "required" = EXCLUDED."required",
    "options" = EXCLUDED."options", "config" = EXCLUDED."config", "position" = EXCLUDED."position", "updated_at" = now();
  UPDATE "form_templates" SET "has_unpublished_changes" = ("current_version_id" IS NOT NULL), "updated_at" = now() WHERE "id" = v_t."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Freezes the working copy as the next version; returns its number. The template row stays locked until the end, so a
-- second publish of the same template waits and becomes the version after.
CREATE FUNCTION "app_form_publish"(p_template UUID) RETURNS INTEGER AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
  v_fields JSONB;
  v_number INT;
  v_version UUID := gen_random_uuid();
BEGIN
  IF v_t."status" = 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_archived' USING ERRCODE = 'P0001';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('key', ff."key", 'label', ff."label", 'description', ff."description", 'type', ff."type",
                                               'required', ff."required", 'options', ff."options", 'config', COALESCE(ff."config", '{}'::jsonb))
                            ORDER BY ff."position", ff."key"), '[]'::jsonb)
  INTO v_fields FROM "form_fields" ff WHERE ff."template_id" = v_t."id";
  PERFORM "form_check_fields"(v_fields);
  PERFORM "form_check_publish"(v_t, v_fields);
  SELECT COALESCE(max(v."number"), 0) + 1 INTO v_number
  FROM "form_template_versions" v WHERE v."organization_id" = v_t."organization_id" AND v."template_id" = v_t."id";
  INSERT INTO "form_template_versions" ("id", "organization_id", "template_id", "number", "fields", "published_by_id")
  VALUES (v_version, v_t."organization_id", v_t."id", v_number, v_fields, "app_user_id"());
  UPDATE "form_templates" SET "current_version_id" = v_version, "status" = 'PUBLISHED', "has_unpublished_changes" = false,
    "updated_at" = now()
  WHERE "id" = v_t."id";
  RETURN v_number;
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- No new work can start on an archived form; work already started (later steps) finishes on its own version.
CREATE FUNCTION "app_form_archive"(p_template UUID) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  UPDATE "form_templates" SET "status" = 'ARCHIVED', "updated_at" = now() WHERE "id" = v_t."id" AND "status" <> 'ARCHIVED';
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE FUNCTION "app_form_restore"(p_template UUID) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."status" <> 'ARCHIVED' THEN
    RAISE EXCEPTION 'form_not_archived' USING ERRCODE = 'P0001';
  END IF;
  UPDATE "form_templates" SET "status" = CASE WHEN "current_version_id" IS NULL THEN 'DRAFT' ELSE 'PUBLISHED' END::"FormStatus",
    "updated_at" = now()
  WHERE "id" = v_t."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Only a form that was never published may be deleted (its fields go with it). A published form keeps its versions.
CREATE FUNCTION "app_form_delete_template"(p_template UUID) RETURNS void AS $$
DECLARE
  v_t "form_templates" := "form_lock"(p_template);
BEGIN
  IF v_t."current_version_id" IS NOT NULL OR EXISTS (
       SELECT 1 FROM "form_template_versions" v WHERE v."organization_id" = v_t."organization_id" AND v."template_id" = v_t."id") THEN
    RAISE EXCEPTION 'form_published_cannot_delete' USING ERRCODE = 'P0001';
  END IF;
  DELETE FROM "form_templates" WHERE "id" = v_t."id";
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ---------------------------------------------------------------------------
-- 7. Rights on the functions
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION "guard_form_template"(), "block_form_version_changes"(), "block_form_version_truncate"(),
  "guard_job_application_form"(), "form_require"(TEXT), "form_lock"(UUID), "form_check_title"(TEXT, TEXT),
  "form_check_settings"("FormPurpose", TEXT, TEXT, TEXT), "form_check_fields"(JSONB), "form_check_publish"("form_templates", JSONB)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION "app_form_create_template"(TEXT, TEXT, TEXT, "FormPurpose", TEXT, TEXT, TEXT),
  "app_form_update_template"(UUID, TEXT, TEXT, TEXT, TEXT, TEXT), "app_form_save_fields"(UUID, JSONB), "app_form_publish"(UUID),
  "app_form_archive"(UUID), "app_form_restore"(UUID), "app_form_delete_template"(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app_form_create_template"(TEXT, TEXT, TEXT, "FormPurpose", TEXT, TEXT, TEXT),
  "app_form_update_template"(UUID, TEXT, TEXT, TEXT, TEXT, TEXT), "app_form_save_fields"(UUID, JSONB), "app_form_publish"(UUID),
  "app_form_archive"(UUID), "app_form_restore"(UUID), "app_form_delete_template"(UUID) TO hr_runtime;

COMMIT;
