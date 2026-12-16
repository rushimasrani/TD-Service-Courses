-- TD-WMS Migration 0002: Workshops, Media Metadata, Assignments, Trainers, Sessions & Versioned Forms

CREATE SEQUENCE IF NOT EXISTS workshop_code_seq START WITH 1 INCREMENT BY 1;

CREATE TABLE IF NOT EXISTS workshop_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NULL,
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('poster', 'cover', 'trainer_photo')),
  storage_key VARCHAR(255) NOT NULL UNIQUE CHECK (storage_key ~ '^[a-zA-Z0-9._\-]{8,255}$'),
  mime_type VARCHAR(64) NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
  width INTEGER NOT NULL CHECK (width > 0 AND width <= 8000),
  height INTEGER NOT NULL CHECK (height > 0 AND height <= 8000),
  sha256 CHAR(64) NOT NULL,
  uploaded_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workshops (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_code VARCHAR(32) NOT NULL UNIQUE CHECK (workshop_code ~ '^TD-WS-[0-9]{4}-[0-9]{3,6}$'),
  slug VARCHAR(160) NOT NULL UNIQUE CHECK (slug = LOWER(slug) AND slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  title VARCHAR(200) NOT NULL CHECK (LENGTH(TRIM(title)) >= 3),
  tagline VARCHAR(280) NOT NULL DEFAULT '',
  short_description TEXT NOT NULL DEFAULT '',
  detailed_description TEXT NOT NULL DEFAULT '',
  category VARCHAR(100) NOT NULL DEFAULT 'Cybersecurity',
  delivery_mode VARCHAR(16) NOT NULL CHECK (delivery_mode IN ('online', 'offline', 'hybrid')),
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  registration_open_at TIMESTAMPTZ NOT NULL,
  registration_close_at TIMESTAMPTZ NOT NULL,
  publication_status VARCHAR(16) NOT NULL DEFAULT 'draft'
    CHECK (publication_status IN ('draft', 'published', 'archived')),
  registration_override VARCHAR(16) NOT NULL DEFAULT 'auto'
    CHECK (registration_override IN ('auto', 'force_open', 'force_closed')),
  event_status VARCHAR(16) NOT NULL DEFAULT 'upcoming'
    CHECK (event_status IN ('upcoming', 'ongoing', 'completed', 'cancelled')),
  is_paid BOOLEAN NOT NULL DEFAULT FALSE,
  price_paise INTEGER NOT NULL DEFAULT 0 CHECK (price_paise >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  payment_instructions TEXT NOT NULL DEFAULT '',
  payment_hold_minutes INTEGER NOT NULL DEFAULT 1440 CHECK (payment_hold_minutes > 0 AND payment_hold_minutes <= 10080),
  capacity_limit INTEGER NULL CHECK (capacity_limit IS NULL OR capacity_limit > 0),
  reserved_seats_count INTEGER NOT NULL DEFAULT 0 CHECK (reserved_seats_count >= 0),
  public_venue_or_platform TEXT NOT NULL DEFAULT '',
  private_meeting_details TEXT NOT NULL DEFAULT '',
  learning_outcomes JSONB NOT NULL DEFAULT '[]'::jsonb,
  prerequisites JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_audience JSONB NOT NULL DEFAULT '[]'::jsonb,
  faqs JSONB NOT NULL DEFAULT '[]'::jsonb,
  poster_media_id UUID NULL REFERENCES workshop_media(id) ON DELETE SET NULL,
  cover_media_id UUID NULL REFERENCES workshop_media(id) ON DELETE SET NULL,
  seo_title VARCHAR(200) NOT NULL DEFAULT '',
  seo_description VARCHAR(320) NOT NULL DEFAULT '',
  active_form_version_id UUID NULL,
  retention_days INTEGER NOT NULL DEFAULT 365 CHECK (retention_days >= 30 AND retention_days <= 3650),
  created_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL,
  cancellation_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_workshops_event_dates CHECK (end_at > start_at),
  CONSTRAINT chk_workshops_reg_window CHECK (registration_close_at > registration_open_at),
  CONSTRAINT chk_workshops_pricing CHECK ((is_paid = FALSE AND price_paise = 0) OR (is_paid = TRUE AND price_paise > 0)),
  CONSTRAINT chk_workshops_seats_within_capacity CHECK (capacity_limit IS NULL OR reserved_seats_count <= capacity_limit)
);

CREATE INDEX IF NOT EXISTS idx_workshops_published_start
  ON workshops (start_at ASC)
  WHERE publication_status = 'published';

CREATE INDEX IF NOT EXISTS idx_workshops_category
  ON workshops (category);

CREATE INDEX IF NOT EXISTS idx_workshops_event_status
  ON workshops (event_status);

ALTER TABLE workshop_media
  ADD CONSTRAINT fk_workshop_media_workshop
  FOREIGN KEY (workshop_id) REFERENCES workshops(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_workshop_media_workshop_id
  ON workshop_media (workshop_id);

CREATE TABLE IF NOT EXISTS admin_workshop_assignments (
  admin_user_id UUID NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  assigned_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (admin_user_id, workshop_id)
);

CREATE INDEX IF NOT EXISTS idx_admin_workshop_assignments_workshop
  ON admin_workshop_assignments (workshop_id);

CREATE TABLE IF NOT EXISTS workshop_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  session_order INTEGER NOT NULL CHECK (session_order >= 0),
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  speaker_name VARCHAR(150) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_at > start_at)
);

CREATE INDEX IF NOT EXISTS idx_workshop_sessions_order
  ON workshop_sessions (workshop_id, session_order);

CREATE TABLE IF NOT EXISTS workshop_trainers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  display_order INTEGER NOT NULL DEFAULT 0 CHECK (display_order >= 0),
  full_name VARCHAR(150) NOT NULL,
  title_or_role VARCHAR(150) NOT NULL DEFAULT '',
  organization VARCHAR(150) NOT NULL DEFAULT 'TechDefends Academy',
  bio TEXT NOT NULL DEFAULT '',
  linkedin_url VARCHAR(300) NULL,
  photo_media_id UUID NULL REFERENCES workshop_media(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workshop_trainers_order
  ON workshop_trainers (workshop_id, display_order);

CREATE TABLE IF NOT EXISTS workshop_form_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workshop_id UUID NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  is_locked BOOLEAN NOT NULL DEFAULT FALSE,
  standard_fields_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workshop_id, version_number)
);

ALTER TABLE workshops
  ADD CONSTRAINT fk_workshops_active_form_version
  FOREIGN KEY (active_form_version_id) REFERENCES workshop_form_versions(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS workshop_form_fields (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_version_id UUID NOT NULL REFERENCES workshop_form_versions(id) ON DELETE CASCADE,
  field_key VARCHAR(64) NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  label VARCHAR(200) NOT NULL CHECK (LENGTH(TRIM(label)) >= 1),
  help_text VARCHAR(300) NOT NULL DEFAULT '',
  field_type VARCHAR(24) NOT NULL CHECK (
    field_type IN ('short_text', 'long_text', 'dropdown', 'radio', 'checkbox_multi', 'number', 'yes_no')
  ),
  is_required BOOLEAN NOT NULL DEFAULT FALSE,
  options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  validation_rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  display_order INTEGER NOT NULL DEFAULT 0 CHECK (display_order >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (form_version_id, field_key)
);

CREATE INDEX IF NOT EXISTS idx_workshop_form_fields_order
  ON workshop_form_fields (form_version_id, display_order);
