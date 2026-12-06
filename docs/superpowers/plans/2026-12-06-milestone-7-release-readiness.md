# Milestone 7: release readiness

Roadmap item 7 (hand-over §7.4): security pass over the areas the 5 Dec audit did not cover, privacy, backup and
restore drills, monitoring, and browser checks of every module.

**Goal:** by the end, the owner can say with evidence that CafeOS is safe to run for real staff: every module has been
exercised in a browser as each role, the unaudited code has been read, a backup has been restored and checked, a
failure is noticed, and the published privacy promises match what the system does.

**Not in scope:** new features, Petpooja, the real-database releases themselves (new session, after the legal review),
and the legal review of the notices (owner).

## Rules for this milestone

- TEST database only. Never the real `hr_recruitment` database, `db:verify-*`, `auth:*` or the release scripts.
- Read-only reviewers find; the main session fixes. Every fix gets a test that fails first.
- A migration is added only when a finding needs one, and applied only after the owner's OK.
- Findings are written into one report, `docs/handover/2026-12-07-release-readiness.md`, ranked Critical, Important,
  Minor, each with its file and line, and its status (fixed, accepted, or a decision for the owner).
- One branch and one pull request per work package, so each stays reviewable.

## Work packages, in order

### WP1. Security pass over the unaudited database code

The 5 Dec audit did not read these line by line:
- the plpgsql of the attendance, leave, task, internal-form and voucher migrations;
- `prisma/extra-constraints.sql`.

For each `app_*` and `guard_*` function: who may call it, where the caller's identity and organisation come from,
whether every row it touches is tied to that organisation, lock order, and whether a refusal can leak another
organisation's data. One read-only review per module, then fixes.

Done when: every function is listed in the report with a verdict, and each finding is fixed or accepted.

### WP2. Security pass over the unaudited application and operations code

- Client-IP parsing (`src/lib/security/client-ip.ts`) and what depends on it: sign-in throttling, public-application
  and screening limits.
- Résumé and upload sniffing: file type detection, size limits, storage paths, download headers
  (`/api/documents`, `/api/form-files`, `/api/task-evidence`, `/api/task-resources`).
- `scripts/ops/*`, `scripts/tz-ops`, `scripts/m2-ops`: read for anything that could touch the wrong database, print a
  secret, or delete more than intended. Read-only: none of them is run.
- A sweep of every page, API route and Server Action under `src/app` for: session re-validation, a permission key
  check, and a context-bound database client. This also lists the pages that show a generic error to a signed-in
  person with no organisation (invitation follow-up, review note M4).
- `npm audit`: record what is reported and whether it reaches the running app. Upgrades are a separate decision.

Done when: the sweep table is in the report with no unexplained gaps.

### WP3. Browser checks of every module, as each role

A written checklist, run on a test-database site built from `main`, as Super Admin, HR Manager and Employee:

| Area | Core flows |
|---|---|
| Sign-in and account | sign in, sign out, change password, switch organisation, expired session |
| Users and invitations | invite, accept (new and existing account), change role, deactivate |
| Recruitment | job, public application on `/careers`, candidate, résumé download, removal |
| Interviews | schedule, feedback, evaluation form, independence rule |
| Employees | create, link to an account, outlets, departments |
| Attendance | clock in and out, break, correction request and decision, shifts |
| Leave | request, decide, balance, holidays |
| Tasks and notifications | assign, submit with evidence, review, notification |
| Reports | each report on screen and its export |
| Forms | build and publish, internal form, voucher approve and pay, screening link |

For each: the flow works, the other roles are refused on the server (not just hidden), a second organisation sees
nothing, the page is usable at phone width, and the console has no errors.

Done when: the checklist is in the report with a result per row and a screenshot for each failure.

### WP4. Backup and restore drill

- Read `scripts/ops/db-backup.cjs`, `storage-backup.cjs`, `backup-daily.cjs`, `backup-status.cjs` and
  `scripts/backup-expiry.ts`, and write down exactly what a backup contains and where it goes.
- Drill on the TEST database only: take a backup, restore it into a new throw-away database, run the migration
  status and the DB test suite's read-only checks against the copy, and compare row counts and file checksums.
- Write the restore steps as a runbook a person can follow under stress, with the time the drill took.
- Note what is not covered (for example a backup kept only on the same disk).

Done when: a restore has been done and verified, and the runbook is in `docs/`.
Needs the owner's OK before creating or dropping any database, including the throw-away copy.

### WP5. Monitoring: is a failure noticed?

- List what tells the owner today that something is wrong: the housekeeping popups and `STATUS-*.txt` files, the
  app's logger, the audit log.
- Find the silent failures: the app is down, the database is unreachable, the disk is nearly full, housekeeping did
  not run, sign-in attacks, repeated server errors.
- Build the smallest things that close the gaps: a health endpoint that checks the database without revealing
  anything, and a check in the existing scheduled job that raises the same kind of alert.
- Confirm the logger never writes passwords, tokens, connection strings or candidate data.

Done when: each failure in the list has a named signal, and one of them has been triggered on purpose and seen.

### WP6. Privacy: do the promises match the system?

- For each sentence of the two candidate notices that states a fact (what is collected, how long it is kept, who
  sees it, how removal works), point to the code or job that makes it true, or record the mismatch.
- Check retention and removal end to end on the TEST database, including files on disk and backups.
- Draft the employee privacy notice for staff-written feedback and staff data (hand-over §7.3a), so the owner's legal
  reviewer can read all three notices together. Wording only; the page is built after the owner agrees the text.

Done when: the mapping table is in the report and the employee notice draft is ready for the owner.

### WP7. Release rehearsal and hand-over

- Dry-read the release scripts against the 13 pending migrations (step 4's 5, the audit's 1, step 5's 5, the
  invitations' 2) and correct `EXPECTED_PENDING`. The scripts are not run.
- Production build (`next build`) and a start-up check against the TEST database.
- Update the hand-over so the deployment session can start from it: the order of releases, what to verify after
  each, and how to roll back.

Done when: the hand-over has a release checklist that needs no knowledge of this session.

### WP8. Hosting move (owner decision, 6 Dec: CafeOS will run on a hosted server)

Today everything assumes the owner's Windows PC. A hosted server changes these, and each needs a decision or work:

| Today (Windows PC) | On a hosted server |
|---|---|
| PostgreSQL on localhost, two accounts (`hr_app`, `hr_runtime`) plus `hr_maintenance` | A hosted PostgreSQL that allows custom roles, row-level security, `pgcrypto` and `btree_gist`; TLS; the same three accounts |
| Résumés and uploads on local disk under `storage/` | A persistent disk on the server, or object storage (which needs a storage adapter and a migration of existing files) |
| Housekeeping as a Windows scheduled task with popups and `STATUS-*.txt` | A scheduler on the host (cron or the platform's own), alerts by email or a monitoring service |
| Backups by `scripts/ops/*.cjs` to a local folder | The host's database backups plus a file backup, kept off the server; the restore drill (WP4) is run against these |
| Client address read directly | Read from the proxy's header: `trustedProxyHops` and `clientIpHeader` must match the host exactly, or throttling can be bypassed or lock everyone out |
| `http://localhost` | A domain, HTTPS, `Secure` cookies, HSTS, `APP_ORIGIN` |
| Secrets in `.env` on the PC | The host's secret store; `.env` never uploaded |
| Data already in the real local database | A one-time move of the database and files to the host, with a verified copy and a rollback |

Steps: (1) choose the kind of host; (2) write the gap list for that host against this table; (3) build what is
missing on the TEST database and a staging copy; (4) rehearse the data move with test data; (5) the real move happens
in the deployment session, with the owner.

WP4 (backup and restore) and WP5 (monitoring) are designed for the chosen host, not for the PC.

## Order and size

WP1 and WP2 first (they can change code), then WP3 (it checks the result). WP8's host choice comes before WP4 and WP5,
which depend on it. Then WP6, and WP7 last.
Roughly: WP1, WP3 and WP8 are the largest; WP4 needs the owner present for the database OK; WP6's draft depends on the
owner's wording choices.

## Decisions needed from the owner

1. **Where CafeOS runs for real.** Decided 6 Dec: a hosted server (WP8).
2. **What kind of host.** Decided 6 Dec: **one virtual server** (Linux) that holds the app, PostgreSQL and the files.
   Files stay on disk, housekeeping becomes a cron job, and the server must be kept patched. Still open: which provider
   and region, the domain name, and who looks after the server.
3. **Backup destination.** Where the off-server copy is kept.
4. **OK to create and drop a throw-away restore database** during WP4.
