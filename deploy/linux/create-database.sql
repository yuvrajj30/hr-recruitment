-- A NEW server only. Creates CafeOS's three database accounts and an empty database to restore a backup into.
--   sudo -u postgres psql -v ON_ERROR_STOP=1 < deploy/linux/create-database.sql
-- Then set each password (typed hidden, never written here):
--   sudo -u postgres psql -c '\password hr_app'        (and hr_runtime, hr_maintenance)
-- Table rights are NOT set here: they come with the restored backup. Do not run prisma/sql/m1-02 on the server.

-- Owner: migrations and backups. CREATEDB is for the restore check, which restores into a new database.
CREATE ROLE hr_app LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- The web app's account (as in prisma/sql/m1-01-create-runtime-role.sql).
CREATE ROLE hr_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 20;
ALTER ROLE hr_runtime SET statement_timeout = '30s';
ALTER ROLE hr_runtime SET idle_in_transaction_session_timeout = '30s';

-- The daily job's account (as in prisma/sql/m4-01-create-maintenance-role.sql).
CREATE ROLE hr_maintenance LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 10;
ALTER ROLE hr_maintenance SET statement_timeout = '60s';
ALTER ROLE hr_maintenance SET idle_in_transaction_session_timeout = '60s';

CREATE DATABASE hr_recruitment OWNER hr_app ENCODING 'UTF8' TEMPLATE template0;
GRANT CONNECT ON DATABASE hr_recruitment TO hr_runtime, hr_maintenance;
-- Nobody but the owner creates temporary tables. A restored backup does NOT carry the rights on the database itself
-- (docs/runbooks/restore.md, step 6): repeat everything from CREATE DATABASE on whenever the database is made again.
REVOKE TEMPORARY ON DATABASE hr_recruitment FROM PUBLIC;
GRANT TEMPORARY ON DATABASE hr_recruitment TO hr_app;
