/**
 * TD-WMS Phase 1 — Registration, Idempotency & Confirmation Token Repository
 *
 * Handles cryptographic opaque confirmation token hashing, idempotency lookup,
 * duplicate active registration checks, and safe non-PII confirmation retrieval.
 */

import crypto from 'crypto';
import { PoolClient } from 'pg';
import { queryWorkshopDb } from '../../../db/pool';
import { WorkshopDomainError } from '../errors';

export function generateOpaqueConfirmationToken(): {
  rawToken: string;
  tokenHash: string;
} {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashConfirmationToken(rawToken);
  return { rawToken, tokenHash };
}

export function hashConfirmationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export interface IdempotencyRecordRow {
  id: string;
  workshop_id: string;
  idempotency_key: string;
  request_fingerprint_sha256: string;
  status: 'in_progress' | 'completed' | 'failed';
  registration_id: string | null;
  response_status_code: number | null;
  expires_at: Date;
}

export async function findIdempotencyRecordTx(
  client: PoolClient,
  workshopId: string,
  idempotencyKey: string
): Promise<IdempotencyRecordRow | null> {
  const res = await client.query<IdempotencyRecordRow>(
    `SELECT id, workshop_id, idempotency_key, request_fingerprint_sha256,
            status, registration_id, response_status_code, expires_at
     FROM registration_idempotency_keys
     WHERE workshop_id = $1 AND idempotency_key = $2`,
    [workshopId, idempotencyKey]
  );
  return res.rows[0] || null;
}

export async function hasActiveDuplicateRegistrationTx(
  client: PoolClient,
  workshopId: string,
  emailNormalized: string,
  phoneNormalized: string
): Promise<boolean> {
  const res = await client.query<{ exists_flag: number }>(
    `SELECT 1 AS exists_flag
     FROM workshop_registrations
     WHERE workshop_id = $1
       AND registration_status IN ('confirmed', 'payment_pending')
       AND (email_normalized = $2 OR phone_normalized = $3)
     LIMIT 1`,
    [workshopId, emailNormalized, phoneNormalized]
  );
  return res.rows.length > 0;
}

export async function generateRegistrationReferenceTx(client: PoolClient): Promise<string> {
  const seqRes = await client.query<{ seq: string }>(
    `SELECT nextval('registration_ref_seq')::text AS seq`
  );
  const year = new Date().getUTCFullYear();
  return `TD-REG-${year}-${seqRes.rows[0].seq}`;
}

export interface SafeConfirmationSummary {
  registrationRef: string;
  registrationStatus: 'confirmed' | 'payment_pending' | 'expired' | 'cancelled' | 'rejected';
  workshopCode: string;
  workshopSlug: string;
  workshopTitle: string;
  deliveryMode: string;
  timezone: string;
  startAt: string;
  endAt: string;
  publicVenueOrPlatform: string;
  isPaid: boolean;
  expectedAmountPaise: number;
  currency: string;
  paymentStatus: string;
  paymentInstructions: string;
  holdExpiresAt: string | null;
  registeredAt: string;
}

/**
 * Validates an opaque confirmation token (POST body only — never URL query string)
 * and returns a non-PII confirmation summary.
 */
export async function lookupConfirmationByToken(
  slug: string,
  rawToken: string
): Promise<SafeConfirmationSummary> {
  const tokenHash = hashConfirmationToken(rawToken);
  const res = await queryWorkshopDb<{
    registration_ref: string;
    registration_status: SafeConfirmationSummary['registrationStatus'];
    confirmation_token_expires_at: Date;
    hold_expires_at: Date | null;
    created_at: Date;
    workshop_code: string;
    slug: string;
    title: string;
    delivery_mode: string;
    timezone: string;
    start_at: Date;
    end_at: Date;
    public_venue_or_platform: string;
    is_paid: boolean;
    payment_instructions: string;
    expected_amount_paise: number;
    currency: string;
    payment_status: string;
  }>(
    `SELECT r.registration_ref, r.registration_status, r.confirmation_token_expires_at,
            r.hold_expires_at, r.created_at,
            w.workshop_code, w.slug, w.title, w.delivery_mode, w.timezone,
            w.start_at, w.end_at, w.public_venue_or_platform,
            w.is_paid, w.payment_instructions,
            p.expected_amount_paise, p.currency, p.payment_status
     FROM workshop_registrations r
     JOIN workshops w ON w.id = r.workshop_id
     JOIN registration_payments p ON p.registration_id = r.id
     WHERE w.slug = $1
       AND r.confirmation_token_hash = $2`,
    [slug, tokenHash]
  );

  const row = res.rows[0];
  if (!row) {
    throw new WorkshopDomainError(
      404,
      'CONFIRMATION_NOT_FOUND',
      'Confirmation details were not found or the token is invalid.'
    );
  }

  if (new Date(row.confirmation_token_expires_at).getTime() < Date.now()) {
    throw new WorkshopDomainError(
      410,
      'CONFIRMATION_TOKEN_EXPIRED',
      'This temporary confirmation link has expired. Please refer to your confirmation email.'
    );
  }

  return {
    registrationRef: row.registration_ref,
    registrationStatus: row.registration_status,
    workshopCode: row.workshop_code,
    workshopSlug: row.slug,
    workshopTitle: row.title,
    deliveryMode: row.delivery_mode,
    timezone: row.timezone,
    startAt: new Date(row.start_at).toISOString(),
    endAt: new Date(row.end_at).toISOString(),
    publicVenueOrPlatform: row.public_venue_or_platform,
    isPaid: row.is_paid,
    expectedAmountPaise: row.expected_amount_paise,
    currency: row.currency,
    paymentStatus: row.payment_status,
    paymentInstructions: row.is_paid && row.registration_status === 'payment_pending'
      ? row.payment_instructions
      : '',
    holdExpiresAt: row.hold_expires_at ? new Date(row.hold_expires_at).toISOString() : null,
    registeredAt: new Date(row.created_at).toISOString(),
  };
}
