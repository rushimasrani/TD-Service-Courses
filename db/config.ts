/**
 * TD-WMS Phase 1 — Database & Feature Flag Configuration
 *
 * Reads configuration from environment variables with strict validation,
 * bounded timeouts/pool limits, and safe defaults.
 * WORKSHOP_SYSTEM_ENABLED defaults to false so existing corporate, Academy,
 * and PHP2Shell functionality never requires PostgreSQL connectivity.
 */

export interface WorkshopDbConfig {
  enabled: boolean;
  databaseUrl: string | undefined;
  migrationDatabaseUrl: string | undefined;
  schema: string;
  poolMax: number;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  idleTimeoutMs: number;
  sslMode: 'disable' | 'require';
  defaultHoldMinutes: number;
  defaultRetentionDays: number;
  confirmationTokenTtlMinutes: number;
  idempotencyTtlHours: number;
}

const VALID_SCHEMA_RE = /^[a-z][a-z0-9_]{1,30}$/;

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

export function isWorkshopSystemEnabled(): boolean {
  return (process.env.WORKSHOP_SYSTEM_ENABLED || 'false').trim().toLowerCase() === 'true';
}

export function getWorkshopDbSchema(): string {
  const raw = (process.env.WORKSHOP_DB_SCHEMA || 'td_wms').trim().toLowerCase();
  if (!VALID_SCHEMA_RE.test(raw)) {
    throw new Error('Invalid WORKSHOP_DB_SCHEMA identifier.');
  }
  return raw;
}

export function getWorkshopDbConfig(): WorkshopDbConfig {
  const sslRaw = (process.env.WORKSHOP_DB_SSL || 'false').trim().toLowerCase();
  const sslMode: 'disable' | 'require' =
    sslRaw === 'true' || sslRaw === 'require' ? 'require' : 'disable';

  return {
    enabled: isWorkshopSystemEnabled(),
    databaseUrl: process.env.WORKSHOP_DATABASE_URL || process.env.DATABASE_URL || undefined,
    migrationDatabaseUrl:
      process.env.WORKSHOP_MIGRATION_DATABASE_URL ||
      process.env.WORKSHOP_DATABASE_URL ||
      process.env.DATABASE_URL ||
      undefined,
    schema: getWorkshopDbSchema(),
    poolMax: parseBoundedInt(process.env.WORKSHOP_DB_POOL_MAX, 10, 1, 30),
    connectTimeoutMs: parseBoundedInt(process.env.WORKSHOP_DB_CONNECT_TIMEOUT_MS, 3000, 500, 15000),
    statementTimeoutMs: parseBoundedInt(
      process.env.WORKSHOP_DB_STATEMENT_TIMEOUT_MS,
      5000,
      1000,
      30000
    ),
    idleTimeoutMs: parseBoundedInt(process.env.WORKSHOP_DB_IDLE_TIMEOUT_MS, 30000, 1000, 300000),
    sslMode,
    defaultHoldMinutes: parseBoundedInt(
      process.env.WORKSHOP_DEFAULT_HOLD_MINUTES,
      1440,
      15,
      10080
    ),
    defaultRetentionDays: parseBoundedInt(
      process.env.WORKSHOP_RETENTION_DAYS,
      365,
      30,
      3650
    ),
    confirmationTokenTtlMinutes: parseBoundedInt(
      process.env.WORKSHOP_CONFIRMATION_TOKEN_TTL_MINUTES,
      120,
      10,
      1440
    ),
    idempotencyTtlHours: parseBoundedInt(
      process.env.WORKSHOP_IDEMPOTENCY_TTL_HOURS,
      24,
      1,
      168
    ),
  };
}
