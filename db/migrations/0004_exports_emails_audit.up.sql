-- TD-WMS Migration 0004: Persistent Excel Export Jobs, Email Job Queue & Audit Logging Foundation

CREATE SEQUENCE IF NOT EXISTS export_snapshot_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS workshop_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
  trigger_reason VARCHAR(40) NOT NULL CHECK (
    trigger_reason IN (
      'registration_created',
      'payment_verified',
      'payment_recovered',
      'hold_expired',
      'status_changed',
      'attendance_updated',
      'manual_regenerate'
    )
  ),
  status VARCHAR(24) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'failed_retrying', 'dead_letter', 'superseded')),
  snapshot_version BIGINT NOT NULL DEFAULT nextval('export_snapshot_seq'),
  dedup_key VARCHAR(160) NULL,
  file_relative_path VARCHAR(255) NULL,
  file_size_bytes BIGINT NULL CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  file_sha256 CHAR(64) NULL,
  row_count INTEGER NULL CHECK (row_count IS NULL OR row_count >= 0),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0 AND max_attempts <= 20),
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner VARCHAR(120) NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  last_error_code VARCHAR(100) NULL,
  last_error_safe_message TEXT NULL,
  requested_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workshop_exports_queue
  ON workshop_exports (status, next_retry_at)
  WHERE status IN ('queued', 'failed_retrying');

CREATE INDEX IF NOT EXISTS idx_workshop_exports_lease
  ON workshop_exports (lease_expires_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_workshop_exports_workshop_snapshot
  ON workshop_exports (workshop_id, snapshot_version DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workshop_exports_dedup_active
  ON workshop_exports (dedup_key)
  WHERE dedup_key IS NOT NULL AND status IN ('queued', 'processing', 'failed_retrying');

CREATE TABLE IF NOT EXISTS email_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NULL REFERENCES workshops(id) ON DELETE SET NULL,
  registration_id UUID NULL REFERENCES workshop_registrations(id) ON DELETE SET NULL,
  template_type VARCHAR(40) NOT NULL CHECK (
    template_type IN (
      'free_confirmed',
      'paid_pending',
      'paid_confirmed',
      'workshop_cancelled',
      'admin_password_reset'
    )
  ),
  idempotency_key VARCHAR(160) NOT NULL UNIQUE,
  recipient_email VARCHAR(255) NOT NULL CHECK (POSITION('@' IN recipient_email) > 1),
  subject VARCHAR(255) NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'sent', 'failed_retrying', 'dead_letter', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0 AND max_attempts <= 20),
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner VARCHAR(120) NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  provider_message_id VARCHAR(255) NULL,
  last_error_code VARCHAR(100) NULL,
  last_error_safe TEXT NULL,
  triggered_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  sent_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_jobs_queue
  ON email_jobs (status, next_retry_at)
  WHERE status IN ('queued', 'failed_retrying');

CREATE INDEX IF NOT EXISTS idx_email_jobs_lease
  ON email_jobs (lease_expires_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_email_jobs_registration
  ON email_jobs (registration_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  actor_role_code VARCHAR(50) NULL,
  action VARCHAR(100) NOT NULL CHECK (LENGTH(TRIM(action)) >= 3),
  target_type VARCHAR(60) NOT NULL,
  target_id VARCHAR(128) NOT NULL,
  workshop_id UUID NULL REFERENCES workshops(id) ON DELETE SET NULL,
  outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address INET NULL,
  user_agent VARCHAR(255) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_workshop ON audit_logs (workshop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action, created_at DESC);
