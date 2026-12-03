# Form Builder, step 1: shared builder (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HR (Super Admin, HR Manager) can create internal form templates, edit their fields, preview them, publish frozen numbered versions, and archive, restore or delete them. This is the base for audits, checks and vouchers in later steps.

**Architecture:**
- The existing `form_templates` and `form_fields` tables are extended, and a new immutable `form_template_versions` table is added.
- Every change goes through `app_form_*` SECURITY DEFINER functions that check `form:manage` in SQL. The app account keeps SELECT only, on every form table.
- One pure module, `src/lib/forms/fields.ts`, holds the field rules, used by the builder, preview and later steps. The SQL re-checks structure on publish.
- UI under `src/app/(app)/forms`, components in `src/components/forms`.

**Tech Stack:** Next.js 16 App Router (server components and Server Actions), Prisma 7 with PostgreSQL 17 RLS, Zod-free pure parsers (as in the other modules), Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-form-builder-design.md`, approved 28 Nov 2026 with every decision on its default. This plan covers §10 step 1 only: §4 in full, plus the grants discipline of §6.1 and the `job_openings` family guard of §4.3.

## Global Constraints
- **Test database only** (`hr_recruitment_test`). **Ask the owner before applying each migration to the test DB.** Run migrations with the scratchpad `migrate-test.cjs`, which refuses any other DB. No real DB, no commit, no push without the owner's OK.
- **Applied migrations are never edited.** Enum `ADD VALUE` statements go in their own migration, before `BEGIN`; any SQL using the new values goes in a later migration.
- **Three roles only.** Authorise by permission key, in the app (`requirePermission`) and in SQL (`app_has_permission`). Never by role name.
- **Every definer function** follows these rules:
  - `SET search_path = pg_catalog, public, pg_temp`;
  - `REVOKE ALL … FROM PUBLIC`, then `GRANT EXECUTE … TO hr_runtime` (entry functions only, never helpers);
  - organisation from `app_org_id()`;
  - a foreign or missing id gives `not_found`;
  - lock the template row `FOR UPDATE` before any change.
- **Grants discipline (design §6.1).** Each migration that creates or reshapes a table ends with `REVOKE INSERT, UPDATE, DELETE, TRUNCATE … FROM hr_runtime`. `prisma/sql/m1-02-runtime-privileges.sql` repeats these revokes.
- **Field and form limits (design §4.2):**
  - at most 60 fields per form and at most 5 file fields;
  - SHORT_TEXT up to 200 characters, LONG_TEXT up to 4000;
  - AMOUNT is `"1234.50"`, with 2 decimals, > 0 and ≤ 10,00,000;
  - RATING scale 5 by default (allowed 3–10);
  - FILE_UPLOAD `maxFiles` ≤ 3, `kinds` ⊆ {photo, pdf};
  - title 1–120 characters, description ≤ 1000, label 1–200, field description ≤ 500, option label 1–100, at most 30 options.
- **Keys:** a field key matches `^[a-z][a-z0-9_]{0,39}$`, is unique within a form, and keeps its type in every later version.
- **Step 1 is internal only:** `family = 'INTERNAL'`. Creating a RECRUITMENT template is refused (`form_family_not_available`) until step 4. `RESUME_UPLOAD` is refused in internal forms.
- **Voucher templates** (`purpose = VOUCHER`):
  - `review = 'APPROVAL'` and `starter = 'STAFF_STARTS'`;
  - publish requires exactly one field with `config.role = 'voucher_amount'` (type AMOUNT), plus fields with roles `voucher_date` (DATE), `voucher_description` (SHORT_TEXT or LONG_TEXT), `voucher_category` (DROPDOWN) and `voucher_receipt` (FILE_UPLOAD, required) (D12).
  - `review = 'APPROVAL'` is allowed only for VOUCHER.
- **No answer text in audit metadata.** Audit metadata carries ids, the purpose, counts and version numbers only.

## Review Focus
1. **Two HR users publish the same template at the same time.** Both succeed, getting versions n+1 and n+2, with no error page. *(Test in Task 3.)*
2. **Editing fields after publishing.** The published version's snapshot is unchanged; only `has_unpublished_changes` turns on. *(Test in Task 3.)*
3. **Reusing a key with a different type in a later version.** Publish is refused with a clear message. *(Test in Tasks 2 and 3.)*
4. **An archived template.** Saving fields and publishing are refused. Restore brings back the same working copy, and new versions continue the numbering. *(Test in Task 3.)*
5. **Ids from another organisation, and Employees.** Every function answers `not_found` for another organisation's template. An Employee can read no template rows, and the Forms menu and pages are refused. *(Tests in Tasks 3, 4 and 5.)*

---

### Task 1: Enum values (migration 1 of 2)

**Files:**
- Create: `prisma/migrations/20261128000000_form_builder_enums/migration.sql`
- Modify: `prisma/schema.prisma` (enums `FormPurpose`, `FieldType`)
- Test: `tests/db/form-builder.test.ts` (new; scaffold copied from `tests/db/tasks-service.test.ts`: owner and runtime clients, two organisations, and users sa, hr, emp, hrB with `giveSession`; cleanup deletes `form_template_versions`, `form_fields`, `form_templates` for the test organisations, then the usual org, user and session clean-up)

**Interfaces:**
- Produces: `FormPurpose` gains `OUTLET_AUDIT`, `SUPERVISION_CHECK`, `VOUCHER`, `GENERAL`. `FieldType` gains `AMOUNT`, `SECTION`.

- [ ] **Step 1: Write the failing test** in `tests/db/form-builder.test.ts`

```ts
it("knows the internal purposes and the new field types", async () => {
  const labels = async (t: string) => (await raw.query(`SELECT unnest(enum_range(NULL::"${t}"))::text AS v`)).rows.map((r) => r.v);
  expect(await labels("FormPurpose")).toEqual(expect.arrayContaining(["OUTLET_AUDIT", "SUPERVISION_CHECK", "VOUCHER", "GENERAL"]));
  expect(await labels("FieldType")).toEqual(expect.arrayContaining(["AMOUNT", "SECTION"]));
});
```

- [ ] **Step 2: Run it.**
  - Run: `npx vitest run tests/db/form-builder.test.ts`
  - Expected: FAIL, because the labels are missing.
- [ ] **Step 3: Write the migration.**
  - Six `ALTER TYPE … ADD VALUE IF NOT EXISTS …;` lines, with **no BEGIN/COMMIT**.
  - A header comment explaining why (like `20261124000000_tasks`).
  - Add the same values to `prisma/schema.prisma`, then run `npx prisma generate`.
- [ ] **Step 4: STOP and ask the owner** before applying migration 1 to the test DB. Then apply it with `node <scratchpad>/migrate-test.cjs deploy`.
  - Expected: "1 migration applied", and `migrate status` is up to date.
- [ ] **Step 5: Run the test again.**
  - Run: `npx vitest run tests/db/form-builder.test.ts`
  - Expected: PASS.

### Task 2: Pure field rules

**Files:**
- Create: `src/lib/forms/fields.ts`
- Create: `src/lib/forms/messages.ts` (DB refusal codes to messages)
- Test: `tests/forms/fields.test.ts`

**Interfaces:**
- Produces:
  - `FIELD_TYPES` (the 16 types) and `FIELD_TYPE_LABELS`.
  - Types:
    - `FormFamily = "INTERNAL" | "RECRUITMENT"`;
    - `InternalPurpose = "OUTLET_AUDIT" | "SUPERVISION_CHECK" | "VOUCHER" | "GENERAL"`;
    - `Starter = "HR_ASSIGNS" | "STAFF_STARTS"`;
    - `Subject = "OUTLET" | "EMPLOYEE" | "OUTLET_AND_EMPLOYEE" | "NONE"`;
    - `Review = "NONE" | "HR_REVIEW" | "APPROVAL"`;
    - `VoucherRole = "voucher_amount" | "voucher_date" | "voucher_description" | "voucher_category" | "voucher_receipt"`;
    - `FieldDef = { key: string; label: string; description: string | null; type: FieldType; required: boolean; options: { key: string; label: string }[] | null; config: FieldConfig }`;
    - `FieldConfig = { maxLength?: number; min?: number; max?: number; integer?: boolean; minDate?: string; maxDate?: string; minChoices?: number; maxChoices?: number; scale?: number; maxFiles?: number; kinds?: ("photo" | "pdf")[]; role?: VoucherRole }`.
  - `parseTemplateInput(raw: Record<string, unknown>): Parsed<TemplateInput>`, where `TemplateInput = { title; description: string | null; purpose: InternalPurpose; starter: Starter; subject: Subject; review: Review }`. It applies the voucher rule (`review` APPROVAL only for VOUCHER; VOUCHER forces APPROVAL and STAFF_STARTS).
  - `parseFieldDefs(raw: unknown): Parsed<FieldDef[]>`: shape, limits, key pattern, duplicate keys, options. Keys come back trimmed and lower-case; SECTION gets `required = false`.
  - `publishProblems(fields: FieldDef[], purpose: InternalPurpose, publishedTypes: Record<string, FieldType>): string[]`: empty means OK. It covers: no answerable field, too many fields or file fields, `RESUME_UPLOAD` in an internal form, a key whose type changed, and missing or duplicate voucher roles.
  - `validateAnswer(field: FieldDef, value: unknown): string | null`: an error message or null. Used by the preview now, and by submissions later.
  - `slugKey(label: string, taken: Set<string>): string`: builds a key from a label for the editor.
  - `formRefusal(message: string): string | null` and `FORM_DB_MESSAGES: Record<string, string>` in `messages.ts`. They cover these codes: `not_found`, `form_family_not_available`, `form_archived`, `form_not_archived`, `form_published_cannot_delete`, `form_no_fields`, `form_too_many_fields`, `form_too_many_file_fields`, `form_bad_field`, `form_duplicate_key`, `form_key_type_changed`, `form_voucher_fields_missing`, `form_field_not_allowed`, `form_title_invalid`, `form_bad_option`, `form_bad_settings`.

- [ ] **Step 1: Write the failing tests** in `tests/forms/fields.test.ts`. Use the values from the Global Constraints.

```ts
const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef =>
  ({ label: o.key, description: null, required: false, options: null, config: {}, ...o });

it("accepts a valid list and normalises keys", () => {
  const r = parseFieldDefs([{ key: " Opening_Time ", label: "Opened at", type: "SHORT_TEXT", required: true }]);
  expect(r).toEqual({ ok: true, value: [expect.objectContaining({ key: "opening_time", required: true })] });
});
it("refuses bad keys, duplicate keys, too many fields and choice fields without options", () => {
  expect(parseFieldDefs([f({ key: "1abc", type: "SHORT_TEXT" })]).ok).toBe(false);
  expect(parseFieldDefs([f({ key: "a", type: "YES_NO" }), f({ key: "a", type: "DATE" })]).ok).toBe(false);
  expect(parseFieldDefs(Array.from({ length: 61 }, (_, i) => f({ key: `q${i}`, type: "YES_NO" }))).ok).toBe(false);
  expect(parseFieldDefs([f({ key: "c", type: "DROPDOWN" })]).ok).toBe(false);
});
it("publish: needs an answerable field, keeps key types, forbids résumé uploads in internal forms", () => {
  expect(publishProblems([f({ key: "h", type: "SECTION" })], "GENERAL", {})).toContain("Add at least one question.");
  expect(publishProblems([f({ key: "q", type: "NUMBER" })], "GENERAL", { q: "SHORT_TEXT" })).toEqual([expect.stringMatching(/q.*type/i)]);
  expect(publishProblems([f({ key: "cv", type: "RESUME_UPLOAD" })], "GENERAL", {})).not.toEqual([]);
  expect(publishProblems(Array.from({ length: 6 }, (_, i) => f({ key: `p${i}`, type: "FILE_UPLOAD", config: { maxFiles: 1, kinds: ["photo"] } })), "OUTLET_AUDIT", {})).not.toEqual([]);
});
it("publish: a voucher needs exactly one amount and every voucher role", () => {
  const voucher = [
    f({ key: "amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } }),
    f({ key: "spent_on", type: "DATE", required: true, config: { role: "voucher_date" } }),
    f({ key: "what", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } }),
    f({ key: "category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } }),
    f({ key: "receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } }),
  ];
  expect(publishProblems(voucher, "VOUCHER", {})).toEqual([]);
  expect(publishProblems(voucher.slice(1), "VOUCHER", {})).not.toEqual([]);
  expect(publishProblems([...voucher, f({ key: "amount2", type: "AMOUNT", config: { role: "voucher_amount" } })], "VOUCHER", {})).not.toEqual([]);
});
it("checks answers by type", () => {
  expect(validateAnswer(f({ key: "a", type: "AMOUNT", required: true }), "1234.50")).toBeNull();
  for (const bad of ["0", "-1", "12.345", "1000000.01", "abc", ""]) expect(validateAnswer(f({ key: "a", type: "AMOUNT", required: true }), bad)).not.toBeNull();
  expect(validateAnswer(f({ key: "r", type: "RATING", config: { scale: 5 } }), 6)).not.toBeNull();
  expect(validateAnswer(f({ key: "c", type: "CHECKBOXES", options: [{ key: "x", label: "X" }] }), ["x", "y"])).not.toBeNull();
  expect(validateAnswer(f({ key: "d", type: "DATE" }), "2026-02-30")).not.toBeNull();
  expect(validateAnswer(f({ key: "t", type: "SHORT_TEXT" }), "x".repeat(201))).not.toBeNull();
  expect(validateAnswer(f({ key: "o", type: "SHORT_TEXT" }), "")).toBeNull(); // optional and empty
});
it("template settings: approval only for vouchers, vouchers always approval and staff-started", () => {
  expect(parseTemplateInput({ title: "Petty cash", purpose: "VOUCHER", starter: "HR_ASSIGNS", subject: "OUTLET", review: "NONE" }))
    .toEqual({ ok: true, value: expect.objectContaining({ review: "APPROVAL", starter: "STAFF_STARTS" }) });
  expect(parseTemplateInput({ title: "Audit", purpose: "OUTLET_AUDIT", starter: "HR_ASSIGNS", subject: "OUTLET", review: "APPROVAL" }).ok).toBe(false);
});
it("makes keys from labels without clashes", () => {
  expect(slugKey("Floor is clean?", new Set())).toBe("floor_is_clean");
  expect(slugKey("Floor is clean?", new Set(["floor_is_clean"]))).toBe("floor_is_clean_2");
});
```

- [ ] **Step 2: Run them.**
  - Run: `npx vitest run tests/forms/fields.test.ts`
  - Expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/lib/forms/fields.ts` and `src/lib/forms/messages.ts`.**
  - Pure code: no `server-only`, no database. Reuse `isDay` and `Parsed` from `src/lib/attendance/rules.ts`.
  - `formRefusal` uses a word-boundary match over the code list, like `taskRefusal`.
- [ ] **Step 4: Run them again.**
  - Run: `npx vitest run tests/forms/fields.test.ts`
  - Expected: PASS.

### Task 3: Definitions schema and functions (migration 2 of 2)

**Files:**
- Create: `prisma/migrations/20261128000100_form_builder_definitions/migration.sql`
- Modify: `prisma/schema.prisma`:
  - `FormTemplate`: add `family String`, `starter String?`, `subject String?`, `review String?`, `hasUnpublishedChanges Boolean @default(false) @map("has_unpublished_changes")`, `currentVersionId String? @map("current_version_id")`, and the relation to `FormTemplateVersion`;
  - new model `FormTemplateVersion` (`form_template_versions`).
- Modify: `prisma/sql/m1-02-runtime-privileges.sql`: add the form-table revokes after its grants.
- Modify: `tests/db/security-hardening.test.ts`: add the new definer functions to `DEFINER_FUNCTIONS`. Entry functions `app_form_*` → `true`; helpers `form_*` → `false`.
- Test: `tests/db/form-builder.test.ts`

**Interfaces:**
- Consumes: the enum values from Task 1.
- Produces these SQL entry functions, all requiring `form:manage` (refusing with `not allowed` / 42501 otherwise):

| Function | Returns | Refusal codes |
|---|---|---|
| `app_form_create_template(p_title TEXT, p_description TEXT, p_family TEXT, p_purpose "FormPurpose", p_starter TEXT, p_subject TEXT, p_review TEXT)` | UUID | `form_family_not_available` (RECRUITMENT), `form_title_invalid`, `form_bad_settings` |
| `app_form_update_template(p_template UUID, p_title TEXT, p_description TEXT, p_starter TEXT, p_subject TEXT, p_review TEXT)` | void | — (family and purpose are fixed) |
| `app_form_save_fields(p_template UUID, p_fields JSONB)` | void | `form_archived`; `form_bad_field`, `form_duplicate_key`, `form_bad_option`, `form_too_many_fields` |
| `app_form_publish(p_template UUID)` | INT (the new version number) | `form_archived`, `form_no_fields`, `form_too_many_file_fields`, `form_key_type_changed`, `form_voucher_fields_missing`, `form_field_not_allowed` |
| `app_form_archive(p_template UUID)` | void | — |
| `app_form_restore(p_template UUID)` | void | `form_not_archived` |
| `app_form_delete_template(p_template UUID)` | void | `form_published_cannot_delete` |

Notes on the functions:
- `app_form_save_fields` replaces the working copy from an array of `FieldDef`-shaped objects, with positions taken from the array order. It upserts by key, deletes absent keys and sets `has_unpublished_changes = true`.
- `app_form_publish`:
  1. locks the template;
  2. runs the structural checks;
  3. inserts version `coalesce(max(number), 0) + 1` with the `fields` snapshot (an ordered JSON array of the `FieldDef` shape);
  4. sets `current_version_id` and `status = 'PUBLISHED'`;
  5. clears `has_unpublished_changes`.
- `app_form_archive` and `app_form_restore` switch `status` between ARCHIVED and PUBLISHED. A template that was never published goes back to DRAFT.

Schema contents:
- **Columns and checks:**
  - `family IN ('INTERNAL','RECRUITMENT')`, with existing rows backfilled to `'RECRUITMENT'` (there are none);
  - a purpose-family CHECK;
  - starter, subject and review CHECKs; for INTERNAL all three are NOT NULL;
  - `review = 'APPROVAL'` ⇔ `purpose = 'VOUCHER'`.
- **Version table:** unique `(organization_id, template_id, number)` and `(organization_id, template_id, id)`. The FK from `current_version_id` uses the column list `(organization_id, id, current_version_id)` → versions `(organization_id, template_id, id)`.
- **Triggers:**
  - `form_templates_family_fixed`: blocks changes to family and purpose;
  - `form_template_versions_frozen`: blocks UPDATE and any DELETE that is not a cascade from the template (`pg_trigger_depth() > 1`);
  - `job_openings_form_family`: `application_form_id` must point at a RECRUITMENT template.
- **Policies:** drop `hr_same_org` on `form_templates` and `form_fields`. Add SELECT-only policies: same organisation and `app_has_permission('form:read')`. The same applies to `form_template_versions`, with RLS enabled.
- **Grants:**
  - `REVOKE INSERT, UPDATE, DELETE, TRUNCATE` on all six form tables from `hr_runtime`;
  - `GRANT SELECT` on `form_templates`, `form_fields` and `form_template_versions`;
  - `form_assignments`, `form_submissions` and `form_answers` keep their existing HR SELECT policy and have no DML.
- **Helpers (not granted):** `form_require(p_key)` and `form_lock(p_template)`, following `task_require` and `task_lock`.

- [ ] **Step 1: Write the failing DB tests** in `tests/db/form-builder.test.ts`. Call the functions as `hr_runtime` with real sessions, through `staffDb(db, ctx.hr).$queryRaw`. The cases:
  - **Create, save, publish:** `app_form_create_template(…'INTERNAL','OUTLET_AUDIT','HR_ASSIGNS','OUTLET','HR_REVIEW')` returns an id. `app_form_save_fields` with two fields, then `app_form_publish`, returns 1. The `fields` of version 1 equal the saved list, and `has_unpublished_changes` is false.
  - **Edit after publish (Review Focus 2):** save fields again. Version 1's snapshot is unchanged, and `has_unpublished_changes` is true.
  - **Concurrent publish (Review Focus 1):** two connections publish the same template at once → `{2, 3}`, with no error.
  - **Key type kept (Review Focus 3):** change field `q` from SHORT_TEXT to NUMBER and publish → `form_key_type_changed`.
  - **Archive and restore (Review Focus 4):**
    - archive, then `app_form_save_fields` → `form_archived`, and `app_form_publish` → `form_archived`;
    - restore → PUBLISHED, with the working copy unchanged;
    - the next publish gives `max + 1`.
  - **Delete:** a published template → `form_published_cannot_delete`. A never-published draft deletes, and its fields go with it.
  - **Families and purposes:**
    - `p_family = 'RECRUITMENT'` → `form_family_not_available`;
    - VOUCHER with review HR_REVIEW → `form_bad_settings`;
    - VOUCHER without the voucher roles → `form_voucher_fields_missing`.
  - **Isolation (Review Focus 5):**
    - `hrB` calling any function on organisation A's template → `not_found`;
    - an Employee → `not allowed` on every function;
    - an Employee's `staffDb` sees 0 rows in all three definition tables;
    - an Employee's direct `INSERT INTO form_templates` → permission denied.
  - **Grants:**
    - `information_schema.table_privileges` shows no INSERT, UPDATE, DELETE or TRUNCATE for `hr_runtime` on any of the six form tables;
    - a direct `UPDATE form_template_versions` as the owner raises the frozen-trigger error.
  - **Job link guard:** setting `job_openings.application_form_id` to an INTERNAL template is refused.
- [ ] **Step 2: Run them.**
  - Run: `npx vitest run tests/db/form-builder.test.ts`
  - Expected: FAIL (the functions don't exist).
- [ ] **Step 3: Write the migration** as described above, inside `BEGIN … COMMIT`. The header comment cites the design sections. Update `schema.prisma`, then run `npx prisma generate`.
- [ ] **Step 4: STOP and ask the owner** before applying migration 2 to the test DB. Then apply it with `migrate-test.cjs deploy`, and check `migrate diff`: empty against the schema.
- [ ] **Step 5: Run the tests again.**
  - Run: `npx vitest run tests/db/form-builder.test.ts tests/db/security-hardening.test.ts`
  - Expected: PASS.

### Task 4: Template service

**Files:**
- Create: `src/lib/forms/templates.ts` (`import "server-only"`)
- Test: `tests/db/form-templates-service.test.ts`

**Interfaces:**
- Consumes: Task 2 (`parseTemplateInput`, `parseFieldDefs`, `publishProblems`, `formRefusal`, `FORM_DB_MESSAGES`) and the Task 3 functions.
- Produces:
  - `FormDeps = AppDeps` (db, now, writeAudit, client).
  - `TemplateListItem = { id; title; purpose; status: "DRAFT" | "PUBLISHED" | "ARCHIVED"; currentVersion: number | null; hasUnpublishedChanges: boolean; fieldCount: number; updatedAt: Date }`.
  - `TemplateDetail = TemplateListItem & { description: string | null; family: "INTERNAL"; starter; subject; review; fields: FieldDef[]; versions: { id: string; number: number; publishedAt: Date; publishedBy: string | null }[] }`.
  - Reads, each requiring `form:read`:
    - `listTemplates(rawDb: Db, ctx: AuthContext, filter: { status?: "ACTIVE" | "ARCHIVED" }): Promise<TemplateListItem[]>`;
    - `getTemplate(rawDb, ctx, id): Promise<TemplateDetail>`, which throws `notFound("That form")`;
    - `getVersionFields(rawDb, ctx, templateId, versionNumber | null): Promise<{ title; fields: FieldDef[]; label: string }>`. `null` means the working copy. Used by the preview.
  - Writes, each requiring `form:manage`, each running in one transaction through `staffDb(...).$transaction` and writing an audit line `form.template_created | form.template_updated | form.fields_saved | form.published | form.archived | form.restored | form.template_deleted` with metadata `{ purpose, version?, fieldCount? }` only:
    - `createTemplate(deps: FormDeps, ctx, input: TemplateInput): Promise<string>`;
    - `updateTemplate(deps, ctx, id, input: Omit<TemplateInput, "purpose">): Promise<void>`;
    - `saveFields(deps, ctx, id, fields: FieldDef[]): Promise<void>`;
    - `publishTemplate(deps, ctx, id): Promise<number>`. It runs `publishProblems` first, using the published key types from the last version, and throws `invalid(problems.join(" "))`. The SQL re-checks.
    - `archiveTemplate`, `restoreTemplate`, `deleteTemplate(deps, ctx, id): Promise<void>`.
  - Database refusals are mapped with a `friendly()` and `run()` pair, copied from `tasks.ts`: `not_found` → `notFound("That form")`; `form_archived`, `form_published_cannot_delete` and `form_not_archived` → `conflict`; the rest → `invalid`.

- [ ] **Step 1: Write the failing service tests.**
  - **Employee refused:** an Employee gets `ForbiddenError` from every function.
  - **Full sequence:** HR creates a template, saves fields, publishes (version 1), edits (`hasUnpublishedChanges` true), publishes (version 2). `getVersionFields(…, 1)` still returns the version 1 fields.
  - **Publish problems:** a voucher missing its roles is refused with `RecruitmentError` code `invalid`, with the message from `publishProblems`.
  - **Audit:** one audit row per write. The metadata never contains field labels.
  - **Another organisation:** `hrB` calling `getTemplate` on organisation A's id → `not_found`.
- [ ] **Step 2: Run them.**
  - Run: `npx vitest run tests/db/form-templates-service.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `src/lib/forms/templates.ts`.**
- [ ] **Step 4: Run them again.**
  - Run: `npx vitest run tests/db/form-templates-service.test.ts`
  - Expected: PASS.

### Task 5: Builder screens, preview and menu

**Files:**
- Modify: `src/lib/navigation.ts`: `forms` → `status: "available"` (still `requiresAny: ["form:read"]`).
- Modify: `tests/auth/navigation.test.ts`: the released list and the HR list include `forms`; `perms("form:read")` → `["dashboard", "forms"]`; the Employee list is unchanged.
- Create: `src/app/(app)/forms/page.tsx`
  - The list of active templates, with a "Show archived" toggle.
  - Columns: title, purpose, status, "v2 · unpublished changes".
  - A "New form" button for `form:manage`.
- Create: `src/app/(app)/forms/new/page.tsx`: the details form (title, description, purpose, then starter, subject and review, with voucher defaults locked).
- Create: `src/app/(app)/forms/[templateId]/page.tsx`
  - Details, the field editor, a versions list, and the Publish / Archive / Restore / Delete buttons, each shown only when the status allows it.
  - Read-only for `form:read` without `form:manage`.
- Create: `src/app/(app)/forms/[templateId]/preview/page.tsx`
  - Renders `?version=N`, or the working copy, with `FormRenderer`.
  - A banner says "Preview: nothing is saved".
- Create: `src/app/(app)/forms/actions.ts` (`"use server"`)
  - `createTemplateAction`, `updateTemplateAction`, `saveFieldsAction` (reads a hidden `fields` JSON input and runs `parseFieldDefs` before the service), `publishAction`, `archiveAction`, `restoreAction`, `deleteAction`.
  - Each starts with `signedInAction()` and converts errors with `actionFailure()`, as `src/app/(app)/tasks/actions.ts` does.
- Create: `src/components/forms/field-editor.tsx` (`"use client"`)
  - Holds the field list in state: add a field by type, edit label, key (auto-filled with `slugKey` until edited), required, description and the type-specific config. Option rows for DROPDOWN, RADIO and CHECKBOXES. The voucher role picker appears only when the purpose is VOUCHER.
  - Move up or down, remove.
  - Submits the list as JSON to `saveFieldsAction`.
  - Shows `parseFieldDefs` errors inline before submitting.
- Create: `src/components/forms/form-renderer.tsx` (`"use client"`)
  - Props: `{ fields: FieldDef[]; mode: "preview" }`.
  - Renders every type, including SECTION as a heading and AMOUNT as a ₹ input. File inputs are disabled in preview.
  - "Check answers" runs `validateAnswer` on each field and shows the messages; nothing is sent.
  - Later steps add the "fill in" mode.
- Create: `src/components/forms/form-bits.tsx`: `FormsNav`, `PurposeBadge`, `StatusBadge`, `PURPOSE_LABELS`.

**Interfaces:**
- Consumes: the Task 4 service and the Task 2 rules.
- Produces: `FormRenderer` and `FieldEditor` for steps 2–5.

- [ ] **Step 1: Update the navigation tests** as listed under Files.
  - Run: `npx vitest run tests/auth/navigation.test.ts`
  - Expected: FAIL.
- [ ] **Step 2: Implement the screens, actions and components.** Read `node_modules/next/dist/docs/` for the Server Actions and `PageProps` pages before writing them. Then run `npx next typegen`.
- [ ] **Step 3: Run the checks.**
  - Run: `npx vitest run tests/auth/navigation.test.ts && npx tsc --noEmit -p . && npm run lint`
  - Expected: all pass.
- [ ] **Step 4: Check it in the browser** on the test site (`hr-dev-testdb`, port 3001), signed in as the HR Manager from `.claude/test-accounts.local.txt` (never repeat the credentials).
  1. Create "Opening checklist" (OUTLET_AUDIT, outlet, HR review).
  2. Add a SECTION, YES_NO, RATING, a photo FILE_UPLOAD and LONG_TEXT. Save.
  3. Preview, and check that "Check answers" flags a missing required answer. Publish (v1).
  4. Edit a label, and see "unpublished changes" while v1 is unchanged in preview. Publish (v2).
  5. Archive, then restore.
  6. Create a voucher template and see publish refused until the five roles exist.
  7. Sign in as an Employee: no Forms menu item, and `/forms` shows "no access".
  8. Check the server log for errors, and take screenshots of the list, the editor and the preview.

### Task 6: Whole-step verification and review
- [ ] Run `npx vitest run` twice. Expected: all green both times, with the counts recorded.
- [ ] Run `npx tsc --noEmit -p .` and `npm run lint`. Expected: clean.
- [ ] Run `migrate status` and `migrate diff` on the test DB through `migrate-test.cjs`. Expected: up to date, and an empty diff.
- [ ] Run an independent review: a read-only `cafeos-reviewer` workflow over the migration, the functions, the service and the actions, with the Review Focus list. Confirm each finding before fixing it. Each fix gets a test that failed first, then the full suite runs again.
- [ ] Update the memory file `form-builder-milestone.md` with the step 1 status. Then **ask the owner** about committing. The real-database release is a separate approval.
