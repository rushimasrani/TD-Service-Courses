-- TD-WMS Migration 0003: Registrations, Idempotency Keys, Answers, Payments & Attendance

CREATE SEQUENCE IF NOT EXISTS registration_ref_seq START WITH 100001 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS workshop_registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_ref VARCHAR(32) NOT NULL UNIQUE CHECK (registration_ref ~ '^TD-REG-[0-9]{4}-[0-9]{6,10}$'),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
  form_version_id UUID NOT NULL REFERENCES workshop_form_versions(id) ON DELETE RESTRICT,
  confirmation_token_hash CHAR(64) NOT NULL UNIQUE,
  confirmation_token_expires_at TIMESTAMPTZ NOT NULL,
  full_name VARCHAR(150) NOT NULL CHECK (LENGTH(TRIM(full_name)) >= 2),
  email_raw VARCHAR(255) NOT NULL,
  email_normalized VARCHAR(255) NOT NULL CHECK (email_normalized = LOWER(TRIM(email_normalized))),
  phone_raw VARCHAR(40) NOT NULL,
  phone_normalized VARCHAR(32) NOT NULL CHECK (phone_normalized ~ '^\+[1-9][0-9]{7,14}$'),
  participant_category VARCHAR(32) NOT NULL
    CHECK (participant_category IN ('student', 'fresher', 'working_professional')),
  organization_name VARCHAR(200) NOT NULL DEFAULT '',
  degree_or_designation VARCHAR(200) NOT NULL DEFAULT '',
  conditional_profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  city VARCHAR(120) NOT NULL DEFAULT '',
  registration_source VARCHAR(120) NOT NULL DEFAULT '',
  privacy_acknowledged BOOLEAN NOT NULL CHECK (privacy_acknowledged = TRUE),
  privacy_acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  marketing_consent BOOLEAN NOT NULL DEFAULT FALSE,
  registration_status VARCHAR(24) NOT NULL
    CHECK (registration_status IN ('confirmed', 'payment_pending', 'expired', 'cancelled', 'rejected')),
  seat_held BOOLEAN NOT NULL DEFAULT TRUE,
  hold_expires_at TIMESTAMPTZ NULL,
  retention_anonymized_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_reg_seat_held_matches_status CHECK (
    (seat_held = TRUE AND registration_status IN ('confirmed', 'payment_pending'))
    OR (seat_held = FALSE AND registration_status IN ('expired', 'cancelled', 'rejected'))
  ),
  CONSTRAINT chk_reg_hold_expiry_only_when_pending CHECK (
    (registration_status = 'payment_pending' AND hold_expires_at IS NOT NULL)
    OR (registration_status <> 'payment_pending' AND hold_expires_at IS NULL)
  )
);

-- Workshop-specific duplicate active registration prevention (email & normalized E.164 phone)
-- Same participant CAN register across different workshops, and can re-register if prior registration expired/cancelled/rejected.
CREATE UNIQUE INDEX IF NOT EXISTS uq_workshop_reg_active_email
  ON workshop_registrations (workshop_id, email_normalized)
  WHERE registration_status IN ('confirmed', 'payment_pending');

CREATE UNIQUE INDEX IF NOT EXISTS uq_workshop_reg_active_phone
  ON workshop_registrations (workshop_id, phone_normalized)
  WHERE registration_status IN ('confirmed', 'payment_pending');

CREATE INDEX IF NOT EXISTS idx_workshop_reg_workshop_status
  ON workshop_registrations (workshop_id, registration_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workshop_reg_pending_holds
  ON workshop_registrations (hold_expires_at)
  WHERE registration_status = 'payment_pending' AND seat_held = TRUE;

CREATE TABLE IF NOT EXISTS registration_idempotency_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  idempotency_key VARCHAR(128) NOT NULL CHECK (LENGTH(idempotency_key) >= 16 AND LENGTH(idempotency_key) <= 128),
  request_fingerprint_sha256 CHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'failed')),
  registration_id UUID NULL REFERENCES workshop_registrations(id) ON DELETE SET NULL,
  response_status_code INTEGER NULL CHECK (response_status_code IS NULL OR (response_status_code >= 200 AND response_status_code < 600)),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workshop_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_reg_idempotency_expires_at
  ON registration_idempotency_keys (expires_at);

CREATE TABLE IF NOT EXISTS registration_answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id UUID NOT NULL REFERENCES workshop_registrations(id) ON DELETE CASCADE,
  form_field_id UUID NOT NULL REFERENCES workshop_form_fields(id) ON DELETE RESTRICT,
  field_key VARCHAR(64) NOT NULL,
  answer_value_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (registration_id, form_field_id)
);

CREATE INDEX IF NOT EXISTS idx_registration_answers_reg_id
  ON registration_answers (registration_id);

CREATE TABLE IF NOT EXISTS registration_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id UUID NOT NULL UNIQUE REFERENCES workshop_registrations(id) ON DELETE RESTRICT,
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
  expected_amount_paise INTEGER NOT NULL CHECK (expected_amount_paise >= 0),
  paid_amount_paise INTEGER NULL CHECK (paid_amount_paise IS NULL OR paid_amount_paise >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  payment_status VARCHAR(24) NOT NULL
    CHECK (payment_status IN ('not_required', 'pending', 'verified', 'rejected', 'expired', 'refunded')),
  payment_method VARCHAR(50) NULL,
  payment_reference VARCHAR(120) NULL,
  verification_notes TEXT NULL,
  verified_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_registration_payments_workshop_status
  ON registration_payments (workshop_id, payment_status);

CREATE TABLE IF NOT EXISTS workshop_attendance (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  registration_id UUID NOT NULL UNIQUE REFERENCES workshop_registrations(id) ON DELETE RESTRICT,
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
  status VARCHAR(20) NOT NULL DEFAULT 'not_marked'
    CHECK (status IN ('not_marked', 'present', 'absent')),
  marked_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  marked_at TIMESTAMPTZ NULL,
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workshop_attendance_workshop_status
  ON workshop_attendance (workshop_id, status);
