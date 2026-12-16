-- TD-WMS PostgreSQL Privilege Separation Template
-- DO NOT EXECUTE AUTOMATICALLY. For manual review and execution by a DBA / infrastructure operator
-- during approved staging or production PostgreSQL provisioning.
--
-- Replaces <MIGRATOR_STRONG_PASSWORD> and <APP_STRONG_PASSWORD> via secret manager / interactive psql.
-- Enforces strict separation between DDL migration privileges and least-privilege runtime DML privileges.

-- 1. Create dedicated database (run as cluster admin on staging/prod)
-- CREATE DATABASE techdefends_wms ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;

-- Connect to techdefends_wms before executing the following:
-- \c techdefends_wms

-- 2. Create dedicated non-superuser roles
CREATE ROLE td_wms_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  PASSWORD '<REPLACE_WITH_MIGRATOR_STRONG_PASSWORD>';

CREATE ROLE td_wms_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
  PASSWORD '<REPLACE_WITH_APP_STRONG_PASSWORD>';

-- 3. Lock down default public schema creation
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 4. Create isolated workshop schema owned by the migrator role
CREATE SCHEMA IF NOT EXISTS td_wms AUTHORIZATION td_wms_migrator;

-- 5. Grant connection and minimal runtime schema usage to application role
GRANT CONNECT ON DATABASE techdefends_wms TO td_wms_migrator;
GRANT CONNECT ON DATABASE techdefends_wms TO td_wms_app;

GRANT USAGE ON SCHEMA td_wms TO td_wms_app;
-- Explicitly ensure td_wms_app CANNOT create/alter/drop objects in td_wms:
REVOKE CREATE ON SCHEMA td_wms FROM td_wms_app;

-- 6. Default privileges for tables and sequences created by td_wms_migrator in td_wms
-- Runtime app gets DML only (SELECT, INSERT, UPDATE, DELETE) and sequence USAGE/SELECT — ZERO TRUNCATE/DDL.
ALTER DEFAULT PRIVILEGES FOR ROLE td_wms_migrator IN SCHEMA td_wms
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO td_wms_app;

ALTER DEFAULT PRIVILEGES FOR ROLE td_wms_migrator IN SCHEMA td_wms
  GRANT USAGE, SELECT ON SEQUENCES TO td_wms_app;

-- 7. Pin search_path per role
ALTER ROLE td_wms_migrator SET search_path = td_wms, public;
ALTER ROLE td_wms_app SET search_path = td_wms, public;
ALTER ROLE td_wms_app SET timezone = 'UTC';
ALTER ROLE td_wms_migrator SET timezone = 'UTC';
