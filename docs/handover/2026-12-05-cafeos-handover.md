# CafeOS hand-over report (5 Dec 2026)

This report is for any agent or reviewer continuing this project (Claude, Codex, ChatGPT or a person). It covers:
- where the project stands;
- what was just built and audited;
- what is still open;
- the rules that must not be broken.

It contains no passwords, connection strings or personal data. Those live in git-ignored files on the owner's machine.

---

## 0. Start here: current state and the very next step

**Updated 6 Dec 2026 (night): step 5, two test fixes and the M3/M4 follow-up merged; invitation hardening merged; nothing released.**

**Done since the 5 Dec report:**
- The audit branch was merged into `main` as **50068f9 (PR #11)**.
- **The owner ran `npm run db:verify-roles` on the real database on 5 Dec, and every check passed.**
- **Form Builder step 5 (interview evaluation forms, §3a)** was reviewed twice and merged as **5ac49be (PR #12)**.
- **Invitation test fix** merged as **a051703 (PR #13)**. `tests/db/invitation-acceptance.test.ts` used to lock itself out when the full suite ran twice within 15 minutes, because it always signed in from one address. Each test world now uses its own random documentation address (`2001:db8::/32`).
- **Evaluation follow-up (M3, M4)** merged as **4c8fd53 (PR #16)**: a draft save with no evaluation keeps the saved draft (migration `20261206000000_feedback_draft_keep`), plus six race tests.
- **Invitation hardening** (§4, "Invitation hardening") merged as **2c92aff (PR #17)**, with 2 migrations on the TEST DB only.
- **Sunday leave test fix** merged as **9111b2f (PR #14)**. Two leave tests used to fail on Sundays. They now pass on a Sunday (checked 6 Dec), and a failed run can no longer leave a leave request behind.

**Where things are:**
- **`main`:** 2c92aff, with 70 migrations (the 57 released, step 4's 5, the audit's 1, step 5's 5, and invitation hardening's 2).
- **Main checkout:** `C:\Projects\hr-recruitment` is on `main` at 31c8a11 and clean. It is deliberately not pulled (see section 5).
- **Real database (`hr_recruitment`):** 57 migrations applied. None of the step-4, audit or step-5 migrations are on it.
- **Test database (`hr_recruitment_test`):** all 70 migrations applied. It also holds a browser-check organisation, "Invite Check Cafe", made on 6 Dec.

**Working notes for agents:**
- **Only one session may run the DB tests at a time.** They share `hr_recruitment_test`.
- The two known test flakes (Sunday leave tests, invitation lockout on back-to-back runs) are fixed. Each fix was checked by running its own file repeatedly; the full suite has not yet been run twice in a row since.

**Release hold (owner decision, 6 Dec):** the owner is arranging a **qualified legal review of both candidate privacy notices**: `2026-12-1` (step 4) and `2026-12-2` (step 5). **Do not release step 4 or step 5 to the real database until the owner approves.** All database work stays on the test database until then.

**Exact next steps, in order:**
1. **Legal review of both candidate privacy notices.** The owner arranges it; agents wait for the owner's approval.
2. **Release step 4 and the audit migration to the real database** (section 5, steps 3-5). The owner runs it, after approval.
3. **Release step 5 separately** after that (§3a, "Release").
4. **Employee privacy notice** for staff-authored feedback: open, not built (§7).
5. **Milestone 7, release readiness** (§7).

---

## 1. What the project is

**CafeOS** is an HR, recruitment and cafe-operations system for one owner's cafe business. It is multi-organisation by design. The repo is `yuvrajj30/hr-recruitment` and it is **public**.

**Stack:**
- Next.js 16 (App Router, React 19, `src/proxy.ts` = the renamed middleware);
- Prisma 7 with `@prisma/adapter-pg`, on PostgreSQL;
- Zod and Tailwind 4;
- Vitest for tests.

**Next.js 16 has breaking changes.** Before writing Next.js code, read `node_modules/next/dist/docs/`.

**Read first:** `CLAUDE.md` (commands, architecture, database safety) and `AGENTS.md`.

### Architecture in five lines
1. **Tenant isolation is enforced by PostgreSQL row-level security (RLS).** Every company table has `organization_id`. Child tables use composite foreign keys `(organization_id, parent_id)`.
2. **The app never queries with a bare client.** `src/lib/db-context.ts` gives context-bound clients:
   - `staffDb` (signed-in member; only the session token is sent, and the database works out user, organisation and role);
   - `publicApplyDb` (careers pages);
   - `candidateFormDb` (screening links);
   - `maintenanceDb` (daily job).
3. **Two database accounts.**
   - `hr_runtime` is the app's only connection. It has SELECT on most tables, and writes go through `SECURITY DEFINER` `app_*` functions with a fixed `search_path`, `REVOKE … FROM PUBLIC`, and explicit grants.
   - `hr_app` owns the schema and runs migrations.
   - `hr_maintenance` runs only the daily housekeeping functions.
4. **Authorization asks for permission keys** (`job:create`, `form:assign`, …), never role names. There are exactly three roles: `SUPER_ADMIN`, `HR_MANAGER` and `EMPLOYEE` (`src/lib/auth/roles.ts`).
5. **Feature modules** keep pure rules in `src/lib/<module>/*rules.ts`, database code beside them, UI in `src/app/(app)/<module>/`, and components in `src/components/<module>/`.

---

## 2. Roadmap and status

| # | Milestone | Status |
|---|---|---|
| – | Recruitment (jobs, applications, candidates, privacy) | Released |
| – | Interviews and feedback | Released |
| 1 | Employee management | Released (real DB) |
| 2 | Attendance and working hours | Released (real DB) |
| 3 | Leave | Released (real DB) |
| 4 | Outlet operations part 1 (tasks + notifications) | Released (real DB). Petpooja parts deferred (see §7) |
| 5 | HR reports | Merged; no migration |
| 6 | Form Builder | Steps 1–3b **released** (real DB 3 Dec). **Step 4 (screening) merged to `main`, NOT released.** **Step 5 (interview evaluation forms) merged to `main`** (5ac49be, PR #12, 4 migrations, §3a), NOT released |
| 7 | Release readiness (security, privacy, backup/restore, monitoring, browser checks) | Not started |
| – | Petpooja sales integration | Deliberately last; needs the real API details first |

**Real database:** 57 migrations applied (as of the 3 Dec release).

**`main`:** 63 migrations (the 57, plus 5 for step 4, plus 1 from the audit, §4). The step-5 branch adds 4 more, making 67.

---

## 3. Form Builder step 4: candidate screening forms (merged as PR #10, merge 7913e5b)

**What it does**
- **HR (permission `form:assign`):** on an application's page, HR picks a published candidate form and a validity of 1–30 days (default 7). HR gets a one-time link `/f/<token>` and copies it to the candidate. The card lists every link with its state (waiting, answered, cancelled, expired), allows cancelling an unused link, and shows the answers. Files download through the permission-checked `/api/documents/<id>`.
- **Candidate (no sign-in):** opens the link and sees only the company, the job and the form. They answer, upload photos or PDFs (5 MB each, up to 3 per question, 15 MB per link), and send once. A used, cancelled or expired link shows "not available".

**How it is protected**
- **Token:** 32 random bytes; the database stores only its SHA-256, and the hash is erased on submit, cancel, expiry and removal.
- **`candidate_form` database mode:** the `app_rform_*` functions answer only for that one link.
- **Rate limits** per visitor address (HMAC with the app secret) and per link, held in the database.
- **Files:** checked by content (magic bytes), stored first, and removed again if the database refuses them.
- **Lock order:** spec §5.6.
- **Closing an application** cancels its links (trigger).
- **Removing a candidate** cancels links, deletes staged files, and clears answers except yes/no answers (owner-approved, spec §5.5).
- **The daily job** expires links, deletes staged uploads older than 24 h, and sweeps orphaned `screening/` files.
- **Headers:** `/f/*` sends `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and is not indexed.

**Main files**
- `prisma/migrations/20261204000000…000300` (5 migrations);
- `src/lib/forms/{screening,candidate-link,link-token,screening-rules,housekeeping}.ts`;
- `src/app/f/[token]/`;
- `src/components/forms/candidate-form.tsx`;
- `src/components/recruitment/screening-{panel,controls}.tsx`;
- `src/app/(app)/recruitment/screening-actions.ts`;
- the privacy notice `src/app/careers/[orgSlug]/privacy/page.tsx` (version `2026-12-1`).

**Design and plan:**
- `docs/superpowers/specs/2026-11-28-form-builder-design.md` §5;
- `docs/superpowers/plans/2026-12-04-form-builder-step4-screening.md`.

**Verification done**
- Full suite 864/864 twice, tsc, lint, empty `prisma migrate diff`.
- Browser walkthrough on the test site.
- A fresh Opus review: nothing critical, no cross-organisation leak. Four fixes were made: submit lockout, an expired staged file, and two privacy-wording points.

---

## 3a. Form Builder step 5: interview evaluation forms (merged as PR #12, merge 5ac49be; TEST DB only)

**Plan:** `docs/superpowers/plans/2026-12-05-form-builder-step5-evaluation.md`.

**What it does**
- HR builds an "interview evaluation" form in the Form Builder. File uploads, résumé uploads and amounts are refused when the form is published.
- When HR schedules or edits an interview, they can pick a published evaluation form. Its current version is pinned at that moment.
- Each interviewer fills the evaluation together with their normal feedback:
  - there is one submit for both;
  - a draft can be saved and reopened;
  - the screen shows an error per question.
- Colleagues see the answers only after they have submitted their own feedback, as before.

**Database (4 migrations, applied to the TEST DB only)**
- `20261205010000_evaluation_tables`: the interview's form, version and notice columns; the per-interviewer draft (`interview_feedback.evaluation_draft`); and links from form submissions to interview participants.
- `20261205010100_evaluation_builder`: the publish rules for evaluation forms.
- `20261205010200_feedback_functions`: feedback writes move into `app_save_feedback_draft` and `app_submit_feedback`. Direct INSERT/UPDATE on `interview_feedback` is revoked from the app account.
- `20261205010300_evaluation_removal`: a verbatim copy of the live `app_remove_candidate_core` plus one marked block, `-- BEGIN/END evaluation block`. The block clears evaluation drafts.
  - Removal keeps the RATING and YES_NO answers for counts. The kept answers are unreadable to everyone through the app.
  - Removal clears every other answer.

**The owner's requirements and how they are met**
- **Candidate and employee privacy kept apart.**
  - The candidate notice is now version **`2026-12-2`** (`privacy-rules.ts`, `/careers/<org>/privacy`). It explains how interview evaluations about the candidate are used and kept.
  - **The wording must be reviewed before any production release.**
  - An employee notice for staff-authored feedback is a separate open item (§7).
- **The notice version is pinned per interview.** `interviews.evaluation_notice_version` is set when the form is attached, and copied onto the evaluation on submit. A notice that becomes current later never changes it.
- **Drafts:**
  - visible only to their author (the RLS and read paths are tested);
  - size-limited;
  - cleared on removal, both by staff and by the retention job.
- **One lock order:** candidate → application → interview → participant → feedback → form rows.
  - Writers take the candidate `FOR SHARE`; removal takes it `FOR UPDATE`.
  - These races are tested for deadlocks:
    - two first drafts at once;
    - two submits at once;
    - submit against an interview cancel, each started first;
    - a draft or a submit against a candidate's removal, each started first.
  - The tests are in `tests/db/evaluation-races.test.ts` and `evaluation-removal.test.ts`.

**Checks (6 Dec)**
- Full suite run twice: both runs had 919 pass and 2 fail (921 tests). The 2 are the known Sunday leave tests (§0).
- After the M1 fix, a third run had 918 pass and 4 fail (922 tests):
  - 2 failures are the Sunday leave tests.
  - 2 are `invitation-acceptance` tests that hit the per-address sign-in limit (20 failures in 15 minutes) left by the back-to-back runs (§0). That file passed 12/12 when rerun after the window.
- tsc and lint are clean.
- Browser check on a test-DB site: build, publish, attach, draft survives a reload, per-question errors, submit, the independence rule, and the privacy page.
- `prisma migrate diff` against the test DB is empty (6 Dec, after the owner allowed it).
  - A later rerun on the PR head was blocked by the agent's command guard and was not retried.
  - The schema and migrations have not changed since the empty result, so it still holds.
- **Final checks on the PR head (597dbd3, after the second review's fixes):**
  - Full suite: 920 of 923 pass. Two failures are the Sunday leave tests; the third is the invitation lockout above, and that file passed 12/12 after the window.
  - tsc and lint are clean.
  - A second browser check confirmed M1 in the running app. A test interview with the form was set to an older notice; an edit of only its time kept the same form version and the older notice. The notice was then put back to `2026-12-2`.
  - The test site used for this (port 3003) is stopped, and its launch entry is removed.
- Fresh read-only review (6 Dec) found no Critical issues.
  - **I1 (Important, decided 6 Dec by the owner: "Keep notice at attach").** The interview pins the notice **in force when the form is attached** (today `2026-12-2`), not the version the candidate accepted when applying (`applications.privacy_notice_version`).
    - This is ruling R6, and no change was made.
  - **M1 (fixed, test failed first).** An edit that kept the same form used to re-pin the notice to the current one. Now the form, version and notice are only rewritten when the form changes. A form change between the edit's read and its write makes the edit a conflict.
    - An edit saved from an older screen still wins over a colleague's newer one ("last save wins"), as for every other interview field.
  - **Second independent review (6 Dec, PR head 59b03a2): ready to merge, no Critical or Important issues.** Its three minor notes were fixed:
    1. The code comment no longer overstates the stale-screen guard; it now states last-save-wins.
    2. Attaching or switching to a form now needs `form:read`, both when scheduling and when editing. Keeping the current form or removing it does not. A test failed first.
    3. This report now says "per interview", not "per candidate".
  - **Minor items:**
    - M2 (still deferred): the database takes the notice value from the app, with only a length check.
    - **M3 (fixed, merged in PR #16, 6 Dec):** a draft save that sent no evaluation used to clear the saved evaluation draft.
      - New migration `20261206000000_feedback_draft_keep` replaces `app_save_feedback_draft` with a verbatim copy plus one marked block (`-- BEGIN/END keep-draft change`): NULL keeps the saved draft; `{}` clears it.
      - Applied to the TEST DB only (by the owner, 6 Dec). Tests: the behaviour, and the live body = the step-5 body plus only the marked block.
    - **M4 (fixed, merged in PR #16, 6 Dec):** six new race tests in `tests/db/evaluation-races.test.ts`.
      - A draft save against a cancel and against a no-show, and a form switch against a submit, each in both orders.
      - Each also asserts the second transaction is blocked until the first commits; no deadlocks.
    - The review of that change approved it. Coverage it noted as acceptable, not added: a draft save against a form switch (same locks as the submit case); the body test does not check SECURITY DEFINER, `search_path` or the grant (checked by reading the SQL).

**Release (later, after step 4):**
- Add the step-5 migrations to the release scripts' `EXPECTED_PENDING`: the 4 above plus `20261206000000_feedback_draft_keep` (M3, merged), so 5 in all.
- Then: preflight → backup → restore-verify → rehearsal → migrate → post-checks.
- Pull `main` into the main checkout only afterwards.

---

## 4. Audit of 5 Dec 2026 (branch `audit/2026-12-05`, merged as 50068f9, PR #11)

A whole-codebase read-only security audit was run (Opus reviewer). The production build passes. Findings and what was done:

### Fixed on this branch (each with a test that failed first, unless noted)

**Important (from the audit)**

**1. Guessing an existing account's password through invitation links.**
- **The problem:** the invite page checks an existing account's password. That check was limited only per link (8 tries per 15 minutes, in memory). An admin of org B could keep resending invitations to a user of org A, which gave fresh guesses each time. A correct guess signs the guesser in as that user, and they can then switch to org A.
- **The fix:** `src/lib/users/accept.ts` now counts that password check against the same per-email sign-in limit (5 failures per 15 minutes, `src/lib/auth/throttle.ts`). `AcceptDeps` gains `authSecret`.
- **Test:** `tests/db/invitation-acceptance.test.ts`, "an existing account's password tried through invitation links counts against the sign-in limit for that email".

**2. `npm run db:verify-roles` failed on a correctly hardened database, and `prisma/sql/m1-02-runtime-privileges.sql` was a trap.**
- **The problem:** the script expected `hr_runtime` to write `users`, `sessions` and `organizations`, which the security-hardening migration deliberately removed. `m1-02` said "safe to run again", but its blanket `GRANT … ON ALL TABLES` would give back the following:
  - reading password hashes;
  - inserting sessions;
  - writing roles and permissions;
  - writing many module tables.
- **The fix:**
  - The check script now asserts the hardened state: no `password_hash` read, no direct user/session/role writes, no organisation create/delete.
  - `m1-02` now refuses to run on any database that has the security-hardening migration.
  - The spec line that claimed otherwise is corrected.
- **Verification:** read-only privilege queries on the test DB confirm the new checks hold. Running the script itself was blocked by the agent's permission rules, so **the owner should run `npm run db:verify-roles` once** (it is read-only).

**Deferred minors from the step-4 review, now fixed**
- **M2:** a submission now records the privacy-notice version current when the candidate sends it, not when HR sent the link. This needs a new migration, `20261205000000_screening_submit_notice`, which changes `app_rform_submit` to `(jsonb, text)`. It is applied to the TEST DB only.
- **M4:** an upload to a link that is not open writes nothing to disk. Visitors on IPv6 are now rate-limited per /64 network (`rateAddress` in `screening-rules.ts`).
- **M6:** a candidate in a removal race sees "not available", never HR's "personal data has been removed" (`candidateCode`).
- **UI:** after HR cancels a link, the one-time link box disappears (`ScreeningSender` gets `openIds`). Checked by tsc only.

### Not fixed (decisions for the owner or later work)

**Invitations: done and merged (PR #17, 6 Dec), see "Invitation hardening" below.** What stays open there:
- One person with invite rights can use up the 5 daily links for an email, which blocks a re-invite of that email in the same organisation for up to 24 hours. Other organisations are not affected.
- The `auth.organization_switched` audit row written on joining records the id of the organisation the person came from, in the new organisation's log. The ordinary organisation switch (`src/lib/auth/org-switch.ts`) already does the same.
- `users.email` has no lower-case check. Sign-in and invitations only ever store lower-case, but a row written by hand with capitals would be missed by the "account already exists" check.

### Invitation hardening (merged as 2c92aff, PR #17, 6 Dec; plan `docs/superpowers/plans/2026-12-06-invitation-hardening.md`)

Owner decisions: existing accounts **sign in to join**, a **daily limit** on links, and a **neutral page with two paths**.

- **Existing accounts join only after a normal sign-in.** The invite page never takes an existing account's password, so this supersedes audit fix 1 (the sign-in-limit bridging in `accept.ts` is removed).
  - `app_accept_invitation` (new accounts) refuses an email that already has an account with `sign_in_required`, before any password is looked at. The answer is the same whatever password was typed.
  - New `app_accept_invitation_as_me`: the person comes from their session; their email must be the invited one. It adds the membership and role, marks the invitation used, moves the session to the new organisation and writes both audit rows.
- **The page is neutral.** Signed out, everyone sees "Already have a CafeOS account? Sign in to accept" and "New here? Create your account". The app no longer reads whether an account exists. Signed in as the invited email: one Join button. Signed in as someone else: a message and a sign-out button.
- **Daily limit.** A trigger on `staff_invitations` allows 5 links per email per organisation in 24 hours, by the database clock. Resends count, and so do rows the sender cannot see.
- **Sign-in with no active organisation (review finding).** Sign-in used to refuse such an account, so it could not accept a new invitation at all. `app_sign_in` now also succeeds for it **while it holds a valid open invitation**; the session starts with no organisation and no permissions. The dashboard shows "Open your invitation link to join" for that state.
- `/invite/*` is sent with `no-store` and `no-referrer`, like `/f/*`.
- **Migrations (TEST DB only):** `20261206010000_invitation_sign_in_to_join`, `20261206020000_sign_in_with_open_invitation`. Both replaced functions are verbatim copies with one marked block; a test compares each live body with the original.
- **Checks:** full suite 939 of 939, tsc and lint clean. The independent review covered the first migration and the invite flow; the sign-in follow-up came after it and is covered by tests and the browser check only. Browser check on a test-DB site covered both paths, the sign-in round trip, the wrong-account message and the no-organisation sign-in.
- **Release:** these 2 migrations go with a later release; add them to the release scripts' `EXPECTED_PENDING` then. They do not depend on step 4 or step 5.

**Screening forms**
- **M5:** the `candidate.removed` audit line's `filesDeleted` count leaves out staged screening uploads. Only the count is wrong; no data is affected.
- **Address fingerprint retention:** visitor address fingerprints for screening links are deleted by the daily job, so they live about a day, not one hour. The privacy notice says "usually within about a day".

**Dependencies**
- `npm audit` reports advisories in **development tooling only**: `cross-spawn` via eslint/prisma, and `effect` via the Prisma CLI config. Nothing reaches the running app.
- `npm audit fix` would rewrite much of the lockfile, so it was not run. Decide separately.

**Database driver warning:** the `pg` deprecation warning ("client.query() when the client is already executing a query") comes from Prisma running parallel relation queries on one connection. It is harmless on pg 8. A fix is a separate decision.

**Not covered by the audit:**
- line-by-line plpgsql of the attendance, leave, task, internal-form and voucher migrations;
- `scripts/ops/*`, `tz-ops`, `m2-ops`;
- `prisma/extra-constraints.sql`;
- client-IP parsing and résumé sniffing.

### Branch state
- Branch `audit/2026-12-05` from `main` 7913e5b.
- Full suite **871/871** after all fixes. The production build (`next build`) passed before the fixes; tsc covers the changes since.
- tsc and lint are clean, and `prisma migrate diff` is empty against the test DB.

---

## 5. What must happen to release step 4 (+ the audit migration) to the real database

The owner does each step themselves; agents may not run real-DB changes.

1. **Legal review of the privacy notice wording** (the owner is arranging a qualified legal review, 6 Dec; it covers `2026-12-1` here and `2026-12-2` for step 5) (`/careers/<org>/privacy`, version `2026-12-1`): screening answers and files, the yes/no answers kept for counts after removal, and the address fingerprint.
2. Merge `audit/2026-12-05` (after review).
3. **Update the release scripts** `scripts/ops/release-preflight.cjs` and `release-migrate.cjs`: set `EXPECTED_PENDING` to the 6 new migrations:
   - `20261204000000_screening_tables`
   - `20261204000010_screening_trigger_fix`
   - `20261204000100_screening_builder`
   - `20261204000200_screening_links`
   - `20261204000300_screening_removal`
   - `20261205000000_screening_submit_notice`

   Update the post-checks too: `hr_maintenance` should now run 10 functions.
4. **Preflight** (read-only), then **backup**, a **restore-verify**, and a **rehearsal on the restored copy**. Then **release-migrate**, then the post-checks.
5. **Only after the migrations are applied:** pull `main` into the main checkout `C:\Projects\hr-recruitment` (it runs the live app and the daily job), then run `npx prisma generate`, `npx next typegen` and `npm run build`.
   - **Do not pull earlier:** the new application page reads screening columns the real DB doesn't have yet.
   - The owner chose (5 Dec) to keep the main checkout on `31c8a11` until then.

---

## 6. Rules every agent must follow

- **Real database `hr_recruitment`:** read-only unless the owner explicitly says so. Releases are run by the owner in their own PowerShell.
- **Test database `hr_recruitment_test`:** free to use. Tests read only `.env.test`; `tests/global-setup.ts` refuses anything that isn't a `*_test` database with a restricted runtime account.
- **Never edit an applied migration** (files must stay byte-for-byte; see `.gitattributes`). Add a new one.
- **Never re-run the 2026-11-17 timezone correction** (`scripts/tz-ops`).
- **Commits, pushes and merges need the owner's OK.** Feature work goes on a branch, never straight to `main`.
- **The repo is public:** no secrets, passwords, connection strings or personal data in commits, PRs or docs.
- **Codex also works in this repo** (sometimes in `~/.codex/worktrees/…`). Before committing or touching a database, check `git reflog`, `git status` and the latest Codex log in `~/.codex/sessions/`.
- **Schema changes** usually need a hand-written SQL migration plus a DB test in `tests/db/`. Run `npx prisma generate` after schema changes.
- **Verify before claiming done:** run `npm test` (the whole suite), `npx tsc --noEmit`, `npm run lint`, and, for UI work, a browser check on the test site (`npm run dev:testdb`, port 3001).

### Useful commands
```
npm run dev:testdb                 # test site on :3001 against hr_recruitment_test only
npm test                           # full suite (DB tests need .env.test)
npx vitest run tests/db/screening-service.test.ts
npx tsc --noEmit ; npm run lint ; npx next build
npm run db:verify-roles            # read-only privilege check (uses .env)
```

---

## 7. Next work, in order

1. ~~Review and merge `audit/2026-12-05`; the owner runs `npm run db:verify-roles` once.~~ **Done:** merged as 50068f9 (PR #11), and `db:verify-roles` passed on the real DB on 5 Dec.
2. Release step 4 (§5), after the owner approves the legal review of the privacy wording.
3. **Form Builder step 5: interview evaluation forms.** ~~Merge it.~~ **Merged** as 5ac49be (PR #12). Next: the `2026-12-2` notice goes through the same legal review, then step 5 is released separately after step 4.
3a. **Employee privacy notice.** Staff-authored feedback is personal data about the interviewer too. That needs its own employee notice, kept separate from the candidate notice. It is open and not built.
4. **Milestone 7, release readiness:** security pass over the not-audited areas listed in §4, privacy, backup/restore drills, monitoring, and browser checks of every module.
5. ~~Invitation hardening (the open items in §4).~~ **Merged** as 2c92aff (PR #17, 6 Dec); 2 migrations on the TEST DB only, to be released later.
6. **Petpooja integration**, last, only with the real API details. Do not build a guessed API or fake sales data. It goes in a Super Admin-only integration area, separate from any sales dashboard.

---

## 8. For a reviewer (e.g. ChatGPT): where to look

**Highest-value review targets**
- `prisma/migrations/20261204000200_screening_links/migration.sql`: the candidate-side functions, rate limits and lock order.
- `prisma/migrations/20261204000300_screening_removal/migration.sql`: the removal block and housekeeping.
- `prisma/migrations/20261205000000_screening_submit_notice/migration.sql`.
- `src/lib/forms/candidate-link.ts`, `src/app/f/[token]/*`: the public, unauthenticated surface.
- `src/lib/users/accept.ts`: the invite password throttle fix.
- `scripts/verify-db-roles.ts`, `prisma/sql/m1-02-runtime-privileges.sql`.

**Questions worth asking**
- Can anything in `candidate_form` mode read or write outside the one link?
- Can two concurrent writers deadlock against a candidate removal?
- Does any page or action reach the database without a context-bound client?
- Does the privacy notice accurately describe what is stored and for how long?

**Context a reviewer needs:**
- `CLAUDE.md`;
- spec `docs/superpowers/specs/2026-11-28-form-builder-design.md`;
- the plan for step 4.
