/**
 * TD-WMS Phase 1 — PostgreSQL Connection Pool & Failure Isolation
 *
 * - Lazy initialization: never opens connections when WORKSHOP_SYSTEM_ENABLED=false.
 * - Bounded connection pool and statement/connection timeouts.
 * - Non-fatal error listener so database outages never terminate Express.
 * - Sanitizes database connectivity errors into DatabaseUnavailableError (503).
 */

import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getWorkshopDbConfig } from './config';

export class DatabaseUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'DATABASE_UNAVAILABLE';

  constructor(message = 'Workshop service is temporarily unavailable. Please try again shortly.') {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

const PG_UNAVAILABLE_CODES = new Set([
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '08006', // connection_failure
  '08007', // transaction_resolution_unknown
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
]);

const NODE_NET_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof DatabaseUnavailableError) return true;

  const anyErr = err as { code?: string; message?: string; errno?: string; errors?: unknown[] };
  if (anyErr.code && (PG_UNAVAILABLE_CODES.has(anyErr.code) || NODE_NET_ERROR_CODES.has(anyErr.code))) {
    return true;
  }
  if (Array.isArray(anyErr.errors) && anyErr.errors.some((inner) => isDatabaseUnavailableError(inner))) {
    return true;
  }
  const msg = (anyErr.message || '').toLowerCase();
  if (
    msg.includes('connection terminated') ||
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connect econnrefused') ||
    msg.includes('the database system is starting up')
  ) {
    return true;
  }
  return false;
}

let activePool: Pool | null = null;
let activePoolKey: string | null = null;

export function getWorkshopPool(): Pool {
  const cfg = getWorkshopDbConfig();
  if (!cfg.databaseUrl) {
    throw new DatabaseUnavailableError();
  }

  const key = `${cfg.databaseUrl}|${cfg.schema}|${cfg.poolMax}|${cfg.connectTimeoutMs}|${cfg.statementTimeoutMs}`;
  if (activePool && activePoolKey === key) {
    return activePool;
  }

  if (activePool) {
    void activePool.end().catch(() => {});
    activePool = null;
    activePoolKey = null;
  }

  const pool = new Pool({
    connectionString: cfg.databaseUrl,
    max: cfg.poolMax,
    connectionTimeoutMillis: cfg.connectTimeoutMs,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    statement_timeout: cfg.statementTimeoutMs,
    ssl: cfg.sslMode === 'require' ? { rejectUnauthorized: true } : undefined,
    options: `-c search_path=${cfg.schema},public -c timezone=UTC`,
    application_name: 'td_wms_api',
  });

  // Never crash the Express process on idle backend disconnect
  pool.on('error', (err) => {
    const code = (err as { code?: string }).code || 'UNKNOWN';
    console.error(`[TD-WMS DB] Idle pool error (code=${code}). Existing non-workshop APIs remain operational.`);
  });

  activePool = pool;
  activePoolKey = key;
  return pool;
}

export async function queryWorkshopDb<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  let pool: Pool;
  try {
    pool = getWorkshopPool();
  } catch (err) {
    if (isDatabaseUnavailableError(err)) throw new DatabaseUnavailableError();
    throw err;
  }

  try {
    return await pool.query<T>(text, params);
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      throw new DatabaseUnavailableError();
    }
    throw err;
  }
}

export async function withWorkshopTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  let client: PoolClient;
  try {
    const pool = getWorkshopPool();
    client = await pool.connect();
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      throw new DatabaseUnavailableError();
    }
    throw err;
  }

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback failure if connection dropped
    }
    if (isDatabaseUnavailableError(err)) {
      throw new DatabaseUnavailableError();
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkWorkshopDbHealth(): Promise<{ ok: boolean }> {
  try {
    const res = await queryWorkshopDb<{ ok: number }>('SELECT 1 AS ok');
    return { ok: res.rows[0]?.ok === 1 };
  } catch {
    return { ok: false };
  }
}

export async function closeWorkshopPool(): Promise<void> {
  if (activePool) {
    const poolToClose = activePool;
    activePool = null;
    activePoolKey = null;
    await poolToClose.end().catch(() => {});
  }
}
