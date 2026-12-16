/**
 * TD-WMS Phase 1 — Idempotent RBAC Roles & Permissions Seed
 *
 * Seeds ONLY the 4 system roles and 15 permission codes defined in the approved RBAC matrix.
 * NEVER creates hardcoded admin users, default passwords, or bootstrap tokens.
 */

import path from 'path';
import dotenv from 'dotenv';
import { PoolClient } from 'pg';
import { withWorkshopTransaction, closeWorkshopPool } from './pool';

dotenv.config();

export const SYSTEM_ROLES = [
  {
    code: 'super_admin',
    name: 'Super Admin',
    description: 'Full workshop, registration, export, payment, user, role, and audit log administration.',
  },
  {
    code: 'workshop_manager',
    name: 'Workshop Manager',
    description: 'Creates, publishes, archives workshops; manages registrations, payment verification, attendance, exports, and confirmation resends.',
  },
  {
    code: 'coordinator',
    name: 'Coordinator',
    description: 'Accesses assigned workshops only; views necessary participant roster, marks attendance, and resends approved confirmation emails.',
  },
  {
    code: 'viewer',
    name: 'Viewer',
    description: 'Read-only aggregate dashboard and workshop reports. Zero participant PII, zero Excel downloads, zero write privileges.',
  },
] as const;

export const SYSTEM_PERMISSIONS = [
  { code: 'dashboard:read', description: 'View aggregate dashboard statistics' },
  { code: 'workshop:read', description: 'View workshop configuration and authenticated draft preview' },
  { code: 'workshop:create', description: 'Create and duplicate workshop configurations' },
  { code: 'workshop:update', description: 'Edit workshop details, forms, and media' },
  { code: 'workshop:publish', description: 'Publish or cancel workshops' },
  { code: 'workshop:archive', description: 'Archive completed or cancelled workshops' },
  { code: 'registration:read_pii', description: 'View participant personal data and form answers' },
  { code: 'registration:update_status', description: 'Update registration status and recover expired registrations' },
  { code: 'registration:delete_pii', description: 'Execute retention anonymization on participant PII' },
  { code: 'payment:verify', description: 'Perform authorized manual payment verification or rejection' },
  { code: 'attendance:read', description: 'View eligible attendance roster' },
  { code: 'attendance:write', description: 'Mark single or bulk workshop attendance' },
  { code: 'export:download', description: 'Download workshop-specific Excel workbooks' },
  { code: 'export:regenerate', description: 'Trigger manual Excel workbook regeneration' },
  { code: 'email:resend', description: 'Trigger rate-limited manual confirmation email resend' },
  { code: 'user:manage', description: 'Manage admin users, roles, deactivation, and coordinator workshop assignments' },
  { code: 'audit:read', description: 'Read security and operational audit logs' },
] as const;

export const ROLE_PERMISSION_MAP: Record<string, readonly string[]> = {
  super_admin: SYSTEM_PERMISSIONS.map((p) => p.code),
  workshop_manager: [
    'dashboard:read',
    'workshop:read',
    'workshop:create',
    'workshop:update',
    'workshop:publish',
    'workshop:archive',
    'registration:read_pii',
    'registration:update_status',
    'payment:verify',
    'attendance:read',
    'attendance:write',
    'export:download',
    'export:regenerate',
    'email:resend',
  ],
  coordinator: [
    'dashboard:read',
    'workshop:read',
    'registration:read_pii',
    'attendance:read',
    'attendance:write',
    'email:resend',
  ],
  viewer: [
    'dashboard:read',
    'workshop:read',
  ],
};

export async function seedRbacFoundationTx(client: PoolClient): Promise<void> {
  for (const role of SYSTEM_ROLES) {
    await client.query(
      `INSERT INTO roles (code, name, description, is_system)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (code) DO UPDATE
       SET name = EXCLUDED.name, description = EXCLUDED.description, updated_at = NOW()`,
      [role.code, role.name, role.description]
    );
  }

  for (const perm of SYSTEM_PERMISSIONS) {
    await client.query(
      `INSERT INTO permissions (code, description)
       VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE
       SET description = EXCLUDED.description`,
      [perm.code, perm.description]
    );
  }

  for (const [roleCode, permCodes] of Object.entries(ROLE_PERMISSION_MAP)) {
    const roleRes = await client.query<{ id: string }>('SELECT id FROM roles WHERE code = $1', [roleCode]);
    const roleId = roleRes.rows[0]?.id;
    if (!roleId) continue;

    for (const permCode of permCodes) {
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         SELECT $1, p.id FROM permissions p WHERE p.code = $2
         ON CONFLICT (role_id, permission_id) DO NOTHING`,
        [roleId, permCode]
      );
    }
  }
}

export async function seedRbacFoundation(): Promise<void> {
  await withWorkshopTransaction(async (client) => {
    await seedRbacFoundationTx(client);
  });
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('db', 'seedRbac.ts'));

if (isDirectExecution) {
  seedRbacFoundation()
    .then(() => {
      console.log('[TD-WMS Seed RBAC] Roles and permissions seeded idempotently.');
      return closeWorkshopPool();
    })
    .catch((err) => {
      console.error('[TD-WMS Seed RBAC ERROR]', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
