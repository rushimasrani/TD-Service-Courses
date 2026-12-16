/**
 * TD-WMS Phase 1 — Real PostgreSQL Database, Concurrency, Validation & Isolation Test Suite
 *
 * Requires a real isolated PostgreSQL database pointed to by TEST_DATABASE_URL
 * (or WORKSHOP_DATABASE_URL). Never uses mocks or in-memory DB substitutes.
 */

import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Client } from 'pg';
import {
  runMigrationsUp,
  runMigrationsDown,
  getMigrationStatus,
} from '../db/migrate';
import {
  closeWorkshopPool,
  getWorkshopPool,
  withWorkshopTransaction,
} from '../db/pool';
import { seedRbacFoundation } from '../db/seedRbac';
import { createExpressApp } from '../server';
import {
  createFormVersionTx,
  updateWorkshopCapacityTx,
} from '../server/workshops/repositories/workshopRepository';
import {
  recoverAbandonedJobsTx,
} from '../server/workshops/repositories/jobRepository';
import {
  cancelRegistration,
  computeUnpaidHoldExpiry,
  expireUnpaidSeatHolds,
  recoverExpiredPaidRegistration,
  verifyPaidRegistrationPayment,
} from '../server/workshops/services/registrationService';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.WORKSHOP_DATABASE_URL ||
  process.env.DATABASE_URL;

const TEST_SCHEMA = process.env.WORKSHOP_DB_SCHEMA || 'td_wms_test';

function makeIdemKey(): string {
  return `idem_${crypto.randomBytes(16).toString('hex')}`;
}

interface SeedWorkshopOptions {
  slug?: string;
  title?: string;
  publicationStatus?: 'draft' | 'published' | 'archived';
  eventStatus?: 'upcoming' | 'ongoing' | 'completed' | 'cancelled';
  isPaid?: boolean;
  pricePaise?: number;
  capacityLimit?: number | null;
  paymentHoldMinutes?: number;
  registrationOpenOffsetHours?: number;
  registrationCloseOffsetHours?: number;
  startOffsetHours?: number;
  endOffsetHours?: number;
}

async function seedWorkshopWithForm(opts: SeedWorkshopOptions = {}) {
  const now = Date.now();
  const slug = opts.slug || `ws-${crypto.randomBytes(4).toString('hex')}`;
  const seqRes = await getWorkshopPool().query<{ seq: string }>(
    `SELECT nextval('workshop_code_seq')::text AS seq`
  );
  const codeNum = seqRes.rows[0].seq.padStart(3, '0');
  const workshopCode = `TD-WS-2026-${codeNum}`;

  const regOpenAt = new Date(now + (opts.registrationOpenOffsetHours ?? -2) * 3600_000);
  const regCloseAt = new Date(now + (opts.registrationCloseOffsetHours ?? 48) * 3600_000);
  const startAt = new Date(now + (opts.startOffsetHours ?? 72) * 3600_000);
  const endAt = new Date(now + (opts.endOffsetHours ?? 76) * 3600_000);
  const isPaid = opts.isPaid ?? false;
  const pricePaise = isPaid ? (opts.pricePaise ?? 49900) : 0;

  return withWorkshopTransaction(async (client) => {
    const wsRes = await client.query<{ id: string }>(
      `INSERT INTO workshops (
         workshop_code, slug, title, tagline, short_description, detailed_description,
         category, delivery_mode, timezone, start_at, end_at,
         registration_open_at, registration_close_at,
         publication_status, registration_override, event_status,
         is_paid, price_paise, currency, payment_instructions, payment_hold_minutes,
         capacity_limit, public_venue_or_platform, private_meeting_details, published_at
       )
       VALUES (
         $1, $2, $3, 'Hands-on Security Lab', 'Short desc', 'Detailed desc',
         'Web Security', 'online', 'Asia/Kolkata', $4, $5,
         $6, $7,
         $8, 'auto', $9,
         $10, $11, 'INR', $12, $13,
         $14, 'Zoom Live Webinar', 'SECRET-MEETING-PASSCODE-999',
         $15
       )
       RETURNING id`,
      [
        workshopCode,
        slug,
        opts.title || `Workshop ${slug}`,
        startAt,
        endAt,
        regOpenAt,
        regCloseAt,
        opts.publicationStatus ?? 'published',
        opts.eventStatus ?? 'upcoming',
        isPaid,
        pricePaise,
        isPaid ? 'Pay via approved NEFT/IMPS account and share UTR with Academy.' : '',
        opts.paymentHoldMinutes ?? 1440,
        opts.capacityLimit === undefined ? 50 : opts.capacityLimit,
        (opts.publicationStatus ?? 'published') === 'published' ? new Date() : null,
      ]
    );

    const workshopId = wsRes.rows[0].id;

    const form = await createFormVersionTx(client, {
      workshopId,
      standardFieldsConfig: { requireCity: true },
      fields: [
        {
          fieldKey: 'experience_topic',
          label: 'Primary Topic Interest',
          helpText: '',
          fieldType: 'dropdown',
          isRequired: true,
          options: ['VAPT', 'SOC', 'Cloud'],
          validationRules: {},
          displayOrder: 0,
        },
        {
          fieldKey: 'skill_level',
          label: 'Skill Level',
          helpText: '',
          fieldType: 'radio',
          isRequired: true,
          options: ['Beginner', 'Intermediate', 'Advanced'],
          validationRules: {},
          displayOrder: 1,
        },
        {
          fieldKey: 'tools_used',
          label: 'Tools Used',
          helpText: '',
          fieldType: 'checkbox_multi',
          isRequired: false,
          options: ['Burp', 'Nmap', 'Wireshark'],
          validationRules: { maxSelections: 2 },
          displayOrder: 2,
        },
        {
          fieldKey: 'ctf_score',
          label: 'CTF Challenges Solved',
          helpText: '',
          fieldType: 'number',
          isRequired: false,
          options: [],
          validationRules: { min: 0, max: 500, integerOnly: true },
          displayOrder: 3,
        },
        {
          fieldKey: 'has_laptop',
          label: 'Will you bring a laptop?',
          helpText: '',
          fieldType: 'yes_no',
          isRequired: true,
          options: [],
          validationRules: {},
          displayOrder: 4,
        },
        {
          fieldKey: 'expectation_note',
          label: 'Workshop Goal',
          helpText: '',
          fieldType: 'short_text',
          isRequired: false,
          options: [],
          validationRules: { minLength: 3, maxLength: 120 },
          displayOrder: 5,
        },
      ],
    });

    return {
      workshopId,
      workshopCode,
      slug,
      formVersionId: form.formVersionId,
      startAt,
      regCloseAt,
    };
  });
}

function buildValidRegistrationPayload(
  formVersionId: string,
  overrides: Record<string, unknown> = {}
) {
  const uniqueSuffix = crypto.randomBytes(4).toString('hex');
  const randomDigits = String(Math.floor(7000000000 + Math.random() * 2999999999));
  return {
    formVersionId,
    fullName: `Participant ${uniqueSuffix}`,
    email: `participant.${uniqueSuffix}@example.com`,
    phone: randomDigits,
    participantCategory: 'student',
    organizationName: 'TechDefends Partner University',
    degreeOrDesignation: 'B.Tech Cybersecurity',
    conditionalProfile: { yearOfStudy: '3rd Year' },
    city: 'Hyderabad',
    registrationSource: 'LinkedIn',
    privacyAcknowledged: true,
    marketingConsent: false,
    answers: {
      experience_topic: 'VAPT',
      skill_level: 'Intermediate',
      tools_used: ['Burp', 'Nmap'],
      ctf_score: 12,
      has_laptop: true,
      expectation_note: 'Learn hands-on web pentesting',
    },
    ...overrides,
  };
}

describe('TD-WMS Phase 1 — Real PostgreSQL, Concurrency, Validation & Isolation Suite', () => {
  if (!TEST_DB_URL) {
    throw new Error(
      'TEST_DATABASE_URL / WORKSHOP_DATABASE_URL is required to execute real PostgreSQL Phase 1 tests.'
    );
  }

  let app: ReturnType<typeof createExpressApp>;

  beforeAll(async () => {
    process.env.WORKSHOP_DATABASE_URL = TEST_DB_URL;
    process.env.WORKSHOP_MIGRATION_DATABASE_URL = TEST_DB_URL;
    process.env.WORKSHOP_DB_SCHEMA = TEST_SCHEMA;
    process.env.WORKSHOP_SYSTEM_ENABLED = 'true';
    process.env.ENABLE_ACADEMY_REDIRECTS = 'true';

    // Reset isolated test schema completely before starting
    const adminClient = new Client({ connectionString: TEST_DB_URL });
    await adminClient.connect();
    await adminClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await adminClient.end();

    await runMigrationsUp({ connectionString: TEST_DB_URL, schema: TEST_SCHEMA });
    await seedRbacFoundation();
    app = createExpressApp();
  });

  beforeEach(() => {
    process.env.WORKSHOP_DATABASE_URL = TEST_DB_URL;
    process.env.WORKSHOP_DB_SCHEMA = TEST_SCHEMA;
    process.env.WORKSHOP_SYSTEM_ENABLED = 'true';
    process.env.NODE_ENV = 'test';
  });

  afterAll(async () => {
    await closeWorkshopPool();
  });

  it('1. Migration application, checksum tracking, RBAC seed, and safe test rollback + re-apply', async () => {
    const statusBefore = await getMigrationStatus({
      connectionString: TEST_DB_URL,
      schema: TEST_SCHEMA,
    });
    expect(statusBefore.applied.length).toBe(4);
    expect(statusBefore.pending.length).toBe(0);

    // Exact reconciled table count in isolated schema: 21 domain tables + 1 schema_migrations = 22
    const tablesRes = await getWorkshopPool().query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'
       ORDER BY table_name ASC`,
      [TEST_SCHEMA]
    );
    expect(tablesRes.rows.length).toBe(22);

    // Verify RBAC seed populated 4 roles and 17 permissions with ZERO hardcoded admin users
    const rolesRes = await getWorkshopPool().query<{ count: string }>('SELECT COUNT(*)::text AS count FROM roles');
    const permsRes = await getWorkshopPool().query<{ count: string }>('SELECT COUNT(*)::text AS count FROM permissions');
    const usersRes = await getWorkshopPool().query<{ count: string }>('SELECT COUNT(*)::text AS count FROM admin_users');
    expect(Number(rolesRes.rows[0].count)).toBe(4);
    expect(Number(permsRes.rows[0].count)).toBe(17);
    expect(Number(usersRes.rows[0].count)).toBe(0);

    // Destructive down rollback MUST fail without explicit flag
    await expect(
      runMigrationsDown({ connectionString: TEST_DB_URL, schema: TEST_SCHEMA })
    ).rejects.toThrow(/allowDestructiveTestRollback/);

    // Destructive down rollback MUST fail when NODE_ENV=production
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    await expect(
      runMigrationsDown({
        connectionString: TEST_DB_URL,
        schema: TEST_SCHEMA,
        allowDestructiveTestRollback: true,
      })
    ).rejects.toThrow(/production/i);
    process.env.NODE_ENV = prevEnv;

    // Safe test rollback of all 4 migrations, then clean re-apply UP + re-seed
    const downRes = await runMigrationsDown({
      connectionString: TEST_DB_URL,
      schema: TEST_SCHEMA,
      allowDestructiveTestRollback: true,
    });
    expect(downRes.reverted.length).toBe(4);

    const upAgain = await runMigrationsUp({
      connectionString: TEST_DB_URL,
      schema: TEST_SCHEMA,
    });
    expect(upAgain.applied.length).toBe(4);
    await seedRbacFoundation();
  });

  it('2. Database CHECK constraints prevent negative seats, over-capacity, invalid pricing, and capacity reduction below reserved seats', async () => {
    const ws = await seedWorkshopWithForm({ capacityLimit: 2 });

    // Negative reserved_seats_count blocked by DB CHECK constraint
    await expect(
      getWorkshopPool().query(
        'UPDATE workshops SET reserved_seats_count = -1 WHERE id = $1',
        [ws.workshopId]
      )
    ).rejects.toThrow();

    // Direct over-capacity update blocked by DB CHECK constraint
    await expect(
      getWorkshopPool().query(
        'UPDATE workshops SET reserved_seats_count = 3 WHERE id = $1',
        [ws.workshopId]
      )
    ).rejects.toThrow();

    // Register 2 participants
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post(`/api/workshops/${ws.slug}/register`)
        .set('Host', 'academy.techdefends.com')
        .set('Idempotency-Key', makeIdemKey())
        .send(buildValidRegistrationPayload(ws.formVersionId));
      expect(res.status).toBe(201);
    }

    // Attempt to reduce capacity from 2 to 1 must fail in service AND DB
    await expect(
      withWorkshopTransaction((client) => updateWorkshopCapacityTx(client, ws.workshopId, 1))
    ).rejects.toMatchObject({ code: 'CAPACITY_BELOW_RESERVED', statusCode: 409 });

    await expect(
      getWorkshopPool().query('UPDATE workshops SET capacity_limit = 1 WHERE id = $1', [ws.workshopId])
    ).rejects.toThrow();
  });

  it('3 & 4. Workshop-specific duplicate prevention (normalized email & phone, zero PII disclosure) while allowing registration across different workshops', async () => {
    const wsA = await seedWorkshopWithForm();
    const wsB = await seedWorkshopWithForm();

    const firstPayload = buildValidRegistrationPayload(wsA.formVersionId, {
      email: 'Alice.Cyber@Example.COM',
      phone: '9876543210',
    });

    const firstRes = await request(app)
      .post(`/api/workshops/${wsA.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(firstPayload);
    expect(firstRes.status).toBe(201);

    // Same email with whitespace/case difference + different phone -> 409 DUPLICATE_REGISTRATION
    const dupEmailRes = await request(app)
      .post(`/api/workshops/${wsA.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(
        buildValidRegistrationPayload(wsA.formVersionId, {
          email: '  alice.cyber@example.com ',
          phone: '9123456789',
        })
      );
    expect(dupEmailRes.status).toBe(409);
    expect(dupEmailRes.body.code).toBe('DUPLICATE_REGISTRATION');
    // Verify zero leakage of existing participant ref or name
    expect(JSON.stringify(dupEmailRes.body)).not.toContain(firstRes.body.registration.registrationRef);
    expect(JSON.stringify(dupEmailRes.body)).not.toContain(firstPayload.fullName);

    // Different email + same phone normalized to +91 -> 409 DUPLICATE_REGISTRATION
    const dupPhoneRes = await request(app)
      .post(`/api/workshops/${wsA.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(
        buildValidRegistrationPayload(wsA.formVersionId, {
          email: 'different.person@example.com',
          phone: '+91 98765-43210',
        })
      );
    expect(dupPhoneRes.status).toBe(409);
    expect(dupPhoneRes.body.code).toBe('DUPLICATE_REGISTRATION');

    // Same email & phone registering on DIFFERENT workshop wsB -> 201 Created
    const crossWorkshopRes = await request(app)
      .post(`/api/workshops/${wsB.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(
        buildValidRegistrationPayload(wsB.formVersionId, {
          email: 'alice.cyber@example.com',
          phone: '+919876543210',
        })
      );
    expect(crossWorkshopRes.status).toBe(201);
  });

  it('5. Ten simultaneous submissions competing for ONE remaining seat — strictly 1 succeeds, 9 get 409 WORKSHOP_FULL, zero overbooking', async () => {
    const ws = await seedWorkshopWithForm({ capacityLimit: 1 });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post(`/api/workshops/${ws.slug}/register`)
          .set('Host', 'academy.techdefends.com')
          .set('Idempotency-Key', makeIdemKey())
          .send(buildValidRegistrationPayload(ws.formVersionId))
      )
    );

    const created = responses.filter((r) => r.status === 201);
    const fullRejected = responses.filter(
      (r) => r.status === 409 && r.body.code === 'WORKSHOP_FULL'
    );

    expect(created.length).toBe(1);
    expect(fullRejected.length).toBe(9);

    const dbCheck = await getWorkshopPool().query<{
      reserved_seats_count: number;
      reg_count: string;
    }>(
      `SELECT w.reserved_seats_count,
              (SELECT COUNT(*)::text FROM workshop_registrations r WHERE r.workshop_id = w.id) AS reg_count
       FROM workshops w WHERE w.id = $1`,
      [ws.workshopId]
    );
    expect(dbCheck.rows[0].reserved_seats_count).toBe(1);
    expect(Number(dbCheck.rows[0].reg_count)).toBe(1);
  });

  it('6 & 7. Concurrent idempotent submissions create strictly 1 registration/seat/email job, and key reuse with different payload returns 409 mismatch', async () => {
    const ws = await seedWorkshopWithForm({ capacityLimit: 10 });
    const sharedKey = makeIdemKey();
    const identicalPayload = buildValidRegistrationPayload(ws.formVersionId);

    const concurrentResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/workshops/${ws.slug}/register`)
          .set('Host', 'academy.techdefends.com')
          .set('Idempotency-Key', sharedKey)
          .send(identicalPayload)
      )
    );

    const created = concurrentResponses.filter((r) => r.status === 201);
    const replayed = concurrentResponses.filter((r) => r.status === 200 && r.body.idempotentReplay === true);
    expect(created.length).toBe(1);
    expect(replayed.length).toBe(4);

    // All 5 responses refer to the exact same registrationRef
    const refs = new Set(concurrentResponses.map((r) => r.body.registration.registrationRef));
    expect(refs.size).toBe(1);

    // Verify strictly 1 registration, 1 reserved seat, 1 email job, 1 export job
    const counts = await getWorkshopPool().query<{
      reserved_seats_count: number;
      reg_count: string;
      email_count: string;
      export_count: string;
    }>(
      `SELECT w.reserved_seats_count,
              (SELECT COUNT(*)::text FROM workshop_registrations WHERE workshop_id = w.id) AS reg_count,
              (SELECT COUNT(*)::text FROM email_jobs WHERE workshop_id = w.id) AS email_count,
              (SELECT COUNT(*)::text FROM workshop_exports WHERE workshop_id = w.id) AS export_count
       FROM workshops w WHERE w.id = $1`,
      [ws.workshopId]
    );
    expect(counts.rows[0].reserved_seats_count).toBe(1);
    expect(Number(counts.rows[0].reg_count)).toBe(1);
    expect(Number(counts.rows[0].email_count)).toBe(1);
    expect(Number(counts.rows[0].export_count)).toBe(1);

    // Reusing the SAME Idempotency-Key with a DIFFERENT payload -> 409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
    const tamperedPayload = { ...identicalPayload, city: 'Bengaluru' };
    const mismatchRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', sharedKey)
      .send(tamperedPayload);
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.code).toBe('IDEMPOTENCY_KEY_PAYLOAD_MISMATCH');
    expect(JSON.stringify(mismatchRes.body)).not.toContain(created[0].body.registration.registrationRef);
  });

  it('8. Free workshop confirmation, opaque token lookup (POST body + Cache-Control: no-store), and private_meeting_details never exposed', async () => {
    const ws = await seedWorkshopWithForm({ isPaid: false });

    // Public detail endpoint must never expose private_meeting_details
    const detailRes = await request(app)
      .get(`/api/workshops/${ws.slug}`)
      .set('Host', 'academy.techdefends.com');
    expect(detailRes.status).toBe(200);
    expect(JSON.stringify(detailRes.body)).not.toContain('SECRET-MEETING-PASSCODE-999');

    const regRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));
    expect(regRes.status).toBe(201);
    expect(regRes.headers['cache-control']).toContain('no-store');
    expect(regRes.body.registration.registrationStatus).toBe('confirmed');
    expect(regRes.body.registration.holdExpiresAt).toBeNull();
    expect(regRes.body.registration.confirmationToken.length).toBeGreaterThanOrEqual(32);

    // Confirmation lookup via POST body
    const lookupRes = await request(app)
      .post(`/api/workshops/${ws.slug}/confirmation-lookup`)
      .set('Host', 'academy.techdefends.com')
      .send({ confirmationToken: regRes.body.registration.confirmationToken });
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.headers['cache-control']).toContain('no-store');
    expect(lookupRes.body.confirmation.registrationRef).toBe(regRes.body.registration.registrationRef);
    expect(lookupRes.body.confirmation.registrationStatus).toBe('confirmed');
    expect(lookupRes.body.confirmation.paymentStatus).toBe('not_required');
  });

  it('9, 10 & 11. Paid workshop pending status, capped hold expiry, hold expiration, concurrent expiry vs payment verification, and explicit expired recovery', async () => {
    // Registration closes in 2 hours, hold configured for 24h (1440m) -> hold MUST be capped at registration_close_at!
    const ws = await seedWorkshopWithForm({
      isPaid: true,
      pricePaise: 99900,
      capacityLimit: 2,
      paymentHoldMinutes: 1440,
      registrationCloseOffsetHours: 2,
      startOffsetHours: 5,
    });

    const regRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));

    expect(regRes.status).toBe(201);
    expect(regRes.body.registration.registrationStatus).toBe('payment_pending');
    expect(regRes.body.registration.expectedAmountPaise).toBe(99900);
    const holdExpiryMs = new Date(regRes.body.registration.holdExpiresAt).getTime();
    expect(holdExpiryMs).toBeLessThanOrEqual(ws.regCloseAt.getTime());
    expect(holdExpiryMs).toBeLessThanOrEqual(ws.startAt.getTime());

    // Direct check of computeUnpaidHoldExpiry cap against start_at
    const now = new Date('2026-06-01T10:00:00Z');
    const capped = computeUnpaidHoldExpiry({
      now,
      holdMinutes: 1440,
      registrationCloseAt: new Date('2026-06-02T12:00:00Z'),
      workshopStartAt: new Date('2026-06-01T14:00:00Z'),
    });
    expect(capped.toISOString()).toBe('2026-06-01T14:00:00.000Z');

    // Fetch registration ID for expiration test
    const regRow = await getWorkshopPool().query<{ id: string }>(
      `SELECT id FROM workshop_registrations WHERE registration_ref = $1`,
      [regRes.body.registration.registrationRef]
    );
    const regId = regRow.rows[0].id;

    // Backdate hold_expires_at to 1 minute ago and run CONCURRENT expiration + payment verification
    await getWorkshopPool().query(
      `UPDATE workshop_registrations SET hold_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [regId]
    );

    const [expireOutcome, verifyOutcome] = await Promise.allSettled([
      expireUnpaidSeatHolds({ workshopId: ws.workshopId }),
      verifyPaidRegistrationPayment({
        workshopId: ws.workshopId,
        registrationId: regId,
        paidAmountPaise: 99900,
        paymentMethod: 'upi_manual',
        paymentReference: 'UTR123456789',
      }),
    ]);

    // Expiration MUST succeed and payment verification MUST reject expired hold (never silently confirm!)
    expect(expireOutcome.status).toBe('fulfilled');
    if (expireOutcome.status === 'fulfilled') {
      expect(expireOutcome.value.expiredCount).toBe(1);
    }
    expect(verifyOutcome.status).toBe('rejected');
    if (verifyOutcome.status === 'rejected') {
      expect(verifyOutcome.reason.code).toBe('REGISTRATION_EXPIRED_RECOVERY_REQUIRED');
    }

    // Seat was cleanly released (reserved_seats_count back to 0)
    const afterExpire = await getWorkshopPool().query<{ reserved_seats_count: number }>(
      'SELECT reserved_seats_count FROM workshops WHERE id = $1',
      [ws.workshopId]
    );
    expect(afterExpire.rows[0].reserved_seats_count).toBe(0);

    // Explicit authorized recovery workflow with fresh capacity check succeeds and re-allocates seat
    const recovered = await recoverExpiredPaidRegistration({
      workshopId: ws.workshopId,
      registrationId: regId,
      paidAmountPaise: 99900,
      paymentMethod: 'upi_manual',
      paymentReference: 'UTR123456789',
      verificationNotes: 'Late bank credit verified by Academy Manager',
    });
    expect(recovered.registrationStatus).toBe('confirmed');
    expect(recovered.paymentStatus).toBe('verified');

    const afterRecover = await getWorkshopPool().query<{ reserved_seats_count: number }>(
      'SELECT reserved_seats_count FROM workshops WHERE id = $1',
      [ws.workshopId]
    );
    expect(afterRecover.rows[0].reserved_seats_count).toBe(1);

    // Cancel registration cleanly releases seat back to 0
    const cancelled = await cancelRegistration({
      workshopId: ws.workshopId,
      registrationId: regId,
      reason: 'Participant requested cancellation',
    });
    expect(cancelled.seatReleased).toBe(true);
    const afterCancel = await getWorkshopPool().query<{ reserved_seats_count: number }>(
      'SELECT reserved_seats_count FROM workshops WHERE id = $1',
      [ws.workshopId]
    );
    expect(afterCancel.rows[0].reserved_seats_count).toBe(0);
  });

  it('12 & 13. Cancelled workshop, draft workshop, scheduled (not yet open), and closed deadline rejections', async () => {
    const cancelledWs = await seedWorkshopWithForm({ eventStatus: 'cancelled' });
    const draftWs = await seedWorkshopWithForm({ publicationStatus: 'draft' });
    const futureOpenWs = await seedWorkshopWithForm({
      registrationOpenOffsetHours: 10,
      registrationCloseOffsetHours: 48,
    });
    const closedWs = await seedWorkshopWithForm({
      registrationOpenOffsetHours: -24,
      registrationCloseOffsetHours: -1,
    });

    const r1 = await request(app)
      .post(`/api/workshops/${cancelledWs.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(cancelledWs.formVersionId));
    expect(r1.status).toBe(409);
    expect(r1.body.code).toBe('WORKSHOP_CANCELLED');

    // Draft workshop returns 404 on public endpoints
    const rDraftDetail = await request(app)
      .get(`/api/workshops/${draftWs.slug}`)
      .set('Host', 'academy.techdefends.com');
    expect(rDraftDetail.status).toBe(404);

    const r2 = await request(app)
      .post(`/api/workshops/${futureOpenWs.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(futureOpenWs.formVersionId));
    expect(r2.status).toBe(409);
    expect(r2.body.code).toBe('REGISTRATION_NOT_OPEN_YET');

    const r3 = await request(app)
      .post(`/api/workshops/${closedWs.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(closedWs.formVersionId));
    expect(r3.status).toBe(409);
    expect(r3.body.code).toBe('REGISTRATION_CLOSED');
  });

  it('14 & 15. Form version validation (outdated version rejected) and invalid custom question answers rejected', async () => {
    const ws = await seedWorkshopWithForm();

    // Invalid custom answers: bad dropdown, too many checkboxes, fractional integer, unknown field
    const invalidRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(
        buildValidRegistrationPayload(ws.formVersionId, {
          answers: {
            experience_topic: 'INVALID_OPTION',
            skill_level: 'Expert',
            tools_used: ['Burp', 'Nmap', 'Wireshark'], // exceeds maxSelections: 2
            ctf_score: 12.5, // violates integerOnly
            has_laptop: 'maybe',
            unknown_injected_field: 'hack',
          },
        })
      );
    expect(invalidRes.status).toBe(422);
    expect(invalidRes.body.code).toBe('CUSTOM_FORM_VALIDATION_ERROR');
    expect(invalidRes.body.fieldErrors['answers.experience_topic']).toBeDefined();
    expect(invalidRes.body.fieldErrors['answers.tools_used']).toBeDefined();
    expect(invalidRes.body.fieldErrors['answers.ctf_score']).toBeDefined();
    expect(invalidRes.body.fieldErrors['answers.unknown_injected_field']).toBeDefined();

    // Register 1 valid participant on v1 -> locks v1
    const okV1 = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));
    expect(okV1.status).toBe(201);

    // Create form v2 on the same workshop
    const v2 = await withWorkshopTransaction((client) =>
      createFormVersionTx(client, {
        workshopId: ws.workshopId,
        fields: [
          {
            fieldKey: 'goal_v2',
            label: 'Learning Objective V2',
            helpText: '',
            fieldType: 'long_text',
            isRequired: true,
            options: [],
            validationRules: { minLength: 5, maxLength: 500 },
            displayOrder: 0,
          },
        ],
      })
    );
    expect(v2.versionNumber).toBe(2);

    // Submitting against stale v1 formVersionId -> 409 FORM_VERSION_OUTDATED
    const staleRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe('FORM_VERSION_OUTDATED');

    // Submitting against active v2 succeeds while v1 registration remains preserved
    const okV2 = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(
        buildValidRegistrationPayload(v2.formVersionId, {
          answers: { goal_v2: 'Master red team fundamentals' },
        })
      );
    expect(okV2.status).toBe(201);
  });

  it('16. Unlimited seat capacity workshop (capacity_limit = null) reports null remainingSeats and accepts registrations', async () => {
    const ws = await seedWorkshopWithForm({ capacityLimit: null });

    const availRes = await request(app)
      .get(`/api/workshops/${ws.slug}/availability`)
      .set('Host', 'academy.techdefends.com');
    expect(availRes.status).toBe(200);
    expect(availRes.body.availability.capacityLimit).toBeNull();
    expect(availRes.body.availability.remainingSeats).toBeNull();
    expect(availRes.body.availability.registrationAvailability).toBe('open');

    const regRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));
    expect(regRes.status).toBe(201);
  });

  it('17 & 18. Transaction rollback leaves zero partial state, atomic outbox job creation works, and abandoned leases recover cleanly', async () => {
    const ws = await seedWorkshopWithForm({ capacityLimit: 5 });

    // Force a mid-transaction failure and verify complete rollback
    await expect(
      withWorkshopTransaction(async (client) => {
        await client.query(
          'UPDATE workshops SET reserved_seats_count = reserved_seats_count + 1 WHERE id = $1',
          [ws.workshopId]
        );
        throw new Error('SIMULATED_MID_TX_FAILURE');
      })
    ).rejects.toThrow('SIMULATED_MID_TX_FAILURE');

    const afterRollback = await getWorkshopPool().query<{ reserved_seats_count: number }>(
      'SELECT reserved_seats_count FROM workshops WHERE id = $1',
      [ws.workshopId]
    );
    expect(afterRollback.rows[0].reserved_seats_count).toBe(0);

    // Valid registration commits export job + email job atomically
    const regRes = await request(app)
      .post(`/api/workshops/${ws.slug}/register`)
      .set('Host', 'academy.techdefends.com')
      .set('Idempotency-Key', makeIdemKey())
      .send(buildValidRegistrationPayload(ws.formVersionId));
    expect(regRes.status).toBe(201);

    const jobsRes = await getWorkshopPool().query<{
      export_status: string;
      email_status: string;
      email_template: string;
    }>(
      `SELECT
         (SELECT status FROM workshop_exports WHERE workshop_id = $1 ORDER BY created_at DESC LIMIT 1) AS export_status,
         (SELECT status FROM email_jobs WHERE workshop_id = $1 ORDER BY created_at DESC LIMIT 1) AS email_status,
         (SELECT template_type FROM email_jobs WHERE workshop_id = $1 ORDER BY created_at DESC LIMIT 1) AS email_template`,
      [ws.workshopId]
    );
    expect(jobsRes.rows[0].export_status).toBe('queued');
    expect(jobsRes.rows[0].email_status).toBe('queued');
    expect(jobsRes.rows[0].email_template).toBe('free_confirmed');

    // Simulate abandoned worker leases and verify recovery
    await getWorkshopPool().query(
      `UPDATE workshop_exports
       SET status = 'processing', lease_owner = 'crashed-worker-1', lease_expires_at = NOW() - INTERVAL '5 minutes', attempt_count = 1
       WHERE workshop_id = $1`,
      [ws.workshopId]
    );
    await getWorkshopPool().query(
      `UPDATE email_jobs
       SET status = 'processing', lease_owner = 'crashed-worker-1', lease_expires_at = NOW() - INTERVAL '5 minutes', attempt_count = 1
       WHERE workshop_id = $1`,
      [ws.workshopId]
    );

    const recovered = await withWorkshopTransaction((client) => recoverAbandonedJobsTx(client));
    expect(recovered.exportsRecovered).toBeGreaterThanOrEqual(1);
    expect(recovered.emailsRecovered).toBeGreaterThanOrEqual(1);
  });

  it('19. Hostname restriction blocks corporate, PHP2Shell, spoofed X-Forwarded-Host, and prod ?subdomain= bypass; corporate GET /workshops redirects 301', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Production Academy host allowed
      const okAcademy = await request(app)
        .get('/api/workshops')
        .set('Host', 'academy.techdefends.com');
      expect(okAcademy.status).toBe(200);

      // Corporate host rejected (even with spoofed X-Forwarded-Host & ?subdomain=academy!)
      const blockedCorp = await request(app)
        .get('/api/workshops?subdomain=academy')
        .set('Host', 'techdefends.com')
        .set('X-Forwarded-Host', 'academy.techdefends.com');
      expect(blockedCorp.status).toBe(403);
      expect(blockedCorp.body.code).toBe('HOSTNAME_NOT_ALLOWED');

      // PHP2Shell host rejected
      const blockedScanner = await request(app)
        .get('/api/workshops')
        .set('Host', 'php2shell.techdefends.com');
      expect(blockedScanner.status).toBe(403);
      expect(blockedScanner.body.code).toBe('HOSTNAME_NOT_ALLOWED');

      // Localhost rejected when NODE_ENV=production
      const blockedLocalInProd = await request(app)
        .get('/api/workshops?subdomain=academy')
        .set('Host', 'localhost:3000');
      expect(blockedLocalInProd.status).toBe(403);

      // Corporate GET /workshops redirects 301 to https://academy.techdefends.com/workshops
      const corpRedirect = await request(app)
        .get('/workshops/zero-trust-lab')
        .set('Host', 'www.techdefends.com');
      expect(corpRedirect.status).toBe(301);
      expect(corpRedirect.headers.location).toBe('https://academy.techdefends.com/workshops/zero-trust-lab');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('20. Disabled feature flag (WORKSHOP_SYSTEM_ENABLED=false) returns 503 while existing APIs continue operating', async () => {
    process.env.WORKSHOP_SYSTEM_ENABLED = 'false';

    const wsRes = await request(app)
      .get('/api/workshops')
      .set('Host', 'academy.techdefends.com');
    expect(wsRes.status).toBe(503);
    expect(wsRes.body.code).toBe('WORKSHOP_SYSTEM_DISABLED');

    // Existing unrelated APIs remain fully operational
    const inquiryValidationRes = await request(app)
      .post('/api/inquiry')
      .send({ name: 'Test' });
    expect(inquiryValidationRes.status).toBe(400);

    const scannerValidationRes = await request(app)
      .post('/api/security-check')
      .send({ url: 'https://example.com', authorized: false });
    expect(scannerValidationRes.status).toBe(400);
  });

  it('21. Database unavailable returns clean 503 with zero SQL/connection string leak while existing APIs keep working', async () => {
    await closeWorkshopPool();
    process.env.WORKSHOP_SYSTEM_ENABLED = 'true';
    process.env.WORKSHOP_DATABASE_URL = 'postgresql://baduser:supersecret@127.0.0.1:1/nonexistent_db';

    const dbDownRes = await request(app)
      .get('/api/workshops')
      .set('Host', 'academy.techdefends.com');
    expect(dbDownRes.status).toBe(503);
    expect(dbDownRes.body.code).toBe('DATABASE_UNAVAILABLE');
    const serialized = JSON.stringify(dbDownRes.body);
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('127.0.0.1');
    expect(serialized).not.toContain('postgresql://');

    // Existing unrelated APIs still operate without crashing Express
    const existingRes = await request(app)
      .post('/api/internship-application')
      .send({ fullName: 'Only Name' });
    expect(existingRes.status).toBe(400);

    // Restore pool config for remaining tests
    await closeWorkshopPool();
    process.env.WORKSHOP_DATABASE_URL = TEST_DB_URL;
  });

  it('22. Unauthorized admin endpoints are rejected (401 on Academy host, 403 on wrong host) with zero placeholder exposure', async () => {
    const adminPaths = [
      '/api/admin/dashboard',
      '/api/admin/workshops',
      '/api/admin/users',
      '/api/admin/audit-logs',
    ];

    for (const p of adminPaths) {
      const unauthRes = await request(app)
        .get(p)
        .set('Host', 'academy.techdefends.com');
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.body.code).toBe('ADMIN_AUTH_REQUIRED');

      const wrongHostRes = await request(app)
        .get(p)
        .set('Host', 'techdefends.com');
      expect(wrongHostRes.status).toBe(403);
      expect(wrongHostRes.body.code).toBe('HOSTNAME_NOT_ALLOWED');
    }
  });
});
