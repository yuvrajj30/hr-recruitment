# Voucher sign-off (step 3b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A voucher form can be "sign-off only". Such a voucher ends at Signed off, never goes to To pay, and only requires "what it was for".

**Architecture:**
- **On the form:** the template's existing `review` setting gains a value, `SIGN_OFF`, next to `APPROVAL`. A voucher form is APPROVAL ("Needs payment: yes") or SIGN_OFF ("Needs payment: no").
- **On each voucher:** when a voucher is started, the value is copied onto it as `internal_form_submissions.needs_payment`. Every later step reads the voucher's own flag, never the template.
- **Status:** a signed-off voucher reuses the APPROVED status and is final when `needs_payment` is false.
- **Changes:** one new migration (constraints and CREATE OR REPLACE of the step 3 functions) plus small changes to the rules, the service and the screens.

**Tech Stack:** Next.js 16 App Router, Prisma 7 with the pg adapter, PostgreSQL functions and RLS, Vitest.

**Spec:** docs/superpowers/specs/2026-12-02-voucher-sign-off-design.md (approved 3 Dec 2026, as written: signers stay the holders of `voucher:approve`).

## Global Constraints

- TEST DB only. Ask the owner before applying the migration. Never touch the real `hr_recruitment` database, and never edit an applied migration.
- Commits only with the owner's OK. Everything stays on `milestone-6-step3`.
- Existing vouchers and voucher forms keep working unchanged: existing vouchers get `needs_payment = true`, and existing voucher forms stay APPROVAL.
- Every step 3 rule still holds for sign-off:
  - VCH number;
  - `voucher_refuse_self` (nobody signs their own);
  - decisions bound to the revision (`stale_revision`);
  - append-only history;
  - lock order template FOR SHARE, then submission FOR UPDATE.
- Signers are the holders of `voucher:approve`. There is no new permission.
- UI wording:
  - "Needs payment" (Yes / No) on the voucher form settings;
  - status labels "Waiting for sign-off" and "Signed off";
  - button "Sign off";
  - line "Signed off by {name} on {date time}";
  - the date role reads "Date" on sign-off forms.
- A non-voucher form can never use APPROVAL or SIGN_OFF.

## Review Focus

1. **A form is switched while vouchers are in flight.** A published voucher form is switched from Needs payment to sign-off, or back. Vouchers already started keep their own mode. (Task 1 test.)
2. **A sign-off voucher has no amount.** Its notifications still have a body (no NULL from string concatenation), and the screens show no amount instead of crashing. (Task 1 test; Task 3 test.)
3. **Trying to pay or cancel a signed-off voucher.** Marking it paid, or HR cancelling it, is refused with `form_bad_transition`. (Task 1 test.)
4. **Signing your own voucher,** including one HR raised for an employee without a login. It is refused with `own_voucher`. (Task 1 test.)
5. **The queue.** Signed-off vouchers never appear in To pay and never collect in the uncapped open list. They go to Done. (Task 3 test.)

---

### Task 1: Database: SIGN_OFF forms and per-voucher needs_payment

**Files:**
- Create: `prisma/migrations/20261203000000_voucher_sign_off/migration.sql`
- Modify: `prisma/schema.prisma` (InternalFormSubmission: `needsPayment Boolean? @map("needs_payment")`)
- Test: `tests/db/vouchers-sign-off.test.ts` (new), using the helpers and setup style of `tests/db/vouchers.test.ts`

**Interfaces:**
- Produces:
  - template `review` may be `'SIGN_OFF'` (vouchers only);
  - the column `internal_form_submissions.needs_payment` (NOT NULL for vouchers, NULL otherwise);
  - `app_voucher_approve` on a sign-off voucher sends notification subject `Voucher {number} signed off`.
- Unchanged signatures: every app_* function keeps its signature (CREATE OR REPLACE only), so the security-hardening list doesn't change.

What the migration does, in one transaction:
- **form_templates.** Replace the constraint `form_templates_settings_check`: review may also be `SIGN_OFF`, and `(purpose = 'VOUCHER') = (review IN ('APPROVAL','SIGN_OFF'))`.
- **internal_form_submissions.**
  - Add `needs_payment BOOLEAN`.
  - Backfill `true` WHERE purpose = 'VOUCHER'.
  - Add CHECK `(purpose = 'VOUCHER') = (needs_payment IS NOT NULL)`.
- **internal_form_revisions.**
  - Drop `internal_form_revisions_voucher_check`.
  - Add CHECK `amount IS NULL OR (amount > 0 AND amount <= 1000000)`, so `amount` and `spent_on` may now be null independently.
- **check_voucher_revision.** For a payment voucher, behaviour is as today: both required and both must match the answers. For a sign-off voucher, each of `amount` and `spent_on` must equal its role answer when that answer is present, and must be NULL when it isn't. Otherwise it raises `voucher_amount_mismatch`.
- **form_check_settings:**
  - `(p_purpose = 'VOUCHER') <> (p_review IN ('APPROVAL','SIGN_OFF'))` is refused;
  - the review list includes `SIGN_OFF`.
- **form_check_publish.** For vouchers:
  - when review is `APPROVAL`, as today;
  - when review is `SIGN_OFF`:
    - `voucher_description` exactly once, required, SHORT_TEXT or LONG_TEXT;
    - each other role at most once, with the right type, and it may be optional;
    - at most one AMOUNT field.

  It raises `form_voucher_fields_missing` otherwise.
- **app_iform_start_own and app_voucher_raise_for.** Insert `needs_payment = (v_t.review = 'APPROVAL')` for vouchers, NULL otherwise.
- **app_iform_submit:**
  - the voucher branch is `IF v_t.review IN ('APPROVAL','SIGN_OFF')`, with status `PENDING_APPROVAL`;
  - "amount and date required" applies only when `v_s.needs_payment`;
  - for sign-off, the amount and date found (possibly NULL) are inserted;
  - the VOUCHER_SUBMITTED text reads "waiting for sign-off" when it is not a payment voucher.
- **app_iform_cancel:**
  - the raiser may cancel PENDING_APPROVAL for any voucher;
  - HR may cancel PENDING_APPROVAL for any voucher, and APPROVED only when `needs_payment`;
  - it uses `v_s.needs_payment`, not the template review, for vouchers.
- **app_voucher_approve.** For a sign-off voucher the subject is `Voucher {number} signed off`. For a payment voucher it is unchanged.
- **app_voucher_mark_paid.** Raises `form_bad_transition` when `NOT v_s.needs_payment`, checked before the stale check.
- **voucher_amount_text.** Unchanged. Instead, every caller builds its body with `COALESCE('Amount ' || voucher_amount_text(v_s) || '.', 'Open it to see the details.')` in approve, reject, request_changes and mark_paid.
- **Comments.** Each replaced function names the earlier migration it extends, as step 3 did.

- [ ] **Step 1: Write the failing DB tests** in `tests/db/vouchers-sign-off.test.ts`:
  - `"a voucher form may be sign-off; other forms may not"`:
    - creating or updating a VOUCHER template with review SIGN_OFF succeeds;
    - a GENERAL form with SIGN_OFF answers `form_bad_settings`.
  - `"sign-off forms publish with only a required description"`:
    - fields: a required SHORT_TEXT `voucher_description`, plus an optional AMOUNT `voucher_amount`. Publish succeeds.
    - without the description, publish answers `form_voucher_fields_missing`;
    - the same fields on an APPROVAL form answer `form_voucher_fields_missing`.
  - `"a sign-off voucher goes waiting → signed off and is final"`:
    - the employee starts the voucher (needs_payment = false) and submits it with no amount. Status is `PENDING_APPROVAL`, and the revision has amount NULL and spent_on NULL.
    - HR calls `app_voucher_approve`. Status is `APPROVED`, there is one `voucher_approvals` row, and the raiser's notification subject is `Voucher VCH-… signed off` with body `Open it to see the details.`
    - `app_voucher_mark_paid` answers `form_bad_transition`;
    - HR `app_iform_cancel` answers `form_bad_transition`.
  - `"a sign-off amount is kept when given"`: a submit with amount `"450"` stores revision amount `450.00` and spent_on NULL (no date field).
  - `"in-flight vouchers keep their mode when the form is switched"` (Review Focus 1):
    - start a payment voucher, then switch the template to SIGN_OFF;
    - the started voucher still has needs_payment = true, and submit without an amount answers `form_answer_invalid`;
    - a new voucher started now has false.
  - `"nobody signs their own sign-off voucher"` (Review Focus 4):
    - HR raises one via `app_voucher_raise_for` for a no-login employee;
    - that same HR's `app_voucher_approve` answers `own_voucher`.
  - `"existing vouchers are payment vouchers"`: every VOUCHER row created before the migration (the step 3 seed voucher in the test) has needs_payment = true, and non-vouchers have NULL.
- [ ] **Step 2: Run and see them fail.** Run `npx vitest run tests/db/vouchers-sign-off.test.ts`. Expected: FAIL (`form_bad_settings` on SIGN_OFF, or `needs_payment` does not exist).
- [ ] **Step 3: Write the migration and the schema field** as described above. Show the migration to the owner and ask before applying it to the TEST DB. Then apply it with the scratchpad `migrate-test.mjs deploy`, run `npx prisma generate`, and run `diff-test.mjs`. Expected: "This is an empty migration."
- [ ] **Step 4: Run the tests.** Run `npx vitest run tests/db/vouchers-sign-off.test.ts tests/db/vouchers.test.ts tests/db/vouchers-service.test.ts tests/db/internal-forms.test.ts tests/db/form-builder.test.ts tests/db/security-hardening.test.ts`. Expected: all pass.

### Task 2: Pure rules: settings, publish check, lifecycle, labels

**Files:**
- Modify: `src/lib/forms/fields.ts`
- Modify: `src/lib/forms/internal-rules.ts`
- Modify: `src/lib/forms/messages.ts`
- Test: `tests/forms/fields.test.ts`, `tests/forms/voucher-rules.test.ts`, `tests/forms/internal-rules.test.ts`

**Interfaces:**
- Produces:
  - `REVIEWS = ["NONE","HR_REVIEW","APPROVAL","SIGN_OFF"]`; `REVIEW_LABELS.SIGN_OFF = "Sign-off (vouchers)"`.
  - `parseTemplateInput(raw)` for VOUCHER: reads `raw.needsPayment` (`"yes"` gives APPROVAL, `"no"` gives SIGN_OFF; a missing value defaults to `"yes"`). A non-voucher with APPROVAL or SIGN_OFF gives `errors.review`.
  - `publishProblems(fields, purpose, publishedTypes, review: Review)`: a new 4th parameter, which every call site passes.
  - `voucherRoleLabel(role: VoucherRole, review: Review): string`: `voucher_date` is "Date" when SIGN_OFF, otherwise the existing labels.
  - `nextStatus("SIGN_OFF", from, action)`: like APPROVAL, except `mark_paid` gives null and `cancel` from APPROVED gives null.
  - `isFinal(status, needsPayment = true)`: APPROVED is final when `needsPayment === false`.
  - `statusLabel(status: SubmissionStatus, needsPayment = true): string`: when `needsPayment === false`, PENDING_APPROVAL is "Waiting for sign-off" and APPROVED is "Signed off". Otherwise it uses `STATUS_LABELS`.
  - `messages.form_voucher_fields_missing` reads: "A payment voucher form needs one required field for each of: amount, date spent, what it was for, category and receipt. A sign-off voucher form needs a required “what it was for” field."

- [ ] **Step 1: Write the failing tests.**
  - `fields.test.ts`, `"voucher forms choose whether they need payment"`:
    - `parseTemplateInput({...voucher, needsPayment: "no"})` gives review `"SIGN_OFF"`;
    - `"yes"` or a missing value gives `"APPROVAL"`;
    - a GENERAL form with review `"SIGN_OFF"` is refused on `review`.
  - `fields.test.ts`, `"sign-off forms need only the description"`:
    - `publishProblems([requiredDescription, optionalAmount], "VOUCHER", {}, "SIGN_OFF")` gives `[]`;
    - `publishProblems([optionalAmount], "VOUCHER", {}, "SIGN_OFF")` is not empty;
    - `publishProblems([requiredDescription], "VOUCHER", {}, "APPROVAL")` is not empty;
    - two AMOUNT fields on sign-off are not empty.
  - `voucher-rules.test.ts`, `"sign-off lifecycle"`:
    - `nextStatus("SIGN_OFF","DRAFT","submit")` is `"PENDING_APPROVAL"`;
    - `nextStatus("SIGN_OFF","PENDING_APPROVAL","approve")` is `"APPROVED"`;
    - `nextStatus("SIGN_OFF","APPROVED","mark_paid")` is `null`;
    - `nextStatus("SIGN_OFF","APPROVED","cancel")` is `null`;
    - `isFinal("APPROVED", false)` is `true`, and `isFinal("APPROVED")` is `false`;
    - `statusLabel("APPROVED", false)` is `"Signed off"`, `statusLabel("PENDING_APPROVAL", false)` is `"Waiting for sign-off"`, and `statusLabel("APPROVED")` is `"Approved"`.
  - `voucher-rules.test.ts`: `voucherRoleLabel("voucher_date","SIGN_OFF")` is `"Date"`, and `voucherRoleLabel("voucher_date","APPROVAL")` is `"Date spent"`.
- [ ] **Step 2: Run and see them fail.** Run `npx vitest run tests/forms`. Expected: FAIL (SIGN_OFF is unknown, and `statusLabel` / `voucherRoleLabel` are not exported).
- [ ] **Step 3: Implement the interfaces above.** The `publishProblems` rule must mirror `form_check_publish` from Task 1 exactly.
- [ ] **Step 4: Run the tests.** Run `npx vitest run tests/forms tests/auth` and `npx tsc --noEmit -p .`. tsc lists every `publishProblems` caller still to update; update them all to pass the template's review. Expected: everything passes, and tsc is clean.

### Task 3: Service: the queue, the detail and the lists know needs_payment

**Files:**
- Modify: `src/lib/forms/vouchers.ts`
- Modify: `src/lib/forms/internal.ts`
- Test: `tests/db/vouchers-service.test.ts`

**Interfaces:**
- Consumes: `needs_payment` (Task 1); `statusLabel`, `isFinal` (Task 2).
- Produces:
  - `voucherQueue` items gain `needsPayment: boolean`;
  - `waiting` = PENDING_APPROVAL (both kinds);
  - `toPay` = APPROVED and needsPayment;
  - `done` = PAID, REJECTED, CANCELLED, or APPROVED and not needsPayment (latest 100, newest first).
  - The uncapped "open" query is `status = PENDING_APPROVAL OR (status = APPROVED AND needsPayment = true)`.
  - `VoucherDetail` gains `needsPayment: boolean` and `signedOff: { by: string | null; at: Date } | null` (the latest approval, set only when sign-off and APPROVED). `canPay` is false when not needsPayment.
  - `SubmissionDetail` (internal.ts) and the My forms list items gain `needsPayment: boolean | null`.

- [ ] **Step 1: Write the failing tests** in `vouchers-service.test.ts`, `"sign-off vouchers"`:
  - a signed-off voucher appears in `voucherQueue(...).done` with `needsPayment: false` and not in `toPay` (Review Focus 5);
  - `voucherDetail` of it gives `signedOff.by` = the approver's name, `canPay = false` and `amount = null` (Review Focus 2).
- [ ] **Step 2: Run and see them fail.** Run `npx vitest run tests/db/vouchers-service.test.ts`. Expected: FAIL (it lands in `toPay`, and `signedOff` is undefined).
- [ ] **Step 3: Implement the interfaces above.**
- [ ] **Step 4: Run the tests.** Run `npx vitest run tests/db/vouchers-service.test.ts tests/db/internal-forms-service.test.ts`. Expected: PASS.

### Task 4: Screens and browser check

**Files:**
- Modify: `src/components/forms/template-forms.tsx`: for voucher forms, replace the hidden `review=APPROVAL` input with a "Needs payment" Yes/No select named `needsPayment`, defaulting from the template's review.
- Modify: `src/components/forms/internal-bits.tsx`:
  - `SubmissionBadge({ status, needsPayment? })` uses `statusLabel`;
  - `EventsList({ events, tz, signOff? })` labels APPROVED as "Signed off" when `signOff`.
- Modify: the form editor's role picker, wherever `VOUCHER_ROLE_LABELS` is shown: it uses `voucherRoleLabel(role, review)`.
- Modify: `src/components/forms/voucher-forms.tsx`: the `VoucherDecision` approve button reads "Sign off" when `needsPayment` is false.
- Modify: `src/app/(app)/vouchers/page.tsx` and `src/app/(app)/vouchers/[submissionId]/page.tsx`:
  - pass needsPayment to the badges and buttons;
  - for sign-off, hide the Payment card, show "Signed off by {name} on {formatDateTime(at, tz)}", and show the amount only when there is one.
- Modify: `src/app/(app)/forms/inbox/[submissionId]/page.tsx` and the My forms list: badges get needsPayment.

- [ ] **Step 1: Run `npx tsc --noEmit -p .` and `npm run lint`.** Expected: clean.
- [ ] **Step 2: Browser check on the test site** (`hr-dev-testdb`):
  - HR creates the voucher form "Wastage" with Needs payment = No, a required description, an optional amount and an optional photo, then publishes it;
  - an employee raises it with an amount of ₹450;
  - HR sees it under Waiting, presses "Sign off", and it moves to Done as "Signed off" with "Signed off by …";
  - the employee's My forms shows "Signed off";
  - the petty cash voucher form is unchanged (Needs payment = Yes);
  - there are no console errors other than the known pg deprecation warning.
- [ ] **Step 3: Run the full suite.** Run `npx vitest run`. Expected: all pass. The only known failures are the date-dependent flakes listed in the step 3 ledger.
- [ ] **Step 4: Final review.** A fresh read-only reviewer (cafeos-reviewer, opus) reviews the branch diff since cecf96e against the spec and this plan. Fix Critical and Important findings test-first, then report to the owner and ask about committing.
