# Restore runbook: getting CafeOS back from a backup

For the person who has to bring CafeOS back after the database or the files are lost or damaged. Follow the steps
in order. Do not skip step 6: without it the restored database is less protected than the one that was lost, and
slower.

This runbook describes the Windows PC that runs CafeOS today. The hosted Linux server (WP8) keeps the same order of
steps with its own commands; its first run is the rehearsal described in the server set-up guide.

**How far this has been practised.** Steps 5, 6 and the comparison behind step 8 were practised on the TEST database
on 7 Dec 2026 (`scripts/ops/restore-drill.cjs`, see "Practising" below). Steps 1 to 4 and 7 to 11 are written from
the scripts and have not been acted out: no real backup has been restored yet.

## What a backup is

Made every day at 10:00 by the scheduled task "CafeOS daily housekeeping" (`npm run backup:daily`), into the folder
`hr-recruitment-backups` in the home folder of the Windows user (or `HR_BACKUP_DIR`).

| Part | Name in the backup folder | What it holds |
| --- | --- | --- |
| Database | `hr_recruitment-daily-<stamp>.dump` and the same name with `.sha256` | Everything inside the database `hr_recruitment`: every organisation's data, the sign-in password hashes, the audit log, all tables, functions, triggers, row-level-security rules and the rights of the application's accounts on them |
| Files | `storage-private-<stamp>/private/...` with `manifest.json` and `manifest.json.sha256` | Every uploaded file (resumes, task evidence, form and voucher files, screening files) and a list of each file's size and checksum |

`<stamp>` is the date and time in UTC, for example `20261207T043000`. The two parts are made one after the other, so
their stamps differ by a few seconds. A backup is only complete as a **pair**: the dump and the file folder whose
stamps carry the same date and are less than a few minutes apart.

Backups are deleted after 29 days, so none outlives the 30 days the privacy notice promises (`npm run backup:expiry`), except the newest verified dump and the newest
verified file folder.

## What a backup does NOT hold

These must come from somewhere else. Know where before you need them.

| Not in the backup | Where it comes from |
| --- | --- |
| The owner account `hr_app` | No file in the repository creates it. The PostgreSQL administrator creates it: a login account that is not an administrator. Its password is in the password manager |
| The application's two accounts `hr_runtime` and `hr_maintenance`, and their time limits | `prisma/sql/m1-01-create-runtime-role.sql` and `prisma/sql/m4-01-create-maintenance-role.sql`. Their passwords are in the password manager |
| **The rights on the database itself** (who may connect, who may create temporary tables) and the planner statistics | Step 6 below. A plain restore leaves the rights at PostgreSQL's defaults and the statistics empty |
| The settings file `.env` (database addresses, `AUTH_SECRET`, mail password) | The password manager. Never in the repository, never in a backup |
| The application's code | The GitHub repository, branch `main` |
| Anything entered after the backup was made | Lost. At worst one day |

## Before you start

- Stop the application.
- Disable both scheduled tasks in the Task Scheduler folder `CafeOS`: "CafeOS daily housekeeping" and "CafeOS backup
  check" (the second one runs at every sign-in to Windows).
- Do not delete what is broken. Rename it (steps 3 and 7), so it can still be examined.
- Write down the time you start and each step you finish.

## Steps

Commands run in PowerShell in the project folder. `<dump>` is the full path of the dump file, `<files>` the full path
of the `storage-private-...` folder. The PostgreSQL programs are in `C:\Program Files\PostgreSQL\<version>\bin`;
`<bin>` below stands for that folder. SQL statements are typed into `psql`:

- as the PostgreSQL administrator: `& '<bin>\psql.exe' --host localhost --username postgres --dbname postgres`
- as the owner: `& '<bin>\psql.exe' --host localhost --username hr_app --dbname hr_recruitment`

Each asks for that account's password. Type it; do not put it on the command line.

1. **Pick the backup.** In the backup folder take the newest `.dump` that has a `.sha256` next to it, and the
   `storage-private-...` folder with the same date and nearly the same time that has `manifest.json.sha256`.
   `npm run backup:status` names the newest of each; check yourself that the two belong together.
2. **Check the dump is whole.** This must print `True`:

   ```powershell
   (Get-FileHash '<dump>' -Algorithm SHA256).Hash -eq (Get-Content '<dump>.sha256').Split(' ')[0]
   ```

   If it prints `False`, the dump is damaged: take the previous pair.
3. **Move the broken database aside**, if it still exists (as the administrator). Nothing may be connected to it,
   which is why the application and both tasks are stopped:
   `ALTER DATABASE hr_recruitment RENAME TO hr_recruitment_broken_<date>;`
4. **Make sure the three accounts exist** (as the administrator): `\du` lists them. On the same PostgreSQL they still
   do. On a new one:
   - create the owner: `CREATE ROLE hr_app LOGIN;` then `\password hr_app`;
   - do step 5's `CREATE DATABASE` now, so the database exists;
   - run the two role files, then `\password hr_runtime` and `\password hr_maintenance`. The maintenance file names
     the test database in its `GRANT CONNECT` line; on a server without a test database that one line fails and can
     be ignored, because step 6 grants the right on the real database.
5. **Create the empty database and restore into it.** As the administrator:
   `CREATE DATABASE hr_recruitment OWNER hr_app;`
   Then in PowerShell (it asks for the password of `hr_app`):

   ```powershell
   & '<bin>\pg_restore.exe' --host localhost --username hr_app --dbname hr_recruitment --exit-on-error '<dump>'
   ```

   It must end without an error. With today's data this takes seconds.
6. **Put back what the dump does not carry** (as the owner `hr_app`, connected to `hr_recruitment`):

   ```sql
   REVOKE TEMPORARY ON DATABASE hr_recruitment FROM PUBLIC;
   GRANT TEMPORARY ON DATABASE hr_recruitment TO hr_app;
   GRANT CONNECT ON DATABASE hr_recruitment TO hr_runtime;
   GRANT CONNECT ON DATABASE hr_recruitment TO hr_maintenance;
   ANALYZE;
   ```

   The first four lines are the rights on the database itself. `ANALYZE` refreshes the planner statistics; without
   it the application can be much slower until PostgreSQL catches up by itself.

   Then check it. Both lines must show `f` (false):

   ```sql
   SELECT has_database_privilege('hr_runtime', 'hr_recruitment', 'TEMPORARY'),
          has_database_privilege('hr_maintenance', 'hr_recruitment', 'TEMPORARY');
   ```

   `npm run db:verify-extra` (step 8) checks the same and fails if PUBLIC or either account can still create
   temporary tables.
7. **Put the files back.** The file store is `storage\private` in the project folder, unless `FILE_STORAGE_DIR` in
   `.env` points somewhere else; `<store>` stands for it. Rename `<store>` to `<store>-broken-<date>`, copy
   `<files>\private` to `<store>`, then check every file against the manifest:

   ```powershell
   (Get-FileHash '<files>\manifest.json' -Algorithm SHA256).Hash -eq (Get-Content '<files>\manifest.json.sha256').Split(' ')[0]
   $m = Get-Content '<files>\manifest.json' -Raw | ConvertFrom-Json
   $bad = @($m.files | Where-Object { (Get-FileHash (Join-Path '<store>' $_.path) -Algorithm SHA256).Hash -ne $_.sha256 })
   "$($m.files.Count) files in the manifest, $($bad.Count) do not match"
   ```

   The first line must print `True` and the last one must say that 0 do not match.
8. **Check the result before anyone signs in:**
   - `npx prisma migrate status` says "Database schema is up to date!".
   - `npm run db:verify-roles` and `npm run db:verify-extra` pass. Both also need the test database settings in
     `.env.test`.
9. **Start the application.** Sign in, open one candidate's resume and one voucher receipt, and look at the newest
   records: they tell you the moment the backup was taken.
10. **Tell people what is lost:** everything entered after that moment. Anyone invited after it must be invited again.
11. **Enable both scheduled tasks again** and run `npm run backup:daily` once, so a fresh pair exists.

## If something goes wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| Step 2 prints `False` | The dump is damaged | Use the previous pair |
| The rename in step 3 says the database "is being accessed by other users" | Something is still connected | Stop the application and both scheduled tasks, close other `psql` windows, try again |
| `pg_restore` stops with "role ... does not exist" | Step 4 was skipped | Create the accounts, drop the half-restored database, repeat step 5 |
| `pg_restore` stops with "already exists" | The database was not empty | Drop it and repeat step 5 with a new empty one |
| The check in step 6 shows `t`, or `db:verify-extra` fails on temporary tables | The four rights statements were not run, or not as the owner | Run step 6 again as `hr_app` |
| The application is very slow after a restore | `ANALYZE` was not run | Run `ANALYZE;` as `hr_app` |
| A resume opens as "not found" | The file was uploaded after the file backup, or the dump and the file folder are not a pair | Check the pair; otherwise the file is lost |

## Practising

`node scripts/ops/restore-drill.cjs --tests` practises this on the TEST database only: it backs up
`hr_recruitment_test`, restores into a new throw-away database, puts back the rights and the statistics, compares
the copy with its source, runs the database tests against the copy and drops it. Stop the test site first.

Measured on the PC on 7 Dec 2026 with the test database (about 1 MB, 85 tables, 3,117 rows): backup, restore, rights,
statistics and the whole comparison take 10 to 35 seconds; with the database tests about three minutes more. A real
restore is longer mainly by the time it takes to find the passwords and to decide.

Repeat the drill after any change to the backup scripts, and at least once on the hosted server before real data is
moved there.
