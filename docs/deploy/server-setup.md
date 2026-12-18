# Setting up CafeOS on one Linux server

For a Hostinger VPS (or any similar server) with **Ubuntu 24.04**, holding the app, PostgreSQL and the files.

**Status:** written from the code (updated 17 Dec 2026), **not yet run on a real server**. Treat the first run as the rehearsal and note
every step that differs. Use test data until it has passed.

Never paste passwords, keys or the contents of `.env` into a chat, an issue or a commit.

Throughout: replace `cafeos.example.com` with your domain and `SERVER_IP` with the server's address.

## 0. Before you start
- The server (suggested: 2 processors, 8 GB memory, 100 GB disk, India), with your SSH public key added.
- A domain with an **A record** pointing to `SERVER_IP`.
- A place at a **different company** from the server for off-server backups: a **shared drive in your Google
  Workspace**, used only for these backups, and a service account that can reach that shared drive and nothing else
  (step 8 shows how).
- Tell your legal reviewer where the server and the backup copy are, and that Google keeps deleted files recoverable
  by a Workspace administrator for 25 more days (the copies are encrypted; without the backup password they cannot be
  read).

## 1. Secure the server
Sign in once as root (`ssh root@SERVER_IP`):

```bash
apt update && apt full-upgrade -y
adduser deploy
usermod -aG sudo deploy
rsync --archive --chown=deploy:deploy ~/.ssh /home/deploy
```

Open a **second** window and check that `ssh deploy@SERVER_IP` works. Only then:

```bash
printf 'PasswordAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/00-cafeos.conf
systemctl restart ssh
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
apt install -y unattended-upgrades
dpkg-reconfigure -plow unattended-upgrades
```

Everything below is run as `deploy`.

Check the clock: `timedatectl` must say `System clock synchronized: yes` (otherwise `sudo timedatectl set-ntp true`).
Attendance, sign-in limits and link expiry all depend on it.

## 2. Install the software
PostgreSQL 17 (the version used on the PC):

```bash
sudo apt install -y postgresql-common ca-certificates curl git restic rclone
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt install -y postgresql-17
```

Node.js 22 (download the installer script, look at it, then run it):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o nodesource.sh
less nodesource.sh
sudo bash nodesource.sh
sudo apt install -y nodejs
```

Caddy: follow the "Debian, Ubuntu" steps at https://caddyserver.com/docs/install

PostgreSQL listens only on this machine. Leave it that way, and never open port 5432. Its CafeOS settings (nothing
personal in its own log) are put in place in step 3.

## 3. Folders, code and database accounts
```bash
sudo adduser --system --group --home /srv/cafeos cafeos
sudo install -d -o cafeos -g cafeos -m 750 /srv/cafeos /srv/cafeos/storage /srv/cafeos/storage/private
sudo install -d -o cafeos -g cafeos -m 700 /srv/cafeos/backups /srv/cafeos/logs /srv/cafeos/incoming
sudo -u cafeos sh -c 'echo "CafeOS private file storage" > /srv/cafeos/storage/private/.cafeos-storage'
sudo -u cafeos git -C /srv/cafeos clone https://github.com/yuvrajj30/hr-recruitment.git app
```

The small file `.cafeos-storage` marks the app's file folder: the file backup refuses a folder without it.

If the repository has been made private, add a read-only **deploy key** for the `cafeos` user first.

PostgreSQL's settings, and its log folder closed to other accounts:

```bash
sudo install -o postgres -g postgres -m 644 /srv/cafeos/app/deploy/linux/postgresql-cafeos.conf /etc/postgresql/17/main/conf.d/cafeos.conf
sudo chmod 1770 /var/log/postgresql
sudo systemctl restart postgresql
sudo -u postgres psql -tc "SHOW log_error_verbosity"
```

It must print `terse`. Then the database accounts and the empty database:

```bash
sudo cat /srv/cafeos/app/deploy/linux/create-database.sql | sudo -u postgres psql -v ON_ERROR_STOP=1
sudo -u postgres psql -c '\password hr_app'
sudo -u postgres psql -c '\password hr_runtime'
sudo -u postgres psql -c '\password hr_maintenance'
```

Use long passwords of letters and digits only (other characters would need encoding inside the addresses below).
Save them in your password manager.

## 4. Settings
Open a shell as the app's user; steps 4 to 6 run in it:

```bash
sudo -u cafeos -H bash
cd /srv/cafeos/app
umask 077
nano .env
```

```
DATABASE_URL=postgresql://hr_runtime:PASSWORD@localhost:5432/hr_recruitment
MIGRATION_DATABASE_URL=postgresql://hr_app:PASSWORD@localhost:5432/hr_recruitment
DB_OWNER_ROLE=hr_app
DB_MAINTENANCE_ROLE=hr_maintenance
DB_SESSION_TIME_ZONE=UTC
AUTH_SECRET=
APP_ORIGIN=https://cafeos.example.com
TRUSTED_PROXY_HOPS=1
CLIENT_IP_HEADER=x-forwarded-for
FILE_STORAGE_DIR=/srv/cafeos/storage/private
EMAIL_PROVIDER=none
```

- `AUTH_SECRET`: for the real move, copy the value from the PC. For practice, make a new one:
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- Email: `none` is right **for practice**: no real email goes out, and inviting people is switched off. For the real
  move, invitations need `EMAIL_PROVIDER=smtp` with `EMAIL_FROM`, `SMTP_HOST`, `SMTP_USER` and `SMTP_PASSWORD`
  (explained in `.env.example`). Use an app password made for this server, not one used anywhere else.
- Do not add `NODE_ENV` here, and do not create `.env.local` or `.env.production` on the server: the daily job
  reads only `.env` and `.env.maintenance`, and must see the same file folder as the app.
- `FILE_STORAGE_DIR` is also set in the two service files; keep all three the same.
- `HR_BACKUP_DIR` does not belong here: the service sets it, and manual commands below set it themselves.
- `TRUSTED_PROXY_HOPS=1` is right for Caddy alone. If you later put another proxy (such as Cloudflare) in front,
  this must change, or sign-in limits can be bypassed or can lock everyone out.
- The other settings in `.env.example` have sensible defaults.

Then `nano .env.maintenance`:

```
MAINTENANCE_DATABASE_URL=postgresql://hr_maintenance:PASSWORD@localhost:5432/hr_recruitment
```

## 5. Bring in data (a restore, never an empty database)
The database is always created by **restoring a backup**: the table rights travel with it.

**For practice**, use the TEST database. On the PC (PowerShell):

```powershell
& "C:\Program Files\PostgreSQL\17\bin\pg_dump.exe" --format=custom --host localhost --username hr_app --dbname hr_recruitment_test --file "$HOME\cafeos-practice.dump"
```

```powershell
scp "$HOME\cafeos-practice.dump" deploy@SERVER_IP:
```

```powershell
scp -r C:\Projects\hr-recruitment\storage\test-private deploy@SERVER_IP:practice-files
```

On the server, as `deploy`:

```bash
sudo mv ~/cafeos-practice.dump /srv/cafeos/incoming/
sudo cp -a ~/practice-files/. /srv/cafeos/storage/private/
sudo chown -R cafeos:cafeos /srv/cafeos/incoming /srv/cafeos/storage
sudo chmod -R go-rwx /srv/cafeos/storage/private /srv/cafeos/incoming
```

Then in the `cafeos` shell:

```bash
pg_restore --exit-on-error --host localhost --username hr_app --dbname hr_recruitment /srv/cafeos/incoming/cafeos-practice.dump
psql --host localhost --username hr_app --dbname hr_recruitment -c 'ANALYZE'
psql --host localhost --username hr_app --dbname hr_recruitment -tc "SELECT has_database_privilege('hr_runtime', 'hr_recruitment', 'TEMPORARY'), has_database_privilege('hr_maintenance', 'hr_recruitment', 'TEMPORARY')"
```

The last line must print `f | f`. If it prints a `t`, the rights at the end of `create-database.sql` are missing: repeat
those lines (step 6 of `docs/runbooks/restore.md` explains why a backup does not bring them).

Then delete the copies in `/srv/cafeos/incoming`, in your home folder on the server and on the PC. Nothing else ever
deletes them.

## 6. Build and check
```bash
npm ci
npx prisma generate
npx prisma migrate status
npm run build
npm run db:verify-roles
```

`npm ci` must install **everything** (the daily job needs the development tools). `migrate status` must say the
database is up to date. The check must pass. (`db:verify-extra` cannot run here: it also wants a test database, which a
server does not have.) Type `exit` to leave the `cafeos` shell.

## 7. Run it
```bash
sudo cp /srv/cafeos/app/deploy/linux/cafeos.service /etc/systemd/system/
sudo cp /srv/cafeos/app/deploy/linux/cafeos-housekeeping.service /etc/systemd/system/
sudo cp /srv/cafeos/app/deploy/linux/cafeos-housekeeping.timer /etc/systemd/system/
sudo cp /srv/cafeos/app/deploy/linux/cafeos-alert.service /etc/systemd/system/
sudo cp /srv/cafeos/app/deploy/linux/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl daemon-reload
sudo systemctl enable --now cafeos
sudo systemctl reload caddy
```

In `Caddyfile`, put your domain in. **While the data is test data, turn on the `basic_auth` lines**: test accounts
must not be open to the internet.

Check: `curl -s http://127.0.0.1:3000/api/health` answers `{"status":"ok"}` (if not, `journalctl -u cafeos` names what is
wrong); `https://cafeos.example.com` shows the sign-in page; sign in as each of the three roles; upload and download
a file; `journalctl -u cafeos -n 50` shows no errors.

## 8. Backups, daily job and alerts
**The Google side, once (in a browser, signed in as a Workspace administrator):**
1. In Google Drive, make a new **shared drive** named `CafeOS backups`. Put nothing else in it, and add no people
   apart from the administrators who need it. Its ID is the last part of its address
   (`drive.google.com/drive/folders/THIS-PART`).
2. At `console.cloud.google.com`, make a project (for example `cafeos-backups`), then under **APIs and services**
   turn on the **Google Drive API**.
3. Under **IAM and admin → Service accounts**, create a service account (for example `cafeos-backup`). It needs no
   roles in the project. Open it, then **Keys → Add key → Create new key → JSON**. A file downloads: this key opens
   the backups, so treat it like a password and delete it from your computer once it is on the server. (If Google
   refuses to create the key, your organisation blocks it: a Super Admin can allow it for this one project under
   **IAM and admin → Organisation policies → Disable service account key creation**.)
4. Back in the shared drive, **Manage members**: add the service account's email address (it ends in
   `.iam.gserviceaccount.com`) as **Manager**. Content manager is not enough: the job permanently deletes expired
   copies, which only a Manager may do.

**On the server:** copy the key file to the server (for example with `scp`, into your own home folder), then:

```bash
sudo install -d -m 755 /etc/cafeos
sudo install -o cafeos -g cafeos -m 400 ~/KEY-FILE.json /etc/cafeos/drive-service-account.json && shred -u ~/KEY-FILE.json
```

Then the settings and the backup password:

```bash
sudo cp /srv/cafeos/app/deploy/linux/backup.env.example /etc/cafeos/backup.env
sudo chmod 600 /etc/cafeos/backup.env
sudo nano /etc/cafeos/backup.env
sudo nano /etc/cafeos/restic-password
sudo chown cafeos:cafeos /etc/cafeos/restic-password
sudo chmod 400 /etc/cafeos/restic-password
```

In `backup.env`, put in the shared drive's ID (`RCLONE_CONFIG_CAFEOSDRIVE_TEAM_DRIVE`). Leave the other rclone lines as
they are.

**Put a second copy of the restic password in your password manager.** If the server is lost and the password was
only on it, the off-server backups cannot be opened. (A lost key file is not a problem: make a new key for the same
service account.)

Check that the server reaches the shared drive (it must answer without an error, and list nothing yet):

```bash
sudo bash -c 'set -a; . /etc/cafeos/backup.env; HOME=/srv/cafeos runuser -m -u cafeos -- rclone lsd cafeosdrive:'
```

Create the off-server repository once, then turn the timer on and run it now:

```bash
sudo bash -c 'set -a; . /etc/cafeos/backup.env; HOME=/srv/cafeos runuser -m -u cafeos -- restic init --repo "$HR_RESTIC_REPOSITORY"'
sudo systemctl enable --now cafeos-housekeeping.timer
sudo systemctl start cafeos-housekeeping.service
sudo cat /srv/cafeos/logs/STATUS-daily.txt
```

It must start with `OK`. Without an off-server destination it says `FAILED`, on purpose. Logs are in `/srv/cafeos/logs/`.
In the shared drive, a folder `cafeos-backups` now holds files with long random names: that is the encrypted copy.
After the first copies have expired (30 days on), check that the shared drive's **trash** stays empty.

**Alerts.** Make two checks in a monitoring service of your choice:
1. A daily "heartbeat" check; put its address in `HR_ALERT_PING_URL`. It alerts when the job fails or never runs.
2. A website check on `https://cafeos.example.com/api/health` every few minutes, expecting status 200. It fails when the
   app, the database or the file folder is not working (the sign-in page alone would still look fine). Turn on the
   service's warning for an expiring certificate. While the practice password is on, the check must send it too.

Neither sends any CafeOS data. The daily job also fails when a disk is nearly full (below 10% or 2 GB free). Test both
alerts once: `sudo systemctl start cafeos-alert.service` must reach you, and so must `sudo systemctl stop cafeos`
(start it again afterwards).

## 9. Prove a restore (before real data, then every three months)
The check restores a backup into a new database and compares it with the live one, so nothing may change in between:
stop the app first.

```bash
sudo systemctl stop cafeos
sudo -u cafeos -H bash
cd /srv/cafeos/app
export HR_BACKUP_DIR=/srv/cafeos/backups
node scripts/ops/db-backup.cjs restore-drill
node scripts/ops/storage-backup.cjs
ls -t $HR_BACKUP_DIR | head
FILE_STORAGE_DIR=/srv/cafeos/storage/private node scripts/tz-ops/tz-restore-verify.cjs --dump $HR_BACKUP_DIR/NAME.dump --storage $HR_BACKUP_DIR/storage-private-STAMP --drop
exit
sudo systemctl start cafeos
```

It must end with `RESTORE VERIFIED`. (Only this check is used from `scripts/tz-ops`. Never run the other scripts
there.)

**From the off-server copy** (the case that matters if the server is lost), with the settings of step 8:

```bash
sudo bash -c 'set -a; . /etc/cafeos/backup.env; HOME=/srv/cafeos runuser -m -u cafeos -- restic snapshots --repo "$HR_RESTIC_REPOSITORY" --tag cafeos'
sudo bash -c 'set -a; . /etc/cafeos/backup.env; HOME=/srv/cafeos runuser -m -u cafeos -- restic restore latest --repo "$HR_RESTIC_REPOSITORY" --tag cafeos --target /srv/cafeos/incoming/offsite'
```

The files appear under `offsite/srv/cafeos/backups/`. On a new server, follow steps 1 to 4, then restore that dump
as in step 5 and copy the `private` folder into `/srv/cafeos/storage/`.

**After a practice run, delete the folder `/srv/cafeos/incoming/offsite`.** It holds everyone's data, and nothing else
ever removes it.

Write down how long it took.

## 10. Moving the real data (once)
Only after the legal review of the privacy notices, and after the practice run and restore check have passed.

1. **First release the waiting database changes on the PC**, following the hand-over report. Do one change at a time:
   release, check, and only then move.
2. Empty the practice server's data: `sudo systemctl stop cafeos`, drop and re-create the database
   (`sudo -u postgres dropdb hr_recruitment`, then everything from `CREATE DATABASE` to the end of
   `create-database.sql`), delete the practice files in `/srv/cafeos/storage/private` (but keep `.cafeos-storage`), the practice backups, and
   start a new restic repository: empty the practice one with
   `sudo bash -c 'set -a; . /etc/cafeos/backup.env; HOME=/srv/cafeos runuser -m -u cafeos -- rclone purge cafeosdrive:cafeos-backups'`
   (deleted for good, not moved to the trash), then run the `restic init` of step 8 again.
3. On the PC: stop the app, and **turn off both its scheduled tasks** so they cannot keep working on the old copy:
   ```powershell
   Get-ScheduledTask -TaskPath '\CafeOS\' | Disable-ScheduledTask
   ```
4. On the PC, back up (from `C:\Projects\hr-recruitment`):
   ```powershell
   node scripts/ops/db-backup.cjs before-move
   ```
   ```powershell
   node scripts/ops/storage-backup.cjs
   ```
5. Copy that dump, its `.sha256`, and the `private` folder of that file backup to the server. Check the dump
   (`sha256sum NAME.dump` must show the code in the `.sha256` file), then restore both as in step 5, with `ANALYZE` and
   the rights check. Put the real email settings in `.env`.
6. Run step 6, start the app, remove the `basic_auth` lines, and check record counts, sign-in and a file download.
7. Run the daily job once and check `STATUS-daily.txt`.

**Going back:** until people start entering data on the server, stop it and turn the PC's app and both tasks on again.
After that, going back loses the new entries. Never use both at once.

**After 30 days** on the server, delete the PC's database, uploaded files and backup folder. The privacy notice
promises that removed people disappear from backups within 30 days, and nothing on the PC does that any more.

## Updating the app later
Follow the release rehearsal in the hand-over report. In short: run the daily job (a fresh backup), stop the app,
then in the `cafeos` shell `git pull`, `npm ci`, `npx prisma generate`, `npx prisma migrate deploy` (only for a
rehearsed release), `npm run build`, `npm run db:verify-roles`; then start the app and check it.
If a file in `deploy/linux` changed, copy it again as in steps 3 and 7.

## What this setup does not cover
- **One server:** if it fails, CafeOS is down until it is restored.
- **At most a day of data** can be lost, back to the last daily backup.
- Someone who takes over the server can also delete the off-server copies, because the job removes expired ones.
  Protect the Hostinger and Google accounts with two-step sign-in.
- Nobody is told about repeated errors in the app's log (`journalctl -u cafeos`); look at it after every update.
- Renewing the domain name: turn on automatic renewal. When it lapses, nobody can reach CafeOS.
- Setting up a database from nothing (a new install without a backup) is not supported by this guide.
