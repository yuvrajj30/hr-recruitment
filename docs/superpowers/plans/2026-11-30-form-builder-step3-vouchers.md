# Form Builder, step 3: vouchers (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff raise expense vouchers from My forms; HR can raise one for an employee without a login. Approvers approve, reject or ask for changes on the exact revision they saw. A payer records the payment, and any correction is an appended event. Nobody approves or pays their own voucher. A voucher nobody else can approve waits, and the Super Admin is warned.

**Architecture:**
- Vouchers are internal submissions with purpose `VOUCHER` and review `APPROVAL`, on the Step 2 tables. Step 3 adds:
  - the lifecycle states `PENDING_APPROVAL`, `APPROVED`, `REJECTED` and `PAID`;
  - `amount` and `spent_on` on each revision, set from the AMOUNT and DATE answers with the voucher roles, and checked by a trigger;
  - an append-only `voucher_approvals` table;
  - an append-only `voucher_payments` table.
- Every change goes through new `app_voucher_*` definer functions. These check `voucher:approve` or `voucher:pay` in SQL and refuse self-dealing by user, failing closed.
- New screen: `/vouchers` (the queue and the detail page). Staff raise vouchers from My forms with the Step 2 fill-in page.

**Tech Stack:** Next.js 16 App Router, Prisma 7 with PostgreSQL row-level security, pure parsers, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-form-builder-design.md`. It was approved with every decision at its default, and amended in `7b8e769` and `863fcc9`. This plan covers §10 step 3:
- §6.1 (voucher parts of revisions, `voucher_approvals`);
- §6.2 (who raises vouchers, on-behalf raising, the outlet);
- §6.3 (the voucher lifecycle, cancelling, D10);
- §6.4 (approval, payment, no self-dealing, concurrency, notifications, the stuck voucher);
- §6.5 (`voucher:approve`, `voucher:pay`);
- D1, D2, D3, D10, D12, and the §11 tests that apply.

It builds on Step 2 (`c5cb19e`).

## Global Constraints
- **Branch `milestone-6-step3`, cut from `c5cb19e`, in this worktree. Test database only** (`hr_recruitment_test`).
  - Ask the owner before applying each migration to the test DB. Use the scratchpad `migrate-test.mjs`, which refuses any database not ending in `_test`.
  - No real DB, and no commit or push without the owner's OK.
  - Applied migrations are never edited. Enum `ADD VALUE` statements go in their own migration; SQL that uses the new values comes later.
- **Authorisation by permission key only**, in the app and in SQL (`app_has_permission`). New keys:
  - `voucher:approve` ("Approve, reject or ask for changes on vouchers"): Super Admin and HR Manager (D1);
  - `voucher:pay` ("Record and correct voucher payments"): Super Admin and HR Manager (D3).

  Both go to HR Manager automatically (not SUPER_ADMIN_ONLY). Staff raise vouchers with `self:form`. HR raises one on someone's behalf with `form:review`.
- **Definer function rules, the same as Step 2:**
  - fixed `search_path`; `REVOKE … FROM PUBLIC`; EXECUTE for `hr_runtime` on `app_*` entry points only;
  - organisation and user from the session; a foreign or missing id gives `not_found`;
  - lock order: template FOR SHARE, then submission FOR UPDATE (vouchers have no assignment);
  - an event for every change.
- **No self-dealing (§6.4).** The SQL helper `voucher_refuse_self(p_s internal_form_submissions)` raises `own_voucher` when the caller is any of:
  - the raiser (`raised_by_user_id`);
  - the requester's user (`requester_user_id`);
  - the linked login of the requester employee (`task_owner_login`);
  - the employee who is the requester (`app_my_employee_id() = requester_employee_id`).

  An unknown caller (`app_user_id()` NULL) is refused too. There is **no "only approver" exception** (D2).
  - Approve, reject and ask for changes use it.
  - Mark paid and correct payment use it as well. **The approver may also be the payer (D3 default).**
- **Decisions bind to a revision.**
  - Approve, reject and ask for changes take `p_expected_revision`. A row whose status is no longer `PENDING_APPROVAL`, or whose `current_revision` differs, gives `stale_revision` ("This changed since you opened it").
  - Mark paid takes it too, and refuses unless the voucher is `APPROVED` at that revision.
- **Approvals:** one step for now (D2). `voucher_approvals` has `UNIQUE (submission_id, revision, approver_user_id)` and `step SMALLINT NOT NULL DEFAULT 1`. A resubmit (revision + 1) means earlier approvals no longer count, because the approve function only looks at approvals of `current_revision`.
- **Amount and date (D12):**
  - A voucher revision's `amount` is the AMOUNT answer of the field with `config.role = "voucher_amount"`: 2 decimals, > 0, ≤ 10,00,000.
  - Its `spent_on` is the DATE answer of the `voucher_date` field.
  - The receipt field (`voucher_receipt`) is required, as Step 1's publish check already makes sure.
  - A trigger refuses a revision whose amount or date differs from its answers.
- **What a voucher is about:**
  - a voucher template must have subject `OUTLET` (Step 3 adds this to `form_check_settings` through a `CREATE OR REPLACE`);
  - the voucher's subject outlet defaults to the requester's outlet and can be changed;
  - `subject_employee_id` is the requester;
  - the label is "Outlet · Name (CODE)".
- **Who sees a voucher:**
  - `form:review` holders: all of them (Step 2 policy);
  - the raiser (Step 2 policy);
  - new: holders of `voucher:approve` or `voucher:pay` see every voucher of their organisation, and nothing else of the internal forms.
- **Notifications:** new types, with bodies carrying the voucher number and amount only, never the description or category:
  - `VOUCHER_SUBMITTED` goes to approvers, minus everyone `voucher_refuse_self` would refuse;
  - `VOUCHER_APPROVED`, `VOUCHER_REJECTED`, `VOUCHER_CHANGES_REQUESTED` and `VOUCHER_PAID` go to the raiser and the requester's user.
- **Leavers (D10):** a `PENDING_APPROVAL` or `APPROVED` voucher can still be decided and paid after the requester leaves. Submitting needs the requester to be an ACTIVE employee:
  - when the raiser is the requester's own login, that login must still be the caller (as in Step 2);
  - when HR raised it on the requester's behalf, the caller must be the raiser and still hold `form:review`.
- **Payments** are append-only rows (`voucher_payments`, kind `PAID` or `CORRECTION`). The current payment is the latest row; nothing is ever edited. `paid_on` is a date ≤ today in the organisation's time zone, and `reference` is 1–100 characters.

## Review Focus
1. **An approver opens a voucher; meanwhile the requester's changes are resubmitted (revision 2) with a different amount.** The approver's approve is refused as stale; they never approve an amount they did not see. *(Test in Task 4.)*
2. **The only `voucher:approve` holder is the requester.** The voucher waits: it shows "needs another approver" in `/vouchers`, the Super Admin's home page warns, and the requester can still cancel it. *(Tests in Tasks 4 and 6.)*
3. **HR raises a voucher for an employee without a login, then tries to approve or pay it.** Refused (`own_voucher`, because they are the raiser). Another approver can approve it; the employee receives no notification, having no login. *(Test in Task 4.)*
4. **Two approvers press Approve at the same moment, or one double-clicks.** One approval is recorded; the other gets `stale_revision`. *(Test in Task 4.)*
5. **The requester leaves after submitting.** The pending voucher can still be approved and paid (D10), and the requester can no longer submit a new revision. *(Test in Task 4.)*

---

### Task 1: Value lists and permission keys

**Files:**
- Create: `prisma/migrations/20261130000000_vouchers_enums/migration.sql` (enum values only):
  - `InternalSubmissionStatus` gains PENDING_APPROVAL, APPROVED, REJECTED, PAID;
  - `InternalEventKind` gains APPROVED, REJECTED, PAID, PAYMENT_CORRECTED;
  - `NotificationType` gains VOUCHER_SUBMITTED, VOUCHER_APPROVED, VOUCHER_REJECTED, VOUCHER_CHANGES_REQUESTED, VOUCHER_PAID;
  - new enum `VoucherPaymentKind` (PAID, CORRECTION).
- Create: `prisma/migrations/20261130000100_vouchers_permissions/migration.sql`: `voucher:approve` and `voucher:pay` for SUPER_ADMIN and HR_MANAGER, as in `20261129000100`.
- Modify: `src/lib/auth/permission-keys.ts`, `prisma/seed.ts`, `prisma/schema.prisma` (enums), `tests/auth/permissions.test.ts` (68 → 70 keys), `tests/auth/roles.test.ts`.
- Test: `tests/db/vouchers.test.ts` (new; set up like `tests/db/internal-forms.test.ts`).

**Interfaces:**
- Produces: permission keys `"voucher:approve"` and `"voucher:pay"`; the enum values above.

- [ ] **Step 1: Write the failing test** `"knows the voucher statuses, events, notifications and permissions"`. It expects the new labels, and that the keys are held by HR_MANAGER and SUPER_ADMIN only.
- [ ] **Step 2: Run `npx vitest run tests/db/vouchers.test.ts tests/auth` and confirm it fails.**
- [ ] **Step 3: Add the keys, seed, schema enums and both migrations.**
- [ ] **Step 4: Ask the owner, apply, run `npx prisma generate`, and re-run. It should pass.**

### Task 2: Voucher tables, columns, trigger and policies

**Files:**
- Create: `prisma/migrations/20261130000200_vouchers_tables/migration.sql`
- Modify: `prisma/schema.prisma` (copy exact models from `prisma db pull --print`, as in Step 2; `migrate diff` must be empty), `prisma/sql/m1-02-runtime-privileges.sql`
- Test: `tests/db/vouchers.test.ts`

**Interfaces:**
- Produces:
  - **`internal_form_revisions`:** new columns `amount NUMERIC(10,2)` and `spent_on DATE`, with `CHECK ((amount IS NULL) = (spent_on IS NULL) AND (amount IS NULL OR (amount > 0 AND amount <= 1000000)))`. The trigger `check_voucher_revision`, BEFORE INSERT, refuses with `voucher_amount_mismatch` when:
    - the submission's purpose is VOUCHER and amount or date are missing, or differ from the answers of the role-marked fields of the pinned version;
    - or the purpose is not VOUCHER and they are set.
  - **`voucher_approvals`:** `id`, `organization_id`, `submission_id`, `revision`, `approver_user_id`, `step` (default 1), `created_at`. Composite FK to the submission. `UNIQUE (submission_id, revision, approver_user_id)`. Append-only (Step 2's `block_internal_form_changes` extended by `CREATE OR REPLACE` to cover it; deletes only by cascade).
  - **`voucher_payments`:** `id`, `organization_id`, `submission_id`, `kind VoucherPaymentKind`, `paid_on DATE`, `reference TEXT (1-100)`, `note TEXT (≤ 1000)`, `recorded_by_user_id`, `created_at`. Append-only.
  - **Policies:**
    - `voucher_readers` on `internal_form_submissions`: `purpose = 'VOUCHER' AND (app_has_permission('voucher:approve') OR app_has_permission('voucher:pay'))`, in the organisation;
    - `voucher_approvals` and `voucher_payments` are visible exactly when their submission is (subquery, as Step 2's `with_submission`).
  - **Grants:** SELECT only for `hr_runtime`, and the revokes repeated in m1-02.

- [ ] **Step 1: Write the failing tests:**
  - `"gives the app account SELECT only on voucher_approvals and voucher_payments"`;
  - `"keeps approvals and payments append-only, even for the owner account"`;
  - `"refuses a voucher revision whose amount or date differs from its answers, and a non-voucher revision with an amount"` (owner inserts);
  - `"shows vouchers to approvers and payers, and other internal forms not"` (a user given only `voucher:pay` through a test role grant cannot see audits).
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Write the migration, models and m1-02 lines.**
- [ ] **Step 4: Ask the owner, apply, run `prisma generate`, check `migrate diff` is empty, and re-run.**

### Task 3: Pure voucher rules

**Files:**
- Create: `src/lib/forms/voucher-rules.ts`
- Modify: `src/lib/forms/internal-rules.ts` (`SUBMISSION_STATUSES` and labels gain the four states; `nextStatus` handles `APPROVAL`)
- Test: `tests/forms/voucher-rules.test.ts`

**Interfaces:**
- Produces:
  - `voucherFacts(fields: FieldDef[], answers: Record<string, unknown>): { amount: string; spentOn: string } | null`: the values of the role-marked fields, or null when either is missing or invalid;
  - `formatRupees(amount: string): string`: "₹1,250.50", in Indian grouping ("₹10,00,000.00");
  - `nextStatus("APPROVAL", from, action)` for the actions `"submit" | "approve" | "reject" | "request_changes" | "mark_paid" | "cancel"`, following the §6.3 voucher diagram;
  - `isFinal(status): boolean` (`REJECTED`, `PAID`, `CANCELLED`, `REVIEWED`).

- [ ] **Step 1: Write the failing tests:**
  - every arrow of the voucher diagram (DRAFT→PENDING_APPROVAL, PENDING→APPROVED, PENDING→REJECTED, PENDING→CHANGES_REQUESTED, CHANGES_REQUESTED→PENDING_APPROVAL on submit, APPROVED→PAID, cancel from DRAFT, PENDING, CHANGES_REQUESTED and APPROVED);
  - refused: PAID→cancel, REJECTED→approve, APPROVED→approve, DRAFT→mark_paid;
  - `voucherFacts` with both roles present, a missing receipt left to the field rules, and an amount "0";
  - `formatRupees("1000000.00") === "₹10,00,000.00"` and `formatRupees("1250.5") === "₹1,250.50"`.
- [ ] **Step 2: Run `npx vitest run tests/forms/voucher-rules.test.ts` and confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it again and confirm it passes, with `tests/forms` still green.**

### Task 4: Voucher functions (SQL)

**Files:**
- Create: `prisma/migrations/20261130000300_vouchers_functions/migration.sql`
- Modify: `tests/db/security-hardening.test.ts` (definer list), `tests/db/internal-forms.test.ts` only if a Step 2 voucher refusal test changes meaning
- Test: `tests/db/vouchers.test.ts`

**Interfaces:**
- Consumes: Step 2's helpers (`iform_require`, `iform_lock_in_order`, `iform_check_answers`, `iform_next_number`, `iform_event`, `iform_notify`, `iform_note`, `iform_subject_label`) and `task_owner_login`.
- Produces (`CREATE OR REPLACE` keeps each signature; each is a verbatim copy plus the voucher branch, described in its header comment):
  - **`form_check_settings`:** VOUCHER also needs subject `OUTLET`.
  - **`iform_template`:** no longer refuses VOUCHER. `app_iform_assign` still refuses it, through its starter check.
  - **`app_iform_start_own`:** for VOUCHER, the subject employee is the caller's employee and the outlet is the one chosen (required). The label is "Outlet · Name (CODE)".
  - **`app_iform_submit`:**
    - for APPROVAL forms: status PENDING_APPROVAL; amount and spent_on written onto the revision from `voucher_amount`/`voucher_date`;
    - notifies approvers;
    - accepts a resubmit from CHANGES_REQUESTED;
    - the "filler still here" check follows the Global Constraints rule for on-behalf vouchers.
  - **`app_iform_cancel`:** for VOUCHER:
    - the raiser cancels while DRAFT, PENDING_APPROVAL or CHANGES_REQUESTED;
    - HR (`form:review`) cancels at any non-final state including APPROVED, with a reason;
    - the own-form rule from `20261129000600` applies to HR.
- Produces (new):
  - `voucher_refuse_self(p_s "internal_form_submissions") RETURNS void` (helper);
  - `voucher_approvers(p_s "internal_form_submissions") RETURNS SETOF UUID` (helper): active logins holding `voucher:approve`, minus everyone `voucher_refuse_self` would refuse;
  - `app_voucher_raise_for(p_template UUID, p_employee UUID, p_outlet UUID) RETURNS UUID`:
    - needs `form:review`;
    - the employee must be ACTIVE and have **no** linked login (else `employee_has_login`: they raise their own);
    - the raiser is the caller, the requester is that employee, the requester user is NULL;
  - `app_voucher_approve(p_submission UUID, p_expected_revision INTEGER) RETURNS void`: `voucher:approve`; `voucher_refuse_self`; inserts the approval; PENDING_APPROVAL → APPROVED; event APPROVED; notifies `VOUCHER_APPROVED`;
  - `app_voucher_reject(p_submission UUID, p_expected_revision INTEGER, p_reason TEXT) RETURNS void`: a reason is required; → REJECTED (final);
  - `app_voucher_request_changes(p_submission UUID, p_expected_revision INTEGER, p_note TEXT) RETURNS void`: → CHANGES_REQUESTED;
  - `app_voucher_mark_paid(p_submission UUID, p_expected_revision INTEGER, p_paid_on DATE, p_reference TEXT) RETURNS void`: `voucher:pay`; `voucher_refuse_self` (the approver may pay); APPROVED → PAID; a payments row of kind PAID; event PAID; notifies `VOUCHER_PAID`;
  - `app_voucher_correct_payment(p_submission UUID, p_paid_on DATE, p_reference TEXT, p_note TEXT) RETURNS void`: `voucher:pay`; status PAID; a note is required; a payments row of kind CORRECTION; event PAYMENT_CORRECTED;
  - `app_voucher_waiting_for_approver() RETURNS TABLE (submission_id UUID)`: needs `form:review`, `voucher:approve` or `voucher:pay`; the organisation's PENDING_APPROVAL vouchers for which `voucher_approvers` is empty (§6.4 stuck voucher).
  - Refusal codes: `own_voucher`, `stale_revision`, `form_bad_transition`, `reason_required`, `employee_has_login`, `voucher_bad_payment` (a date in the future, or a bad reference), `voucher_amount_mismatch`.

- [ ] **Step 1: Write the failing tests:**
  - `"staff raise a voucher with a receipt; it is numbered VCH-YYYY-0001, waits for approval and tells the approvers"`;
  - `"an approver approves the revision they saw; a resubmitted revision makes the old approval not count"` (Review Focus 1);
  - `"nobody approves, rejects or pays a voucher they raised, requested or are the requester of; an unknown caller is refused"`, covering the four identities and on-behalf (Review Focus 3);
  - `"the approver may also mark it paid; payment needs a date not in the future and a reference; a correction is appended"`;
  - `"two approvers at the same moment: one approval, the other stale_revision"` (Review Focus 4, two connections);
  - `"a voucher whose only approver is the requester waits and is listed by app_voucher_waiting_for_approver; the requester can cancel it"` (Review Focus 2). It takes `voucher:approve` from every role but one requester's for the test, then restores it, in `finally`;
  - `"HR raises a voucher for an employee without a login, not for one with a login"`;
  - `"a requester who left: pending vouchers can still be approved and paid; a new revision cannot be submitted"` (Review Focus 5);
  - `"HR cancels an approved voucher with a reason; nobody cancels a paid or rejected one"`;
  - `"a voucher template must be about an outlet"`;
  - `"notifications carry the number and amount only"` (no description or category text).
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Ask the owner, apply, and re-run, including `tests/db/internal-forms.test.ts` and `tests/db/security-hardening.test.ts`.**

### Task 5: Voucher services

**Files:**
- Create: `src/lib/forms/vouchers.ts`
- Modify:
  - `src/lib/forms/internal.ts`: `myForms` lists voucher templates as startable, with the outlets; `startOwn` passes the outlet;
  - `src/lib/forms/messages.ts`: messages for every new code;
  - `src/lib/notifications/notifications.ts`: `notificationHref`: `VOUCHER_SUBMITTED` → `/vouchers/[id]`, the other voucher types → `/forms/inbox/[id]`;
  - `src/lib/forms/internal.ts`: `internalRecords` leaves vouchers out (they have `/vouchers`).
- Test: `tests/db/vouchers-service.test.ts`

**Interfaces:**
- Produces, in `src/lib/forms/vouchers.ts`:
  - `raiseVoucherFor(deps, ctx, input: { templateId: string; employeeId: string; outletId: string }): Promise<string>`;
  - `approveVoucher`, `rejectVoucher(… reason)`, `requestVoucherChanges(… note)`, `markVoucherPaid(deps, ctx, id, expectedRevision, { paidOn: string; reference: string })` and `correctVoucherPayment(deps, ctx, id, { paidOn, reference, note })`, each writing an audit line (ids and amounts only);
  - `voucherQueue(db, ctx): Promise<{ waiting: VoucherListItem[]; toPay: VoucherListItem[]; done: VoucherListItem[] }>`. `VoucherListItem` = `{ id, number, amount, spentOn, requester, outlet, status, revision, needsAnotherApprover }`;
  - `voucherDetail(db, ctx, id): Promise<VoucherDetail>`: the submission detail plus `amount`, `spentOn`, `approvals[]`, `payments[]` (latest first), `canApprove`, `canPay` (permission held and not self-dealing, worked out on the server with the same identities);
  - `staleVoucherCount(db, ctx): Promise<number>` (from `app_voucher_waiting_for_approver`).

- [ ] **Step 1: Write the failing tests:**
  - `"a staff voucher goes from My forms to the approver's queue and back to the requester as approved, then paid"`;
  - `"the queue marks a voucher that needs another approver"`;
  - `"canApprove and canPay are false for the raiser and the requester"`;
  - `"voucher notifications link to the right page"`.
- [ ] **Step 2: Run the tests and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them, plus `npx tsc --noEmit` and `npm run lint`. All should pass.**

### Task 6: Screens

**Files:**
- Create:
  - `src/app/(app)/vouchers/page.tsx`: the queue, with sections Waiting for approval (with a "Needs another approver" badge), Approved – to pay, and Done;
  - `src/app/(app)/vouchers/[submissionId]/page.tsx`: amount, date, category, description, receipt link and revision; approvals and payments; Approve / Reject (reason) / Ask for changes (note) / Mark paid (date, reference) / Correct payment (date, reference, note), shown only when `canApprove`/`canPay`;
  - `src/app/(app)/vouchers/new/page.tsx`: HR raises a voucher for an employee without a login (employee, outlet), then goes on to the fill-in page;
  - `src/app/(app)/vouchers/actions.ts`;
  - `src/components/forms/voucher-forms.tsx`.
- Modify:
  - `src/lib/navigation.ts` + `src/components/shell/nav-icons.tsx`: "Vouchers" (`voucher:approve`, `voucher:pay`);
  - `src/app/(app)/forms/inbox/page.tsx`: voucher templates under "Start a form yourself", with the outlet choice defaulting to the person's outlet;
  - `src/components/forms/internal-bits.tsx`: badges and labels for the new statuses; the amount shown with `formatRupees`;
  - `src/app/(app)/dashboard/page.tsx`: for `org:update` holders (the Super Admin), a warning card "N vouchers are waiting because nobody else can approve them" when `staleVoucherCount > 0`, linking to `/vouchers`;
  - `tests/auth/navigation.test.ts`.
- Test: `tests/auth/navigation.test.ts`, `tests/forms/fields.test.ts` (every new code has a message), and the browser check.

- [ ] **Step 1: Write the failing navigation and message tests.**
- [ ] **Step 2: Build the pages, actions and components.**
- [ ] **Step 3: Run `npx vitest run`, `npx tsc --noEmit` and `npm run lint`. All should pass.**
- [ ] **Step 4: Browser check on the test site (port 3001):**
  - the HR Manager publishes a voucher form (amount, date spent, what for, category, receipt);
  - Priya raises a voucher from My forms with a receipt photo and submits it;
  - the HR Manager approves it on `/vouchers` and marks it paid;
  - Priya sees it as Paid;
  - Priya cannot open `/vouchers`;
  - no server or console errors from the new code.

### Task 7: Whole-step check

- [ ] **Step 1:** Run the full suite twice, plus `npx tsc --noEmit`, `npm run lint` and `migrate diff` (empty).
- [ ] **Step 2:** Run a fresh review of the whole step against this plan and the spec, focusing on money: self-dealing, stale approvals, amount integrity and payment history. Fix the confirmed important findings, each with a failing-then-passing test.
- [ ] **Step 3:** Report to the owner: results, rulings, deferred minors, and the commit question.
