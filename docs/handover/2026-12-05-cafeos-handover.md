# CafeOS hand-over report (5 Dec 2026)

This report is for any agent or reviewer continuing this project (Claude, Codex, ChatGPT or a person). It covers:
- where the project stands;
- what was just built and audited;
- what is still open;
- the rules that must not be broken.

It contains no passwords, connection strings or personal data. Those live in git-ignored files on the owner's machine.

---

## 0. Start here: current state and the very next step

**Where the latest work is:**
- **Worktree:** `C:\Projects\hr-recruitment\.claude\worktrees\gallant-varahamihira-6ca469`
- **Branch:** `audit/2026-12-05`, cut from `main` at 7913e5b.
- **It is not committed.** The changes exist only in that worktree folder.
- **Files changed:** `src/lib/users/accept.ts`, `src/app/invite/actions.ts`, `scripts/verify-db-roles.ts`, `prisma/sql/m1-02-runtime-privileges.sql`, `src/lib/forms/candidate-link.ts`, `src/lib/forms/screening-rules.ts`, `src/app/(app)/recruitment/screening-actions.ts`, `src/components/recruitment/screening-controls.tsx` and `screening-panel.tsx`, one line of the design spec, and tests.
- **New:** the migration `prisma/migrations/20261205000000_screening_submit_notice/` and this report, `docs/handover/2026-12-05-cafeos-handover.md`.

**Other places:**
- **Main checkout:** `C:\Projects\hr-recruitment` is on `main` at 31c8a11. It is deliberately not pulled (see section 5).
- **Real database (`hr_recruitment`):** 57 migrations applied. None of the step-4 or audit migrations are on it.
- **Test database (`hr_recruitment_test`):** all 63 migrations applied.

**Exact next steps, in order:**
1. **Owner OK, then commit and push `audit/2026-12-05`** from the worktree above (`git add -A`, `git commit`, `git push -u origin audit/2026-12-05`), and open a pull request into `main`.
2. **Owner runs `npm run db:verify-roles` once** in their own PowerShell. It only reads. An agent was blocked from running it.
3. **Review and merge that pull request**, after a ChatGPT or Claude review if wanted.
4. **Owner or legal approves the privacy notice wording** (section 5, step 1).
5. **Release step 4 and the audit migration to the real database** (section 5, steps 3-5). The owner runs it.
6. **Start Form Builder step 5: interview evaluation forms** (section 7).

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
| 6 | Form Builder | Steps 1–3b **released** (real DB 3 Dec). **Step 4 (screening) merged to `main`, NOT released.** Step 5 (interview evaluation forms) not started |
| 7 | Release readiness (security, privacy, backup/restore, monitoring, browser checks) | Not started |
| – | Petpooja sales integration | Deliberately last; needs the real API details first |

**Real database:** 57 migrations applied (as of the 3 Dec release).

**`main`:** 62 migrations (the 57 + 5 for step 4). The audit branch adds a 63rd (§4).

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

## 4. Audit of 5 Dec 2026 (branch `audit/2026-12-05`, local, uncommitted until the owner approves)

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

**Invitations**
- **Invitation create/resend has no per-email limit.** It is no longer exploitable for password guessing (fix 1), but it could be used to spam an address.
- **The invite page reveals whether an email already has a CafeOS account** (to whoever holds the link, i.e. the invited person, or an admin who sent it).
- A cleaner long-term design: an existing account joins only after a normal sign-in, so the invite page never takes a password.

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

1. **Owner or legal review of the privacy notice wording** (`/careers/<org>/privacy`, version `2026-12-1`): screening answers and files, the yes/no answers kept for counts after removal, and the address fingerprint.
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

1. Review and merge `audit/2026-12-05`; the owner runs `npm run db:verify-roles` once.
2. Release step 4 (§5), after the privacy wording is approved.
3. **Form Builder step 5: interview evaluation forms** (spec §5.3 and §10.5). Feedback writes move into database functions, with one submit for feedback and evaluation. Write a plan first (`docs/superpowers/plans/`), build on the test DB, review, then release separately.
4. **Milestone 7, release readiness:** security pass over the not-audited areas listed in §4, privacy, backup/restore drills, monitoring, and browser checks of every module.
5. **Invitation hardening** (the open items in §4).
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
