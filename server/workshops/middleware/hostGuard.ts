/**
 * TD-WMS Phase 1 — Hostname Guard, Feature Flag Gate & Narrow Workshop CORS
 *
 * Security Invariants:
 * - Never trusts client-supplied X-Forwarded-Host.
 * - Production accepts ONLY exact Host: academy.techdefends.com (never ?subdomain= overrides).
 * - Corporate (techdefends.com, www.techdefends.com) and PHP2Shell (php2shell.techdefends.com)
 *   hostnames are ALWAYS rejected on workshop and admin APIs.
 * - Narrow CORS applies ONLY to /api/workshops/* and /api/admin/* without weakening global CORS.
 */

import { Request, Response, NextFunction } from 'express';
import { isWorkshopSystemEnabled } from '../../../db/config';

const APPROVED_PROD_ACADEMY_HOST = 'academy.techdefends.com';
const EXPLICITLY_DISALLOWED_HOSTS = new Set([
  'techdefends.com',
  'www.techdefends.com',
  'php2shell.techdefends.com',
]);

export function extractNormalizedHost(req: Request): string {
  // Strictly use req.headers.host; NEVER trust arbitrary client X-Forwarded-Host
  const rawHost = (req.headers.host || '').trim().toLowerCase();
  if (!rawHost) return '';
  // Strip IPv6 brackets or :port suffix safely
  if (rawHost.startsWith('[')) {
    const endBracket = rawHost.indexOf(']');
    return endBracket > 0 ? rawHost.slice(0, endBracket + 1) : rawHost;
  }
  const colonIdx = rawHost.indexOf(':');
  return colonIdx >= 0 ? rawHost.slice(0, colonIdx) : rawHost;
}

export function isAllowedAcademyApiHost(
  host: string,
  nodeEnv: string = process.env.NODE_ENV || 'development'
): boolean {
  if (!host) return false;

  // Always block corporate and PHP2Shell scanner hostnames in every environment
  if (EXPLICITLY_DISALLOWED_HOSTS.has(host)) {
    return false;
  }

  const isProd = nodeEnv.toLowerCase() === 'production';
  if (isProd) {
    // Production: strictly exact Academy hostname only — no dev/preview overrides
    return host === APPROVED_PROD_ACADEMY_HOST;
  }

  // Non-production dev/test/preview contexts
  return (
    host === APPROVED_PROD_ACADEMY_HOST ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host.endsWith('.run.app')
  );
}

export function requireWorkshopFeatureEnabled(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!isWorkshopSystemEnabled()) {
    res.status(503).json({
      error: 'Workshop system is currently unavailable.',
      code: 'WORKSHOP_SYSTEM_DISABLED',
    });
    return;
  }
  next();
}

export function academyHostGuard(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const host = extractNormalizedHost(req);
  const nodeEnv = process.env.NODE_ENV || 'development';

  // In non-prod, also reject explicit ?subdomain=php2shell simulation on workshop routes
  if (
    nodeEnv.toLowerCase() !== 'production' &&
    typeof req.query.subdomain === 'string' &&
    req.query.subdomain.toLowerCase() === 'php2shell'
  ) {
    res.status(403).json({
      error: 'Workshop APIs are not available on the security scanner context.',
      code: 'HOSTNAME_NOT_ALLOWED',
    });
    return;
  }

  if (!isAllowedAcademyApiHost(host, nodeEnv)) {
    res.status(403).json({
      error: 'Workshop APIs are restricted to the TechDefends Academy domain.',
      code: 'HOSTNAME_NOT_ALLOWED',
    });
    return;
  }

  next();
}

export function workshopCorsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const origin = req.headers.origin;
  const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';

  if (origin) {
    const isAllowedOrigin = isProd
      ? origin === 'https://academy.techdefends.com'
      : origin === 'https://academy.techdefends.com' ||
        origin.startsWith('http://localhost:') ||
        origin === 'http://localhost' ||
        origin.startsWith('http://127.0.0.1:') ||
        origin === 'http://127.0.0.1' ||
        origin.endsWith('.run.app');

    if (isAllowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Idempotency-Key, X-CSRF-Token'
      );
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      // Remove any broader CORS headers set earlier if origin is disallowed for workshop/admin APIs
      res.removeHeader('Access-Control-Allow-Origin');
      res.removeHeader('Access-Control-Allow-Credentials');
    }
  }

  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }

  next();
}
