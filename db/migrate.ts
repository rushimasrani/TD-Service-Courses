/**
 * TD-WMS Phase 1 — Versioned PostgreSQL Migration Runner
 *
 * Features:
 * - Dedicated schema isolation (default: td_wms)
 * - PostgreSQL advisory lock concurrency protection (prevents parallel migration runs)
 * - SHA-256 checksum verification of already-applied migrations
 * - Transactional execution per migration file
 * - Refuses destructive `down` rollback in production or without explicit test-rollback guard
 * - Never executed automatically on application startup
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { getWorkshopDbConfig } from './config';

dotenv.config();

const MIGRATION_ADVISORY_LOCK_KEY = 782461903;
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'db', 'migrations');

export interface MigrationFile {
  version: string;
  name: string;
  upPath: string;
  downPath: string;
  upSql: string;
  downSql: string;
  checksum: string;
}

export interface AppliedMigrationRecord {
  version: string;
  name: string;
  checksum_sha256: string;
  applied_at: string;
  applied_by: string;
}

export interface MigrationRunOptions {
  connectionString?: string;
  schema?: string;
  allowDestructiveTestRollback?: boolean;
  steps?: number;
}

export function loadMigrationFiles(dir = MIGRATIONS_DIR): MigrationFile[] {
  const entries = fs.readdirSync(dir);
  const upFiles = entries
    .filter((f) => /^\d{4}_[a-z0-9_]+\.up\.sql$/.test(f))
    .sort();

  return upFiles.map((upFilename) => {
    const match = upFilename.match(/^(\d{4})_([a-z0-9_]+)\.up\.sql$/);
    if (!match) {
      throw new Error(`Invalid migration filename: ${upFilename}`);
    }
    const [, version, name] = match;
    const downFilename = `${version}_${name}.down.sql`;
    const upPath = path.join(dir, upFilename);
    const downPath = path.join(dir, downFilename);

    if (!fs.existsSync(downPath)) {
      throw new Error(`Missing down migration file for ${upFilename}`);
    }

    const upSql = fs.readFileSync(upPath, 'utf8');
    const downSql = fs.readFileSync(downPath, 'utf8');
    const checksum = crypto.createHash('sha256').update(upSql, 'utf8').digest('hex');

    return { version, name, upPath, downPath, upSql, downSql, checksum };
  });
}

async function createMigrationClient(options: MigrationRunOptions): Promise<{ client: Client; schema: string }> {
  const cfg = getWorkshopDbConfig();
  const connectionString = options.connectionString || cfg.migrationDatabaseUrl;
  const schema = options.schema || cfg.schema;

  if (!connectionString) {
    throw new Error('Missing MIGRATION_DATABASE_URL / DATABASE_URL for migration execution.');
  }
  if (!/^[a-z][a-z0-9_]{1,30}$/.test(schema)) {
    throw new Error(`Invalid schema name: ${schema}`);
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: cfg.connectTimeoutMs,
    ssl: cfg.sslMode === 'require' ? { rejectUnauthorized: true } : undefined,
    application_name: 'td_wms_migrator',
  });

  await client.connect();
  const schemaExists = await client.query<{ ok: number }>(
    'SELECT 1 AS ok FROM information_schema.schemata WHERE schema_name = $1',
    [schema]
  );
  if (schemaExists.rows.length === 0) {
    await client.query(`CREATE SCHEMA ${schema}`);
  }
  await client.query(`SET search_path TO ${schema}, public`);
  await client.query(`SET timezone TO 'UTC'`);

  return { client, schema };
}

async function ensureMigrationsTable(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(16) PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      checksum_sha256 CHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      applied_by VARCHAR(120) NOT NULL DEFAULT CURRENT_USER
    )
  `);
}

async function withMigrationLock<T>(
  options: MigrationRunOptions,
  fn: (client: Client, schema: string) => Promise<T>
): Promise<T> {
  const { client, schema } = await createMigrationClient(options);
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    await ensureMigrationsTable(client);
    return await fn(client, schema);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    } catch {
      // ignore unlock error on closed connection
    }
    await client.end().catch(() => {});
  }
}

export async function runMigrationsUp(options: MigrationRunOptions = {}): Promise<{
  applied: string[];
  skipped: string[];
}> {
  const files = loadMigrationFiles();
  return withMigrationLock(options, async (client) => {
    const existingRes = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum_sha256, applied_at, applied_by FROM schema_migrations ORDER BY version ASC'
    );
    const existingByVersion = new Map(existingRes.rows.map((r) => [r.version, r]));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const file of files) {
      const existing = existingByVersion.get(file.version);
      if (existing) {
        if (existing.checksum_sha256 !== file.checksum) {
          throw new Error(
            `Checksum mismatch for already-applied migration ${file.version}_${file.name}. ` +
            `Expected ${existing.checksum_sha256}, found ${file.checksum}. Refusing to proceed.`
          );
        }
        skipped.push(`${file.version}_${file.name}`);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(file.upSql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum_sha256) VALUES ($1, $2, $3)',
          [file.version, file.name, file.checksum]
        );
        await client.query('COMMIT');
        applied.push(`${file.version}_${file.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { applied, skipped };
  });
}

export async function runMigrationsDown(options: MigrationRunOptions = {}): Promise<{
  reverted: string[];
}> {
  if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
    throw new Error(
      'Destructive down migrations are strictly blocked when NODE_ENV=production. ' +
      'Use an approved backup restore or forward corrective migration.'
    );
  }
  if (!options.allowDestructiveTestRollback) {
    throw new Error(
      'Destructive down migration requires explicit allowDestructiveTestRollback confirmation (test/dev environments only).'
    );
  }

  const files = loadMigrationFiles();
  const byVersion = new Map(files.map((f) => [f.version, f]));

  return withMigrationLock(options, async (client) => {
    const existingRes = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum_sha256, applied_at, applied_by FROM schema_migrations ORDER BY version DESC'
    );

    const limit = options.steps && options.steps > 0 ? options.steps : existingRes.rows.length;
    const targets = existingRes.rows.slice(0, limit);
    const reverted: string[] = [];

    for (const row of targets) {
      const file = byVersion.get(row.version);
      if (!file) {
        throw new Error(`Cannot revert migration ${row.version}_${row.name}: file not found.`);
      }

      await client.query('BEGIN');
      try {
        await client.query(file.downSql);
        await client.query('DELETE FROM schema_migrations WHERE version = $1', [row.version]);
        await client.query('COMMIT');
        reverted.push(`${file.version}_${file.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { reverted };
  });
}

export async function getMigrationStatus(options: MigrationRunOptions = {}): Promise<{
  applied: AppliedMigrationRecord[];
  pending: string[];
}> {
  const files = loadMigrationFiles();
  return withMigrationLock(options, async (client) => {
    const existingRes = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum_sha256, applied_at, applied_by FROM schema_migrations ORDER BY version ASC'
    );
    const appliedSet = new Set(existingRes.rows.map((r) => r.version));
    const pending = files
      .filter((f) => !appliedSet.has(f.version))
      .map((f) => `${f.version}_${f.name}`);

    return { applied: existingRes.rows, pending };
  });
}

// CLI entry point
async function runCli() {
  const cmd = process.argv[2] || 'status';
  const allowDestructive = process.argv.includes('--allow-destructive-test-rollback');
  const stepsArg = process.argv.find((a) => a.startsWith('--steps='));
  const steps = stepsArg ? Number.parseInt(stepsArg.split('=')[1], 10) : undefined;

  if (cmd === 'up') {
    const res = await runMigrationsUp();
    console.log('[TD-WMS Migrate UP]', JSON.stringify(res));
  } else if (cmd === 'down') {
    const res = await runMigrationsDown({
      allowDestructiveTestRollback: allowDestructive,
      steps,
    });
    console.log('[TD-WMS Migrate DOWN]', JSON.stringify(res));
  } else if (cmd === 'status') {
    const res = await getMigrationStatus();
    console.log('[TD-WMS Migrate STATUS]', JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: tsx db/migrate.ts <up|status|down --allow-destructive-test-rollback [--steps=N]>');
    process.exit(1);
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('db', 'migrate.ts'));

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error('[TD-WMS Migrate ERROR]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
