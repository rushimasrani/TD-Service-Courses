/**
 * TD-WMS Phase 1 — Workshop & Form Versioning Repository
 *
 * Strictly parameterized SQL queries for workshops, sessions, trainers,
 * and versioned registration forms. Never exposes private_meeting_details
 * or unpublished draft records via public DTOs.
 */

import { PoolClient } from 'pg';
import { queryWorkshopDb } from '../../../db/pool';
import { WorkshopDomainError } from '../errors';
import { CustomFormFieldDefinition, StoredFormField } from '../validators';

export type PublicationStatus = 'draft' | 'published' | 'archived';
export type RegistrationOverride = 'auto' | 'force_open' | 'force_closed';
export type EventStatus = 'upcoming' | 'ongoing' | 'completed' | 'cancelled';
export type RegistrationAvailability = 'scheduled' | 'open' | 'closed' | 'full';
export type DeliveryMode = 'online' | 'offline' | 'hybrid';

export interface WorkshopRow {
  id: string;
  workshop_code: string;
  slug: string;
  title: string;
  tagline: string;
  short_description: string;
  detailed_description: string;
  category: string;
  delivery_mode: DeliveryMode;
  timezone: string;
  start_at: Date;
  end_at: Date;
  registration_open_at: Date;
  registration_close_at: Date;
  publication_status: PublicationStatus;
  registration_override: RegistrationOverride;
  event_status: EventStatus;
  is_paid: boolean;
  price_paise: number;
  currency: string;
  payment_instructions: string;
  payment_hold_minutes: number;
  capacity_limit: number | null;
  reserved_seats_count: number;
  public_venue_or_platform: string;
  private_meeting_details: string;
  learning_outcomes: string[];
  prerequisites: string[];
  target_audience: string[];
  faqs: Array<{ question: string; answer: string }>;
  poster_media_id: string | null;
  cover_media_id: string | null;
  seo_title: string;
  seo_description: string;
  active_form_version_id: string | null;
  retention_days: number;
  published_at: Date | null;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface WorkshopTrainerRow {
  id: string;
  display_order: number;
  full_name: string;
  title_or_role: string;
  organization: string;
  bio: string;
  linkedin_url: string | null;
  photo_media_id: string | null;
}

export interface WorkshopSessionRow {
  id: string;
  session_order: number;
  title: string;
  description: string;
  start_at: Date;
  end_at: Date;
  speaker_name: string;
}

export function computeEventLifecycle(
  workshop: Pick<WorkshopRow, 'event_status' | 'start_at' | 'end_at'>,
  now: Date = new Date()
): EventStatus {
  if (workshop.event_status === 'cancelled') return 'cancelled';
  const startMs = new Date(workshop.start_at).getTime();
  const endMs = new Date(workshop.end_at).getTime();
  const nowMs = now.getTime();
  if (nowMs < startMs) return 'upcoming';
  if (nowMs >= startMs && nowMs <= endMs) return 'ongoing';
  return 'completed';
}

export function computeRegistrationAvailability(
  workshop: Pick<
    WorkshopRow,
    | 'publication_status'
    | 'event_status'
    | 'registration_override'
    | 'registration_open_at'
    | 'registration_close_at'
    | 'start_at'
    | 'end_at'
    | 'capacity_limit'
    | 'reserved_seats_count'
  >,
  now: Date = new Date()
): RegistrationAvailability {
  const lifecycle = computeEventLifecycle(workshop, now);
  if (
    workshop.publication_status !== 'published' ||
    lifecycle === 'cancelled' ||
    lifecycle === 'completed'
  ) {
    return 'closed';
  }
  if (workshop.registration_override === 'force_closed') {
    return 'closed';
  }
  const nowMs = now.getTime();
  const openMs = new Date(workshop.registration_open_at).getTime();
  const closeMs = new Date(workshop.registration_close_at).getTime();

  if (workshop.registration_override !== 'force_open') {
    if (nowMs < openMs) return 'scheduled';
    if (nowMs > closeMs) return 'closed';
  }

  if (workshop.capacity_limit !== null && workshop.reserved_seats_count >= workshop.capacity_limit) {
    return 'full';
  }

  return 'open';
}

export function toPublicWorkshopSummary(row: WorkshopRow, now: Date = new Date()) {
  const eventLifecycle = computeEventLifecycle(row, now);
  const registrationAvailability = computeRegistrationAvailability(row, now);
  const remainingSeats =
    row.capacity_limit === null
      ? null
      : Math.max(0, row.capacity_limit - row.reserved_seats_count);

  return {
    id: row.id,
    workshopCode: row.workshop_code,
    slug: row.slug,
    title: row.title,
    tagline: row.tagline,
    shortDescription: row.short_description,
    category: row.category,
    deliveryMode: row.delivery_mode,
    timezone: row.timezone,
    startAt: new Date(row.start_at).toISOString(),
    endAt: new Date(row.end_at).toISOString(),
    registrationOpenAt: new Date(row.registration_open_at).toISOString(),
    registrationCloseAt: new Date(row.registration_close_at).toISOString(),
    eventLifecycle,
    registrationAvailability,
    isPaid: row.is_paid,
    pricePaise: row.price_paise,
    currency: row.currency,
    capacityLimit: row.capacity_limit,
    remainingSeats,
    publicVenueOrPlatform: row.public_venue_or_platform,
    posterMediaId: row.poster_media_id,
    coverMediaId: row.cover_media_id,
  };
}

const PUBLIC_WORKSHOP_COLUMNS = `
  id, workshop_code, slug, title, tagline, short_description, detailed_description,
  category, delivery_mode, timezone, start_at, end_at,
  registration_open_at, registration_close_at,
  publication_status, registration_override, event_status,
  is_paid, price_paise, currency, payment_instructions, payment_hold_minutes,
  capacity_limit, reserved_seats_count, public_venue_or_platform,
  learning_outcomes, prerequisites, target_audience, faqs,
  poster_media_id, cover_media_id, seo_title, seo_description,
  active_form_version_id, retention_days, published_at, cancelled_at, cancellation_reason,
  created_at, updated_at
`;

export async function listPublishedWorkshops(filters: {
  status: 'all' | 'upcoming' | 'ongoing' | 'completed';
  category?: string;
  mode?: DeliveryMode;
  search?: string;
  page: number;
  limit: number;
}) {
  const conditions: string[] = [`publication_status = 'published'`];
  const params: unknown[] = [];

  if (filters.status === 'upcoming') {
    conditions.push(`event_status <> 'cancelled' AND start_at > NOW()`);
  } else if (filters.status === 'ongoing') {
    conditions.push(`event_status <> 'cancelled' AND start_at <= NOW() AND end_at >= NOW()`);
  } else if (filters.status === 'completed') {
    conditions.push(`(event_status = 'completed' OR (event_status <> 'cancelled' AND end_at < NOW()))`);
  }

  if (filters.category) {
    params.push(filters.category);
    conditions.push(`LOWER(category) = LOWER($${params.length})`);
  }
  if (filters.mode) {
    params.push(filters.mode);
    conditions.push(`delivery_mode = $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${filters.search}%`);
    conditions.push(
      `(title ILIKE $${params.length} OR tagline ILIKE $${params.length} OR short_description ILIKE $${params.length})`
    );
  }

  const whereClause = conditions.join(' AND ');
  const countRes = await queryWorkshopDb<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM workshops WHERE ${whereClause}`,
    params
  );
  const total = Number.parseInt(countRes.rows[0]?.total || '0', 10);

  const offset = (filters.page - 1) * filters.limit;
  params.push(filters.limit, offset);

  const rowsRes = await queryWorkshopDb<WorkshopRow>(
    `SELECT ${PUBLIC_WORKSHOP_COLUMNS}
     FROM workshops
     WHERE ${whereClause}
     ORDER BY start_at ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const now = new Date();
  return {
    items: rowsRes.rows.map((r) => toPublicWorkshopSummary(r, now)),
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / filters.limit)),
    },
  };
}

export async function getPublishedWorkshopDetailBySlug(slug: string) {
  const res = await queryWorkshopDb<WorkshopRow>(
    `SELECT ${PUBLIC_WORKSHOP_COLUMNS}
     FROM workshops
     WHERE slug = $1 AND publication_status = 'published'`,
    [slug]
  );

  const row = res.rows[0];
  if (!row) {
    throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
  }

  const [trainersRes, sessionsRes] = await Promise.all([
    queryWorkshopDb<WorkshopTrainerRow>(
      `SELECT id, display_order, full_name, title_or_role, organization, bio, linkedin_url, photo_media_id
       FROM workshop_trainers
       WHERE workshop_id = $1
       ORDER BY display_order ASC`,
      [row.id]
    ),
    queryWorkshopDb<WorkshopSessionRow>(
      `SELECT id, session_order, title, description, start_at, end_at, speaker_name
       FROM workshop_sessions
       WHERE workshop_id = $1
       ORDER BY session_order ASC`,
      [row.id]
    ),
  ]);

  const now = new Date();
  return {
    ...toPublicWorkshopSummary(row, now),
    detailedDescription: row.detailed_description,
    paymentInstructions: row.is_paid ? row.payment_instructions : '',
    paymentHoldMinutes: row.is_paid ? row.payment_hold_minutes : null,
    learningOutcomes: row.learning_outcomes,
    prerequisites: row.prerequisites,
    targetAudience: row.target_audience,
    faqs: row.faqs,
    seoTitle: row.seo_title || row.title,
    seoDescription: row.seo_description || row.short_description,
    activeFormVersionId: row.active_form_version_id,
    cancellationReason: row.event_status === 'cancelled' ? row.cancellation_reason : null,
    trainers: trainersRes.rows.map((t) => ({
      id: t.id,
      displayOrder: t.display_order,
      fullName: t.full_name,
      titleOrRole: t.title_or_role,
      organization: t.organization,
      bio: t.bio,
      linkedinUrl: t.linkedin_url,
      photoMediaId: t.photo_media_id,
    })),
    sessions: sessionsRes.rows.map((s) => ({
      id: s.id,
      sessionOrder: s.session_order,
      title: s.title,
      description: s.description,
      startAt: new Date(s.start_at).toISOString(),
      endAt: new Date(s.end_at).toISOString(),
      speakerName: s.speaker_name,
    })),
  };
}

export async function getPublishedWorkshopAvailabilityBySlug(slug: string) {
  const res = await queryWorkshopDb<WorkshopRow>(
    `SELECT ${PUBLIC_WORKSHOP_COLUMNS}
     FROM workshops
     WHERE slug = $1 AND publication_status = 'published'`,
    [slug]
  );
  const row = res.rows[0];
  if (!row) {
    throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
  }

  const now = new Date();
  const eventLifecycle = computeEventLifecycle(row, now);
  const registrationAvailability = computeRegistrationAvailability(row, now);
  const remainingSeats =
    row.capacity_limit === null ? null : Math.max(0, row.capacity_limit - row.reserved_seats_count);

  return {
    slug: row.slug,
    eventLifecycle,
    registrationAvailability,
    isPaid: row.is_paid,
    pricePaise: row.price_paise,
    currency: row.currency,
    capacityLimit: row.capacity_limit,
    remainingSeats,
    registrationOpenAt: new Date(row.registration_open_at).toISOString(),
    registrationCloseAt: new Date(row.registration_close_at).toISOString(),
  };
}

export async function getPublishedWorkshopFormBySlug(slug: string) {
  const workshopRes = await queryWorkshopDb<
    Pick<WorkshopRow, 'id' | 'slug' | 'title' | 'active_form_version_id' | 'is_paid' | 'price_paise' | 'currency'>
  >(
    `SELECT id, slug, title, active_form_version_id, is_paid, price_paise, currency
     FROM workshops
     WHERE slug = $1 AND publication_status = 'published'`,
    [slug]
  );
  const workshop = workshopRes.rows[0];
  if (!workshop) {
    throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
  }
  if (!workshop.active_form_version_id) {
    throw new WorkshopDomainError(
      404,
      'WORKSHOP_FORM_UNAVAILABLE',
      'Registration form is not configured for this workshop.'
    );
  }

  const [versionRes, fieldsRes] = await Promise.all([
    queryWorkshopDb<{
      id: string;
      version_number: number;
      standard_fields_config: Record<string, unknown>;
    }>(
      `SELECT id, version_number, standard_fields_config
       FROM workshop_form_versions
       WHERE id = $1 AND workshop_id = $2`,
      [workshop.active_form_version_id, workshop.id]
    ),
    queryWorkshopDb<StoredFormField>(
      `SELECT id, form_version_id, field_key, label, help_text, field_type,
              is_required, options_json, validation_rules_json, display_order
       FROM workshop_form_fields
       WHERE form_version_id = $1
       ORDER BY display_order ASC, created_at ASC`,
      [workshop.active_form_version_id]
    ),
  ]);

  const version = versionRes.rows[0];
  if (!version) {
    throw new WorkshopDomainError(404, 'WORKSHOP_FORM_UNAVAILABLE', 'Form version not found.');
  }

  return {
    workshopSlug: workshop.slug,
    workshopTitle: workshop.title,
    isPaid: workshop.is_paid,
    pricePaise: workshop.price_paise,
    currency: workshop.currency,
    formVersionId: version.id,
    versionNumber: version.version_number,
    standardFieldsConfig: version.standard_fields_config,
    customFields: fieldsRes.rows.map((f) => ({
      id: f.id,
      fieldKey: f.field_key,
      label: f.label,
      helpText: f.help_text,
      fieldType: f.field_type,
      isRequired: f.is_required,
      options: f.options_json,
      validationRules: f.validation_rules_json,
      displayOrder: f.display_order,
    })),
  };
}

export async function lockWorkshopBySlugTx(
  client: PoolClient,
  slug: string
): Promise<WorkshopRow | null> {
  const res = await client.query<WorkshopRow>(
    `SELECT * FROM workshops WHERE slug = $1 FOR UPDATE`,
    [slug]
  );
  return res.rows[0] || null;
}

export async function lockWorkshopByIdTx(
  client: PoolClient,
  workshopId: string
): Promise<WorkshopRow | null> {
  const res = await client.query<WorkshopRow>(
    `SELECT * FROM workshops WHERE id = $1 FOR UPDATE`,
    [workshopId]
  );
  return res.rows[0] || null;
}

export async function getFormFieldsForVersionTx(
  client: PoolClient,
  formVersionId: string
): Promise<StoredFormField[]> {
  const res = await client.query<StoredFormField>(
    `SELECT id, form_version_id, field_key, label, help_text, field_type,
            is_required, options_json, validation_rules_json, display_order
     FROM workshop_form_fields
     WHERE form_version_id = $1
     ORDER BY display_order ASC, created_at ASC`,
    [formVersionId]
  );
  return res.rows;
}

/**
 * Form versioning foundation:
 * Creates a new immutable version (v1 or vN+1) for a workshop and sets active_form_version_id.
 * Never mutates an existing locked form version that already has participant registrations.
 */
export async function createFormVersionTx(
  client: PoolClient,
  params: {
    workshopId: string;
    standardFieldsConfig?: Record<string, unknown>;
    fields: CustomFormFieldDefinition[];
    createdBy?: string | null;
  }
): Promise<{ formVersionId: string; versionNumber: number }> {
  // Lock workshop to serialize version numbering
  const workshop = await lockWorkshopByIdTx(client, params.workshopId);
  if (!workshop) {
    throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
  }

  const maxRes = await client.query<{ max_ver: number }>(
    `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver
     FROM workshop_form_versions
     WHERE workshop_id = $1`,
    [params.workshopId]
  );
  const nextVersion = (maxRes.rows[0]?.max_ver ?? 0) + 1;

  const versionRes = await client.query<{ id: string }>(
    `INSERT INTO workshop_form_versions (workshop_id, version_number, is_locked, standard_fields_config, created_by)
     VALUES ($1, $2, FALSE, $3::jsonb, $4)
     RETURNING id`,
    [
      params.workshopId,
      nextVersion,
      JSON.stringify(params.standardFieldsConfig || {}),
      params.createdBy || null,
    ]
  );
  const formVersionId = versionRes.rows[0].id;

  for (let i = 0; i < params.fields.length; i++) {
    const f = params.fields[i];
    await client.query(
      `INSERT INTO workshop_form_fields (
         form_version_id, field_key, label, help_text, field_type,
         is_required, options_json, validation_rules_json, display_order
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)`,
      [
        formVersionId,
        f.fieldKey,
        f.label,
        f.helpText || '',
        f.fieldType,
        f.isRequired,
        JSON.stringify(f.options || []),
        JSON.stringify(f.validationRules || {}),
        f.displayOrder ?? i,
      ]
    );
  }

  await client.query(
    `UPDATE workshops
     SET active_form_version_id = $1, updated_at = NOW()
     WHERE id = $2`,
    [formVersionId, params.workshopId]
  );

  return { formVersionId, versionNumber: nextVersion };
}

/**
 * Prevents capacity reduction below currently reserved seats under row lock.
 * Also backed by database CHECK constraint chk_workshops_seats_within_capacity.
 */
export async function updateWorkshopCapacityTx(
  client: PoolClient,
  workshopId: string,
  newCapacityLimit: number | null
): Promise<WorkshopRow> {
  const workshop = await lockWorkshopByIdTx(client, workshopId);
  if (!workshop) {
    throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
  }

  if (newCapacityLimit !== null) {
    if (!Number.isInteger(newCapacityLimit) || newCapacityLimit <= 0) {
      throw new WorkshopDomainError(
        422,
        'INVALID_CAPACITY_LIMIT',
        'Capacity limit must be a positive integer or null (unlimited).'
      );
    }
    if (newCapacityLimit < workshop.reserved_seats_count) {
      throw new WorkshopDomainError(
        409,
        'CAPACITY_BELOW_RESERVED',
        `Cannot reduce capacity below the ${workshop.reserved_seats_count} currently reserved seat(s).`
      );
    }
  }

  const updated = await client.query<WorkshopRow>(
    `UPDATE workshops
     SET capacity_limit = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING *`,
    [newCapacityLimit, workshopId]
  );
  return updated.rows[0];
}
