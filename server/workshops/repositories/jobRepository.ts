/**
 * TD-WMS Phase 1 — Persistent Background Job & Audit Log Repository Foundation
 *
 * Enqueues Excel export jobs and transactional email jobs atomically inside the
 * caller's database transaction (Transactional Outbox pattern).
 *
 * Phase 1 Scope: Database persistence, deduplication, retry scheduling, lease fields,
 * abandoned job recovery queries, and stale export snapshot versioning ONLY.
 * Actual ExcelJS file generation and Microsoft Graph delivery are strictly Phase 5.
 */

import { PoolClient } from 'pg';

export type ExportTriggerReason =
  | 'registration_created'
  | 'payment_verified'
  | 'payment_recovered'
  | 'hold_expired'
  | 'status_changed'
  | 'attendance_updated'
  | 'manual_regenerate';

export type EmailTemplateType =
  | 'free_confirmed'
  | 'paid_pending'
  | 'paid_confirmed'
  | 'workshop_cancelled'
  | 'admin_password_reset';

export async function enqueueExportJobTx(
  client: PoolClient,
  params: {
    workshopId: string;
    triggerReason: ExportTriggerReason;
    requestedBy?: string | null;
    dedupKey?: string | null;
  }
): Promise<{ id: string; snapshotVersion: string }> {
  // Supersede older still-queued (not yet processing) jobs for this workshop so workers
  // always materialize the latest snapshot version and stale jobs never overwrite newer data.
  await client.query(
    `UPDATE workshop_exports
     SET status = 'superseded', updated_at = NOW()
     WHERE workshop_id = $1 AND status = 'queued'`,
    [params.workshopId]
  );

  const res = await client.query<{ id: string; snapshot_version: string }>(
    `INSERT INTO workshop_exports (
       workshop_id, trigger_reason, status, dedup_key, requested_by, next_retry_at
     )
     VALUES ($1, $2, 'queued', $3, $4, NOW())
     RETURNING id, snapshot_version::text`,
    [
      params.workshopId,
      params.triggerReason,
      params.dedupKey || null,
      params.requestedBy || null,
    ]
  );

  return {
    id: res.rows[0].id,
    snapshotVersion: res.rows[0].snapshot_version,
  };
}

export async function enqueueEmailJobTx(
  client: PoolClient,
  params: {
    workshopId?: string | null;
    registrationId?: string | null;
    templateType: EmailTemplateType;
    idempotencyKey: string;
    recipientEmail: string;
    subject: string;
    payload: Record<string, unknown>;
    triggeredBy?: string | null;
  }
): Promise<{ id: string; inserted: boolean }> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO email_jobs (
       workshop_id, registration_id, template_type, idempotency_key,
       recipient_email, subject, payload_json, status, triggered_by, next_retry_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'queued', $8, NOW())
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      params.workshopId || null,
      params.registrationId || null,
      params.templateType,
      params.idempotencyKey,
      params.recipientEmail,
      params.subject,
      JSON.stringify(params.payload),
      params.triggeredBy || null,
    ]
  );

  if (res.rows[0]) {
    return { id: res.rows[0].id, inserted: true };
  }

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM email_jobs WHERE idempotency_key = $1`,
    [params.idempotencyKey]
  );
  return { id: existing.rows[0]?.id || '', inserted: false };
}

/**
 * Reclaims abandoned worker leases whose lease_expires_at has passed.
 * Transitions retryable jobs to 'failed_retrying' and exhausted jobs to 'dead_letter'.
 */
export async function recoverAbandonedJobsTx(client: PoolClient): Promise<{
  exportsRecovered: number;
  emailsRecovered: number;
}> {
  const exportsRes = await client.query(
    `UPDATE workshop_exports
     SET status = CASE WHEN attempt_count >= max_attempts THEN 'dead_letter' ELSE 'failed_retrying' END,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = 'WORKER_LEASE_EXPIRED',
         last_error_safe_message = 'Previous worker lease expired before completion.',
         next_retry_at = NOW() + INTERVAL '1 minute',
         updated_at = NOW()
     WHERE status = 'processing' AND lease_expires_at < NOW()`
  );

  const emailsRes = await client.query(
    `UPDATE email_jobs
     SET status = CASE WHEN attempt_count >= max_attempts THEN 'dead_letter' ELSE 'failed_retrying' END,
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_code = 'WORKER_LEASE_EXPIRED',
         last_error_safe = 'Previous worker lease expired before completion.',
         next_retry_at = NOW() + INTERVAL '1 minute',
         updated_at = NOW()
     WHERE status = 'processing' AND lease_expires_at < NOW()`
  );

  return {
    exportsRecovered: exportsRes.rowCount || 0,
    emailsRecovered: emailsRes.rowCount || 0,
  };
}

export async function writeAuditLogTx(
  client: PoolClient,
  params: {
    actorUserId?: string | null;
    actorRoleCode?: string | null;
    action: string;
    targetType: string;
    targetId: string;
    workshopId?: string | null;
    outcome: 'success' | 'failure' | 'denied';
    metadata?: Record<string, unknown>;
    ipAddress?: string | null;
    userAgent?: string | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (
       actor_user_id, actor_role_code, action, target_type, target_id,
       workshop_id, outcome, metadata_json, ip_address, user_agent
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::inet, $10)`,
    [
      params.actorUserId || null,
      params.actorRoleCode || null,
      params.action,
      params.targetType,
      params.targetId,
      params.workshopId || null,
      params.outcome,
      JSON.stringify(params.metadata || {}),
      params.ipAddress || null,
      params.userAgent ? params.userAgent.slice(0, 255) : null,
    ]
  );
}
