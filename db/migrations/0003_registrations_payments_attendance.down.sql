-- TD-WMS Migration 0003 DOWN (TEST ROLLBACK ONLY — NEVER RUN ON PRODUCTION WITH LIVE DATA)

DROP TABLE IF EXISTS workshop_attendance;
DROP TABLE IF EXISTS registration_payments;
DROP TABLE IF EXISTS registration_answers;
DROP TABLE IF EXISTS registration_idempotency_keys;
DROP TABLE IF EXISTS workshop_registrations;
DROP SEQUENCE IF EXISTS registration_ref_seq;
