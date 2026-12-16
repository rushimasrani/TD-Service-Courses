-- TD-WMS Migration 0002 DOWN (TEST ROLLBACK ONLY — NEVER RUN ON PRODUCTION WITH LIVE DATA)

ALTER TABLE IF EXISTS workshops DROP CONSTRAINT IF EXISTS fk_workshops_active_form_version;
ALTER TABLE IF EXISTS workshop_media DROP CONSTRAINT IF EXISTS fk_workshop_media_workshop;

DROP TABLE IF EXISTS workshop_form_fields;
DROP TABLE IF EXISTS workshop_form_versions;
DROP TABLE IF EXISTS workshop_trainers;
DROP TABLE IF EXISTS workshop_sessions;
DROP TABLE IF EXISTS admin_workshop_assignments;
DROP TABLE IF EXISTS workshops;
DROP TABLE IF EXISTS workshop_media;
DROP SEQUENCE IF EXISTS workshop_code_seq;
