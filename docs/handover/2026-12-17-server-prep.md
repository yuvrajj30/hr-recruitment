# Server preparation (WP8): status on 17 Dec 2026

Branch `m7/wp8-server`. **No server exists yet; none of this has run on one.** Guide: `docs/deploy/server-setup.md`.
The first run is the rehearsal, with test data only.

| Item | Result |
| --- | --- |
| Daily job on Linux (`scripts/ops/run-job.cjs`, systemd timer) | Retention, backup, expiry, backup check, health and disk check, off-server copy (restic). A failed step does not stop the next. A full disk is reported too |
| Alerts | The job calls a monitor after every run. `cafeos-alert.service` reports a job that was cut off. The guide adds a check of `/api/health` |
| S6, S7: backup age and damage | Age comes from the UTC time in the name, so a copied backup does not look fresh. The newest backup's checksum is computed again every day |
| Wrong backup folder | Old backups are deleted only in a folder that carries the marker `.cafeos-backups`. The first backup adds it, also on the PC: no manual step is needed there |
| G1: personal data in PostgreSQL's log | `deploy/linux/postgresql-cafeos.conf` leaves out values and statements |
| Link tokens in the web server's log | Screening and invitation links are blanked out, also inside the sign-in address |
| S12, S13 | Accepted: settings of a running program can be read only by the same user and root; a separate backup account would need rights that go past row-level security |
| S14 | Not done: `tz-restore-verify.cjs` is still used |

**Checked:** the tests for the server scripts and backup expiry, all tests that need no database, type check and lint.
An independent review found seven points. Five were fixed: the clone command, a marker for an empty file folder,
deleting the practice copy of the off-server backup, a "/" at the end of the monitor address, and the choice of the
newest file backup in the restore check. Two needed no change: old dumps made by hand expire too, on purpose, because
they hold the same people's data; and keeping the newest pair is already tested in
`tests/security/backup-expiry.test.ts`.

**Not checked:** the commands in the guide, the service files, Caddy's configuration, restic, and the changed database
backup script against a database. The rehearsal must cover them. `db:verify-extra` cannot run on a server, because it
also wants a test database.

**To check on the server (S9, S10):** modes of the settings and backup folders, and one complete restore from the
off-server copy.

**Owner:** server provider and region, domain, company for the off-server copy, monitoring service, a new mail app
password, and who looks after the server.
