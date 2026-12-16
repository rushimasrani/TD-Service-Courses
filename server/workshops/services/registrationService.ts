/**
 * TD-WMS Phase 1 — Transactional Registration, Seat Allocation & Hold Expiration Service
 *
 * Lock Ordering Contract (Deadlock-Free):
 *   1. Always acquire `SELECT ... FROM workshops WHERE ... FOR UPDATE` FIRST.
 *   2. Then inspect/update `registration_idempotency_keys`, `workshop_registrations`,
 *      `registration_payments`, `workshop_attendance`, `workshop_exports`, `email_jobs`.
 *
 * Guarantees:
 * - Zero overbooking under simultaneous last-seat concurrency
 * - Strict idempotency bound to (workshop_id, idempotency_key) + canonical SHA-256 fingerprint
 * - Unpaid seat holds never extend past registration_close_at or workshop start_at
 * - Expired registrations are NEVER silently confirmed on late payment; require explicit recovery with fresh capacity check
 * - Atomic outbox job creation for Excel export & transactional email in the exact same DB transaction
 */

import crypto from 'crypto';
import { withWorkshopTransaction } from '../../../db/pool';
import { getWorkshopDbConfig } from '../../../db/config';
import { WorkshopDomainError, isPgErrorCode, getPgConstraintName } from '../errors';
import {
  parseAndNormalizeRegistrationInput,
  validateCustomFormAnswers,
  validateIdempotencyKey,
} from '../validators';
import {
  computeEventLifecycle,
  computeRegistrationAvailability,
  getFormFieldsForVersionTx,
  lockWorkshopByIdTx,
  lockWorkshopBySlugTx,
} from '../repositories/workshopRepository';
import {
  findIdempotencyRecordTx,
  generateOpaqueConfirmationToken,
  generateRegistrationReferenceTx,
  hasActiveDuplicateRegistrationTx,
} from '../repositories/registrationRepository';
import {
  enqueueEmailJobTx,
  enqueueExportJobTx,
  writeAuditLogTx,
} from '../repositories/jobRepository';

export function computeUnpaidHoldExpiry(params: {
  now: Date;
  holdMinutes: number;
  registrationCloseAt: Date;
  workshopStartAt: Date;
}): Date {
  const rawExpiryMs = params.now.getTime() + params.holdMinutes * 60 * 1000;
  const closeMs = new Date(params.registrationCloseAt).getTime();
  const startMs = new Date(params.workshopStartAt).getTime();
  const cappedMs = Math.min(rawExpiryMs, closeMs, startMs);
  return new Date(cappedMs);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export interface RegistrationResult {
  httpStatus: 200 | 201;
  idempotentReplay: boolean;
  registrationId: string;
  registrationRef: string;
  registrationStatus: 'confirmed' | 'payment_pending';
  confirmationToken: string;
  confirmationTokenExpiresAt: string;
  workshopCode: string;
  workshopSlug: string;
  workshopTitle: string;
  isPaid: boolean;
  expectedAmountPaise: number;
  currency: string;
  paymentInstructions: string;
  holdExpiresAt: string | null;
}

export async function registerForWorkshop(params: {
  slug: string;
  rawBody: unknown;
  idempotencyKeyHeader: string | undefined;
  now?: Date;
}): Promise<RegistrationResult> {
  const idempotencyKey = validateIdempotencyKey(params.idempotencyKeyHeader);
  const normalized = parseAndNormalizeRegistrationInput(params.rawBody);
  const cfg = getWorkshopDbConfig();
  const now = params.now || new Date();

  try {
    return await withWorkshopTransaction<RegistrationResult>(async (client) => {
      // 1. Acquire per-workshop row lock FIRST to serialize capacity, idempotency, and hold transitions
      const workshop = await lockWorkshopBySlugTx(client, params.slug);
      if (!workshop || workshop.publication_status !== 'published') {
        throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
      }

      // 2. Check idempotency record for (workshop_id, idempotency_key)
      const existingIdem = await findIdempotencyRecordTx(client, workshop.id, idempotencyKey);
      if (existingIdem) {
        const samePayload = timingSafeHexEqual(
          existingIdem.request_fingerprint_sha256,
          normalized.requestFingerprintSha256
        );
        if (!samePayload) {
          throw new WorkshopDomainError(
            409,
            'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH',
            'This Idempotency-Key was already used with a different registration payload.'
          );
        }

        if (existingIdem.status === 'completed' && existingIdem.registration_id) {
          const existingRegRes = await client.query<{
            id: string;
            registration_ref: string;
            registration_status: 'confirmed' | 'payment_pending';
            hold_expires_at: Date | null;
          }>(
            `SELECT id, registration_ref, registration_status, hold_expires_at
             FROM workshop_registrations
             WHERE id = $1 AND workshop_id = $2`,
            [existingIdem.registration_id, workshop.id]
          );
          const reg = existingRegRes.rows[0];
          if (reg && (reg.registration_status === 'confirmed' || reg.registration_status === 'payment_pending')) {
            // Safe idempotent confirmation recovery: rotate short-lived opaque token without
            // mutating seats or re-enqueueing emails/exports.
            const freshToken = generateOpaqueConfirmationToken();
            const freshExpiry = new Date(
              now.getTime() + cfg.confirmationTokenTtlMinutes * 60 * 1000
            );
            await client.query(
              `UPDATE workshop_registrations
               SET confirmation_token_hash = $1,
                   confirmation_token_expires_at = $2,
                   updated_at = NOW()
               WHERE id = $3`,
              [freshToken.tokenHash, freshExpiry, reg.id]
            );

            return {
              httpStatus: 200,
              idempotentReplay: true,
              registrationId: reg.id,
              registrationRef: reg.registration_ref,
              registrationStatus: reg.registration_status,
              confirmationToken: freshToken.rawToken,
              confirmationTokenExpiresAt: freshExpiry.toISOString(),
              workshopCode: workshop.workshop_code,
              workshopSlug: workshop.slug,
              workshopTitle: workshop.title,
              isPaid: workshop.is_paid,
              expectedAmountPaise: workshop.price_paise,
              currency: workshop.currency,
              paymentInstructions:
                workshop.is_paid && reg.registration_status === 'payment_pending'
                  ? workshop.payment_instructions
                  : '',
              holdExpiresAt: reg.hold_expires_at ? new Date(reg.hold_expires_at).toISOString() : null,
            };
          }
        }

        throw new WorkshopDomainError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This registration submission could not be replayed. Please refresh and try again.'
        );
      }

      // 3. Validate workshop lifecycle, registration deadline, and seat capacity inside lock
      const lifecycle = computeEventLifecycle(workshop, now);
      if (lifecycle === 'cancelled') {
        throw new WorkshopDomainError(
          409,
          'WORKSHOP_CANCELLED',
          'Registrations are closed because this workshop has been cancelled.'
        );
      }
      if (lifecycle === 'completed') {
        throw new WorkshopDomainError(
          409,
          'WORKSHOP_COMPLETED',
          'Registrations are closed because this workshop has already ended.'
        );
      }

      const availability = computeRegistrationAvailability(workshop, now);
      if (availability === 'scheduled') {
        throw new WorkshopDomainError(
          409,
          'REGISTRATION_NOT_OPEN_YET',
          'Registration for this workshop has not opened yet.'
        );
      }
      if (availability === 'closed') {
        throw new WorkshopDomainError(
          409,
          'REGISTRATION_CLOSED',
          'Registration for this workshop is closed.'
        );
      }
      if (availability === 'full') {
        throw new WorkshopDomainError(
          409,
          'WORKSHOP_FULL',
          'All available seats for this workshop are currently taken.'
        );
      }

      // 4. Validate active form version
      if (!workshop.active_form_version_id) {
        throw new WorkshopDomainError(
          409,
          'WORKSHOP_FORM_UNAVAILABLE',
          'Registration form is not currently available for this workshop.'
        );
      }
      if (normalized.formVersionId !== workshop.active_form_version_id) {
        throw new WorkshopDomainError(
          409,
          'FORM_VERSION_OUTDATED',
          'The registration form has been updated. Please reload the page and submit again.'
        );
      }

      // 5. Validate all custom question answers strictly on backend
      const formFields = await getFormFieldsForVersionTx(client, workshop.active_form_version_id);
      const validatedAnswers = validateCustomFormAnswers(formFields, normalized.rawAnswers);

      // 6. Duplicate active registration check (generic error — zero PII disclosure)
      const isDuplicate = await hasActiveDuplicateRegistrationTx(
        client,
        workshop.id,
        normalized.emailNormalized,
        normalized.phoneNormalized
      );
      if (isDuplicate) {
        throw new WorkshopDomainError(
          409,
          'DUPLICATE_REGISTRATION',
          'A registration with these contact details already exists for this workshop.'
        );
      }

      // 7. Determine free vs paid workflow & capped unpaid seat hold expiry
      const isPaid = workshop.is_paid;
      const registrationStatus: 'confirmed' | 'payment_pending' = isPaid
        ? 'payment_pending'
        : 'confirmed';

      let holdExpiresAt: Date | null = null;
      if (isPaid) {
        holdExpiresAt = computeUnpaidHoldExpiry({
          now,
          holdMinutes: workshop.payment_hold_minutes,
          registrationCloseAt: new Date(workshop.registration_close_at),
          workshopStartAt: new Date(workshop.start_at),
        });
        if (holdExpiresAt.getTime() <= now.getTime()) {
          throw new WorkshopDomainError(
            409,
            'REGISTRATION_CLOSED',
            'Registration deadline or workshop start time has passed for paid seat reservations.'
          );
        }
      }

      // 8. Reserve idempotency record, generate registration reference & opaque token
      const idempotencyExpiresAt = new Date(
        now.getTime() + cfg.idempotencyTtlHours * 60 * 60 * 1000
      );
      const idemRes = await client.query<{ id: string }>(
        `INSERT INTO registration_idempotency_keys (
           workshop_id, idempotency_key, request_fingerprint_sha256, status, expires_at
         )
         VALUES ($1, $2, $3, 'in_progress', $4)
         RETURNING id`,
        [workshop.id, idempotencyKey, normalized.requestFingerprintSha256, idempotencyExpiresAt]
      );
      const idempotencyRowId = idemRes.rows[0].id;

      const registrationRef = await generateRegistrationReferenceTx(client);
      const { rawToken, tokenHash } = generateOpaqueConfirmationToken();
      const confirmationTokenExpiresAt = new Date(
        now.getTime() + cfg.confirmationTokenTtlMinutes * 60 * 1000
      );

      const regRes = await client.query<{ id: string }>(
        `INSERT INTO workshop_registrations (
           registration_ref, workshop_id, form_version_id,
           confirmation_token_hash, confirmation_token_expires_at,
           full_name, email_raw, email_normalized, phone_raw, phone_normalized,
           participant_category, organization_name, degree_or_designation,
           conditional_profile_json, city, registration_source,
           privacy_acknowledged, privacy_acknowledged_at, marketing_consent,
           registration_status, seat_held, hold_expires_at
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14::jsonb, $15, $16,
           TRUE, $17, $18,
           $19, TRUE, $20
         )
         RETURNING id`,
        [
          registrationRef,
          workshop.id,
          workshop.active_form_version_id,
          tokenHash,
          confirmationTokenExpiresAt,
          normalized.fullName,
          normalized.emailRaw,
          normalized.emailNormalized,
          normalized.phoneRaw,
          normalized.phoneNormalized,
          normalized.participantCategory,
          normalized.organizationName,
          normalized.degreeOrDesignation,
          JSON.stringify(normalized.conditionalProfile),
          normalized.city,
          normalized.registrationSource,
          now,
          normalized.marketingConsent,
          registrationStatus,
          holdExpiresAt,
        ]
      );
      const registrationId = regRes.rows[0].id;

      // Insert validated custom answers
      for (const ans of validatedAnswers) {
        await client.query(
          `INSERT INTO registration_answers (registration_id, form_field_id, field_key, answer_value_json)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [registrationId, ans.formFieldId, ans.fieldKey, JSON.stringify(ans.value)]
        );
      }

      // Insert payment record
      await client.query(
        `INSERT INTO registration_payments (
           registration_id, workshop_id, expected_amount_paise, currency, payment_status
         )
         VALUES ($1, $2, $3, $4, $5)`,
        [
          registrationId,
          workshop.id,
          workshop.price_paise,
          workshop.currency,
          isPaid ? 'pending' : 'not_required',
        ]
      );

      // Insert default attendance row
      await client.query(
        `INSERT INTO workshop_attendance (registration_id, workshop_id, status)
         VALUES ($1, $2, 'not_marked')`,
        [registrationId, workshop.id]
      );

      // Lock form version permanently once at least one registration uses it
      await client.query(
        `UPDATE workshop_form_versions
         SET is_locked = TRUE
         WHERE id = $1 AND is_locked = FALSE`,
        [workshop.active_form_version_id]
      );

      // Increment workshop seat counter (protected by row lock + CHECK constraint)
      await client.query(
        `UPDATE workshops
         SET reserved_seats_count = reserved_seats_count + 1, updated_at = NOW()
         WHERE id = $1`,
        [workshop.id]
      );

      // 9. Atomically enqueue persistent Excel export job & transactional email job (Outbox)
      await enqueueExportJobTx(client, {
        workshopId: workshop.id,
        triggerReason: 'registration_created',
      });

      const emailTemplate = isPaid ? 'paid_pending' : 'free_confirmed';
      const emailSubject = isPaid
        ? `[Payment Pending] ${workshop.title} (${registrationRef})`
        : `[Confirmed] ${workshop.title} Registration (${registrationRef})`;

      await enqueueEmailJobTx(client, {
        workshopId: workshop.id,
        registrationId,
        templateType: emailTemplate,
        idempotencyKey: `reg:${registrationId}:${emailTemplate}`,
        recipientEmail: normalized.emailNormalized,
        subject: emailSubject,
        payload: {
          registrationRef,
          workshopCode: workshop.workshop_code,
          workshopSlug: workshop.slug,
          workshopTitle: workshop.title,
          startAt: new Date(workshop.start_at).toISOString(),
          endAt: new Date(workshop.end_at).toISOString(),
          timezone: workshop.timezone,
          isPaid,
          expectedAmountPaise: workshop.price_paise,
          currency: workshop.currency,
          holdExpiresAt: holdExpiresAt ? holdExpiresAt.toISOString() : null,
        },
      });

      // 10. Finalize idempotency record
      await client.query(
        `UPDATE registration_idempotency_keys
         SET status = 'completed',
             registration_id = $1,
             response_status_code = 201,
             updated_at = NOW()
         WHERE id = $2`,
        [registrationId, idempotencyRowId]
      );

      return {
        httpStatus: 201,
        idempotentReplay: false,
        registrationId,
        registrationRef,
        registrationStatus,
        confirmationToken: rawToken,
        confirmationTokenExpiresAt: confirmationTokenExpiresAt.toISOString(),
        workshopCode: workshop.workshop_code,
        workshopSlug: workshop.slug,
        workshopTitle: workshop.title,
        isPaid,
        expectedAmountPaise: workshop.price_paise,
        currency: workshop.currency,
        paymentInstructions: isPaid ? workshop.payment_instructions : '',
        holdExpiresAt: holdExpiresAt ? holdExpiresAt.toISOString() : null,
      };
    });
  } catch (err) {
    // Defense-in-depth mapping for PostgreSQL unique / check violations
    if (isPgErrorCode(err, '23505')) {
      const constraint = getPgConstraintName(err) || '';
      if (
        constraint.includes('uq_workshop_reg_active_email') ||
        constraint.includes('uq_workshop_reg_active_phone')
      ) {
        throw new WorkshopDomainError(
          409,
          'DUPLICATE_REGISTRATION',
          'A registration with these contact details already exists for this workshop.'
        );
      }
      if (constraint.includes('registration_idempotency_keys')) {
        throw new WorkshopDomainError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'A concurrent request with the same Idempotency-Key is in progress.'
        );
      }
    }
    if (isPgErrorCode(err, '23514')) {
      const constraint = getPgConstraintName(err) || '';
      if (constraint.includes('chk_workshops_seats_within_capacity')) {
        throw new WorkshopDomainError(
          409,
          'WORKSHOP_FULL',
          'All available seats for this workshop are currently taken.'
        );
      }
    }
    throw err;
  }
}

/**
 * Expires overdue unpaid seat holds safely under workshop-first row locking.
 * Atomically decrements reserved_seats_count and enqueues an Excel export job.
 */
export async function expireUnpaidSeatHolds(params: {
  workshopId?: string;
  now?: Date;
} = {}): Promise<{ expiredCount: number; expiredRegistrationIds: string[] }> {
  const now = params.now || new Date();

  return withWorkshopTransaction(async (client) => {
    const targetWorkshopIds: string[] = [];

    if (params.workshopId) {
      targetWorkshopIds.push(params.workshopId);
    } else {
      const wsRes = await client.query<{ workshop_id: string }>(
        `SELECT DISTINCT workshop_id
         FROM workshop_registrations
         WHERE registration_status = 'payment_pending'
           AND seat_held = TRUE
           AND hold_expires_at <= $1
         ORDER BY workshop_id ASC`,
        [now]
      );
      for (const row of wsRes.rows) targetWorkshopIds.push(row.workshop_id);
    }

    const expiredRegistrationIds: string[] = [];

    for (const workshopId of targetWorkshopIds) {
      // Lock workshop row FIRST (identical lock order as registration & payment verification)
      const workshop = await lockWorkshopByIdTx(client, workshopId);
      if (!workshop) continue;

      const expiredRes = await client.query<{ id: string }>(
        `UPDATE workshop_registrations
         SET registration_status = 'expired',
             seat_held = FALSE,
             hold_expires_at = NULL,
             updated_at = NOW()
         WHERE workshop_id = $1
           AND registration_status = 'payment_pending'
           AND seat_held = TRUE
           AND hold_expires_at <= $2
         RETURNING id`,
        [workshopId, now]
      );

      const count = expiredRes.rows.length;
      if (count === 0) continue;

      const ids = expiredRes.rows.map((r) => r.id);
      expiredRegistrationIds.push(...ids);

      await client.query(
        `UPDATE registration_payments
         SET payment_status = 'expired', updated_at = NOW()
         WHERE registration_id = ANY($1::uuid[]) AND payment_status = 'pending'`,
        [ids]
      );

      await client.query(
        `UPDATE workshops
         SET reserved_seats_count = reserved_seats_count - $1, updated_at = NOW()
         WHERE id = $2`,
        [count, workshopId]
      );

      await enqueueExportJobTx(client, {
        workshopId,
        triggerReason: 'hold_expired',
      });

      await writeAuditLogTx(client, {
        actorRoleCode: 'system',
        action: 'registration.holds_expired',
        targetType: 'workshop',
        targetId: workshopId,
        workshopId,
        outcome: 'success',
        metadata: { expiredCount: count },
      });
    }

    return {
      expiredCount: expiredRegistrationIds.length,
      expiredRegistrationIds,
    };
  });
}

/**
 * Authorized manual payment verification for an active `payment_pending` registration.
 * Strictly refuses expired registrations (requires explicit recoverExpiredPaidRegistration).
 */
export async function verifyPaidRegistrationPayment(params: {
  workshopId: string;
  registrationId: string;
  paidAmountPaise: number;
  paymentMethod: string;
  paymentReference: string;
  verificationNotes?: string;
  verifiedByUserId?: string | null;
  actorRoleCode?: string;
  now?: Date;
}): Promise<{ registrationId: string; registrationStatus: 'confirmed'; paymentStatus: 'verified' }> {
  const now = params.now || new Date();

  return withWorkshopTransaction(async (client) => {
    // Lock workshop row FIRST (deadlock-free lock ordering)
    const workshop = await lockWorkshopByIdTx(client, params.workshopId);
    if (!workshop) {
      throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
    }

    const regRes = await client.query<{
      id: string;
      registration_ref: string;
      registration_status: string;
      seat_held: boolean;
      hold_expires_at: Date | null;
      email_normalized: string;
    }>(
      `SELECT id, registration_ref, registration_status, seat_held, hold_expires_at, email_normalized
       FROM workshop_registrations
       WHERE id = $1 AND workshop_id = $2
       FOR UPDATE`,
      [params.registrationId, params.workshopId]
    );
    const reg = regRes.rows[0];
    if (!reg) {
      throw new WorkshopDomainError(404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
    }

    if (reg.registration_status === 'expired') {
      throw new WorkshopDomainError(
        409,
        'REGISTRATION_EXPIRED_RECOVERY_REQUIRED',
        'This unpaid seat hold has expired. Use the authorized expired-registration recovery workflow with a fresh capacity check.'
      );
    }
    if (reg.registration_status !== 'payment_pending' || !reg.seat_held) {
      throw new WorkshopDomainError(
        409,
        'INVALID_REGISTRATION_STATE',
        `Cannot verify payment for a registration in '${reg.registration_status}' state.`
      );
    }

    // Even if sweeper has not yet run, refuse silent verification if hold timestamp already lapsed
    if (reg.hold_expires_at && new Date(reg.hold_expires_at).getTime() <= now.getTime()) {
      throw new WorkshopDomainError(
        409,
        'REGISTRATION_EXPIRED_RECOVERY_REQUIRED',
        'This unpaid seat hold has passed its expiration timestamp. Use the authorized recovery workflow with a fresh capacity check.'
      );
    }

    await client.query(
      `UPDATE workshop_registrations
       SET registration_status = 'confirmed',
           hold_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [reg.id]
    );

    await client.query(
      `UPDATE registration_payments
       SET paid_amount_paise = $1,
           payment_status = 'verified',
           payment_method = $2,
           payment_reference = $3,
           verification_notes = $4,
           verified_by = $5,
           verified_at = $6,
           updated_at = NOW()
       WHERE registration_id = $7`,
      [
        params.paidAmountPaise,
        params.paymentMethod,
        params.paymentReference,
        params.verificationNotes || null,
        params.verifiedByUserId || null,
        now,
        reg.id,
      ]
    );

    await enqueueExportJobTx(client, {
      workshopId: workshop.id,
      triggerReason: 'payment_verified',
      requestedBy: params.verifiedByUserId || null,
    });

    await enqueueEmailJobTx(client, {
      workshopId: workshop.id,
      registrationId: reg.id,
      templateType: 'paid_confirmed',
      idempotencyKey: `reg:${reg.id}:paid_confirmed`,
      recipientEmail: reg.email_normalized,
      subject: `[Payment Verified & Confirmed] ${workshop.title} (${reg.registration_ref})`,
      payload: {
        registrationRef: reg.registration_ref,
        workshopCode: workshop.workshop_code,
        workshopSlug: workshop.slug,
        workshopTitle: workshop.title,
        paidAmountPaise: params.paidAmountPaise,
        currency: workshop.currency,
        paymentReference: params.paymentReference,
      },
      triggeredBy: params.verifiedByUserId || null,
    });

    await writeAuditLogTx(client, {
      actorUserId: params.verifiedByUserId || null,
      actorRoleCode: params.actorRoleCode || 'workshop_manager',
      action: 'payment.verified',
      targetType: 'registration',
      targetId: reg.id,
      workshopId: workshop.id,
      outcome: 'success',
      metadata: {
        registrationRef: reg.registration_ref,
        paymentMethod: params.paymentMethod,
        paidAmountPaise: params.paidAmountPaise,
      },
    });

    return {
      registrationId: reg.id,
      registrationStatus: 'confirmed',
      paymentStatus: 'verified',
    };
  });
}

/**
 * Explicit authorized recovery workflow for an expired paid registration whose payment
 * arrived late. Re-acquires workshop lock, performs a FRESH capacity and duplicate check,
 * re-allocates a seat, confirms payment, audits, and enqueues export + confirmation email.
 */
export async function recoverExpiredPaidRegistration(params: {
  workshopId: string;
  registrationId: string;
  paidAmountPaise: number;
  paymentMethod: string;
  paymentReference: string;
  verificationNotes?: string;
  verifiedByUserId?: string | null;
  actorRoleCode?: string;
  now?: Date;
}): Promise<{ registrationId: string; registrationStatus: 'confirmed'; paymentStatus: 'verified' }> {
  const now = params.now || new Date();

  return withWorkshopTransaction(async (client) => {
    const workshop = await lockWorkshopByIdTx(client, params.workshopId);
    if (!workshop) {
      throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
    }
    if (workshop.event_status === 'cancelled') {
      throw new WorkshopDomainError(409, 'WORKSHOP_CANCELLED', 'Cannot recover a registration for a cancelled workshop.');
    }

    const regRes = await client.query<{
      id: string;
      registration_ref: string;
      registration_status: string;
      seat_held: boolean;
      email_normalized: string;
      phone_normalized: string;
    }>(
      `SELECT id, registration_ref, registration_status, seat_held, email_normalized, phone_normalized
       FROM workshop_registrations
       WHERE id = $1 AND workshop_id = $2
       FOR UPDATE`,
      [params.registrationId, params.workshopId]
    );
    const reg = regRes.rows[0];
    if (!reg) {
      throw new WorkshopDomainError(404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
    }
    if (reg.registration_status !== 'expired' || reg.seat_held) {
      throw new WorkshopDomainError(
        409,
        'INVALID_RECOVERY_STATE',
        'Only expired registrations without a held seat can use the expired recovery workflow.'
      );
    }

    // Fresh capacity check under workshop lock
    if (workshop.capacity_limit !== null && workshop.reserved_seats_count >= workshop.capacity_limit) {
      throw new WorkshopDomainError(
        409,
        'WORKSHOP_FULL',
        'Cannot recover expired registration: workshop has no remaining seat capacity.'
      );
    }

    // Fresh active duplicate check (participant may have re-registered after expiry)
    const duplicate = await hasActiveDuplicateRegistrationTx(
      client,
      workshop.id,
      reg.email_normalized,
      reg.phone_normalized
    );
    if (duplicate) {
      throw new WorkshopDomainError(
        409,
        'DUPLICATE_ACTIVE_REGISTRATION',
        'Cannot recover expired registration: an active registration already exists for this participant.'
      );
    }

    await client.query(
      `UPDATE workshop_registrations
       SET registration_status = 'confirmed',
           seat_held = TRUE,
           hold_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [reg.id]
    );

    await client.query(
      `UPDATE workshops
       SET reserved_seats_count = reserved_seats_count + 1, updated_at = NOW()
       WHERE id = $1`,
      [workshop.id]
    );

    await client.query(
      `UPDATE registration_payments
       SET paid_amount_paise = $1,
           payment_status = 'verified',
           payment_method = $2,
           payment_reference = $3,
           verification_notes = $4,
           verified_by = $5,
           verified_at = $6,
           updated_at = NOW()
       WHERE registration_id = $7`,
      [
        params.paidAmountPaise,
        params.paymentMethod,
        params.paymentReference,
        params.verificationNotes || 'Recovered after hold expiration with fresh capacity check',
        params.verifiedByUserId || null,
        now,
        reg.id,
      ]
    );

    await enqueueExportJobTx(client, {
      workshopId: workshop.id,
      triggerReason: 'payment_recovered',
      requestedBy: params.verifiedByUserId || null,
    });

    await enqueueEmailJobTx(client, {
      workshopId: workshop.id,
      registrationId: reg.id,
      templateType: 'paid_confirmed',
      idempotencyKey: `reg:${reg.id}:paid_confirmed`,
      recipientEmail: reg.email_normalized,
      subject: `[Payment Verified & Confirmed] ${workshop.title} (${reg.registration_ref})`,
      payload: {
        registrationRef: reg.registration_ref,
        workshopCode: workshop.workshop_code,
        workshopSlug: workshop.slug,
        workshopTitle: workshop.title,
        paidAmountPaise: params.paidAmountPaise,
        currency: workshop.currency,
        recoveredFromExpiry: true,
      },
      triggeredBy: params.verifiedByUserId || null,
    });

    await writeAuditLogTx(client, {
      actorUserId: params.verifiedByUserId || null,
      actorRoleCode: params.actorRoleCode || 'workshop_manager',
      action: 'registration.expired_recovered',
      targetType: 'registration',
      targetId: reg.id,
      workshopId: workshop.id,
      outcome: 'success',
      metadata: {
        registrationRef: reg.registration_ref,
        paymentMethod: params.paymentMethod,
        paidAmountPaise: params.paidAmountPaise,
      },
    });

    return {
      registrationId: reg.id,
      registrationStatus: 'confirmed',
      paymentStatus: 'verified',
    };
  });
}

/**
 * Cancels an active registration safely, releasing its held seat atomically.
 */
export async function cancelRegistration(params: {
  workshopId: string;
  registrationId: string;
  reason?: string;
  actorUserId?: string | null;
  actorRoleCode?: string;
}): Promise<{ registrationId: string; seatReleased: boolean }> {
  return withWorkshopTransaction(async (client) => {
    const workshop = await lockWorkshopByIdTx(client, params.workshopId);
    if (!workshop) {
      throw new WorkshopDomainError(404, 'WORKSHOP_NOT_FOUND', 'Workshop not found.');
    }

    const regRes = await client.query<{
      id: string;
      registration_ref: string;
      registration_status: string;
      seat_held: boolean;
    }>(
      `SELECT id, registration_ref, registration_status, seat_held
       FROM workshop_registrations
       WHERE id = $1 AND workshop_id = $2
       FOR UPDATE`,
      [params.registrationId, params.workshopId]
    );
    const reg = regRes.rows[0];
    if (!reg) {
      throw new WorkshopDomainError(404, 'REGISTRATION_NOT_FOUND', 'Registration not found.');
    }
    if (reg.registration_status === 'cancelled') {
      return { registrationId: reg.id, seatReleased: false };
    }

    const wasHoldingSeat = reg.seat_held;

    await client.query(
      `UPDATE workshop_registrations
       SET registration_status = 'cancelled',
           seat_held = FALSE,
           hold_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [reg.id]
    );

    if (wasHoldingSeat) {
      await client.query(
        `UPDATE workshops
         SET reserved_seats_count = reserved_seats_count - 1, updated_at = NOW()
         WHERE id = $1`,
        [workshop.id]
      );
    }

    await client.query(
      `UPDATE registration_payments
       SET payment_status = CASE WHEN payment_status = 'pending' THEN 'rejected' ELSE payment_status END,
           updated_at = NOW()
       WHERE registration_id = $1`,
      [reg.id]
    );

    await enqueueExportJobTx(client, {
      workshopId: workshop.id,
      triggerReason: 'status_changed',
      requestedBy: params.actorUserId || null,
    });

    await writeAuditLogTx(client, {
      actorUserId: params.actorUserId || null,
      actorRoleCode: params.actorRoleCode || 'workshop_manager',
      action: 'registration.cancelled',
      targetType: 'registration',
      targetId: reg.id,
      workshopId: workshop.id,
      outcome: 'success',
      metadata: {
        registrationRef: reg.registration_ref,
        seatReleased: wasHoldingSeat,
        reason: params.reason || null,
      },
    });

    return { registrationId: reg.id, seatReleased: wasHoldingSeat };
  });
}
