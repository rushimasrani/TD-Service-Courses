/**
 * Server-Verifiable Marketing Consent Receipt Module
 *
 * Implements a host-only, HttpOnly, Secure (HTTPS/prod), SameSite=Lax HMAC-SHA256 signed
 * cookie receipt (`td_marketing_consent_v1`) bound to:
 * - exact normalized hostname (no shared parent `.techdefends.com` cookie)
 * - consent policy/schema version
 * - Marketing consent boolean
 * - unique receipt ID (`jti`) for immediate revocation & unsent retry suppression
 * - issue (`iat`) and expiry (`exp`) timestamps
 *
 * Enforces:
 * - Global Privacy Control (`Sec-GPC: 1`) always takes precedence (cannot be overridden by receipt)
 * - Exact same-origin `Origin` / `Host` / `Sec-Fetch-Site` validation on consent updates
 * - Fail-closed verification whenever secret, cookie, signature, host, version, or expiry is invalid
 * - Never uses `META_CAPI_TOKEN` as a signing secret
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { normalizeServerHostname, resolveServerSiteForHost } from './metaCapiConfig';

export const CONSENT_RECEIPT_COOKIE_NAME = 'td_marketing_consent_v1';
export const CONSENT_POLICY_VERSION = 1;
export const CONSENT_RECEIPT_TTL_SECONDS = 180 * 24 * 60 * 60; // 180 days

const MAX_REVOKED_RECEIPTS = 10_000;
const PLACEHOLDER_SECRETS = new Set([
  '',
  'GENERATE_SECURELY_ON_SERVER_IF_REQUIRED',
  'SET_DIRECTLY_ON_SERVER',
  'CHANGEME',
]);

// Ephemeral CSPRNG fallback strictly for non-production local/test runs when env secret is unset
let ephemeralDevSigningSecret: string | null = null;

// Bounded map of revoked receipt jti -> expiry timestamp (Unix seconds)
const revokedReceipts = new Map<string, number>();

export interface ConsentReceiptPayload {
  v: number;
  h: string;
  m: true;
  jti: string;
  iat: number;
  exp: number;
}

export interface ConsentVerificationResult {
  valid: boolean;
  reason:
    | 'valid'
    | 'gpc_active'
    | 'host_not_allowed'
    | 'signing_secret_unavailable'
    | 'missing_cookie'
    | 'malformed_cookie'
    | 'invalid_signature'
    | 'invalid_payload'
    | 'wrong_host'
    | 'wrong_version'
    | 'expired'
    | 'revoked';
  payload?: ConsentReceiptPayload;
}

export function isRequestGpcEnabled(req: Pick<Request, 'headers'>): boolean {
  const raw = req.headers['sec-gpc'];
  if (Array.isArray(raw)) {
    return raw.some((v) => String(v).trim() === '1');
  }
  return String(raw ?? '').trim() === '1';
}

/**
 * Resolves the server-side HMAC signing secret.
 * - Prefers `META_CAPI_CONSENT_SIGNING_SECRET` (must be >= 32 chars and NEVER equal to META_CAPI_TOKEN).
 * - In production, fails closed (returns null) if no real secret is configured.
 * - In non-production/test environments only, falls back to an ephemeral in-process CSPRNG secret.
 */
export function resolveConsentSigningSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = (env.META_CAPI_CONSENT_SIGNING_SECRET || '').trim();
  const metaToken = (env.META_CAPI_TOKEN || '').trim();

  if (!PLACEHOLDER_SECRETS.has(configured) && configured.length >= 32) {
    // Hard safeguard: never reuse the Meta CAPI access token as a cookie signing secret
    if (metaToken && configured === metaToken) {
      return null;
    }
    return configured;
  }

  if (env.NODE_ENV === 'production') {
    return null;
  }

  if (!ephemeralDevSigningSecret) {
    ephemeralDevSigningSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralDevSigningSecret;
}

/**
 * Minimal, safe Cookie header parser (avoids extra dependencies).
 */
export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1).trim();
    if (!key) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  try {
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function computeHmacSignature(encodedPayload: string, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(encodedPayload).digest();
  return base64UrlEncode(digest);
}

function pruneRevokedReceipts(nowSec: number): void {
  if (revokedReceipts.size <= MAX_REVOKED_RECEIPTS) return;
  for (const [jti, exp] of revokedReceipts.entries()) {
    if (exp <= nowSec) {
      revokedReceipts.delete(jti);
    }
  }
  while (revokedReceipts.size > MAX_REVOKED_RECEIPTS) {
    const oldestKey = revokedReceipts.keys().next().value;
    if (!oldestKey) break;
    revokedReceipts.delete(oldestKey);
  }
}

export function revokeConsentReceiptId(jti: string, expUnixSec?: number): void {
  if (!jti || typeof jti !== 'string') return;
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = typeof expUnixSec === 'number' && expUnixSec > nowSec
    ? expUnixSec
    : nowSec + CONSENT_RECEIPT_TTL_SECONDS;
  revokedReceipts.set(jti, expiresAt);
  pruneRevokedReceipts(nowSec);
}

export function isConsentReceiptRevoked(jti: string): boolean {
  if (!jti) return true;
  const exp = revokedReceipts.get(jti);
  if (exp === undefined) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (exp <= nowSec) {
    revokedReceipts.delete(jti);
    return false;
  }
  return true;
}

/**
 * Signs a host-scoped Marketing consent receipt payload.
 */
export function createSignedConsentReceipt(
  hostname: string,
  options: {
    nowSec?: number;
    ttlSec?: number;
    secretOverride?: string | null;
    env?: NodeJS.ProcessEnv;
  } = {}
): { token: string; payload: ConsentReceiptPayload } | null {
  const normalizedHost = normalizeServerHostname(hostname);
  if (!normalizedHost) return null;

  const secret =
    options.secretOverride !== undefined
      ? options.secretOverride
      : resolveConsentSigningSecret(options.env);
  if (!secret) return null;

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = options.ttlSec ?? CONSENT_RECEIPT_TTL_SECONDS;

  const payload: ConsentReceiptPayload = {
    v: CONSENT_POLICY_VERSION,
    h: normalizedHost,
    m: true,
    jti: crypto.randomBytes(16).toString('hex'),
    iat: nowSec,
    exp: nowSec + ttlSec,
  };

  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = computeHmacSignature(encodedPayload, secret);
  return {
    token: `${encodedPayload}.${signature}`,
    payload,
  };
}

/**
 * Verifies a signed Marketing consent receipt cookie strictly against the expected hostname,
 * signature, schema version, expiration, revocation registry, and GPC status.
 */
export function verifySignedConsentReceiptToken(
  token: string | undefined | null,
  expectedHostname: string,
  options: {
    nowSec?: number;
    gpcActive?: boolean;
    secretOverride?: string | null;
    env?: NodeJS.ProcessEnv;
  } = {}
): ConsentVerificationResult {
  if (options.gpcActive) {
    return { valid: false, reason: 'gpc_active' };
  }

  const expectedHost = normalizeServerHostname(expectedHostname);
  if (!expectedHost) {
    return { valid: false, reason: 'host_not_allowed' };
  }

  const secret =
    options.secretOverride !== undefined
      ? options.secretOverride
      : resolveConsentSigningSecret(options.env);
  if (!secret) {
    return { valid: false, reason: 'signing_secret_unavailable' };
  }

  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'missing_cookie' };
  }

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
    return { valid: false, reason: 'malformed_cookie' };
  }

  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!encodedPayload || !providedSig) {
    return { valid: false, reason: 'malformed_cookie' };
  }

  const expectedSig = computeHmacSignature(encodedPayload, secret);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  const decoded = base64UrlDecode(encodedPayload);
  if (!decoded) {
    return { valid: false, reason: 'invalid_payload' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { valid: false, reason: 'invalid_payload' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'invalid_payload' };
  }

  const rec = parsed as Record<string, unknown>;
  if (rec.v !== CONSENT_POLICY_VERSION) {
    return { valid: false, reason: 'wrong_version' };
  }
  if (rec.m !== true) {
    return { valid: false, reason: 'invalid_payload' };
  }
  if (typeof rec.h !== 'string' || rec.h !== expectedHost) {
    return { valid: false, reason: 'wrong_host' };
  }
  if (typeof rec.jti !== 'string' || !/^[a-f0-9]{16,64}$/.test(rec.jti)) {
    return { valid: false, reason: 'invalid_payload' };
  }
  if (typeof rec.iat !== 'number' || typeof rec.exp !== 'number' || !Number.isFinite(rec.exp)) {
    return { valid: false, reason: 'invalid_payload' };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (rec.exp <= nowSec || rec.iat > nowSec + 60) {
    return { valid: false, reason: 'expired' };
  }

  if (isConsentReceiptRevoked(rec.jti)) {
    return { valid: false, reason: 'revoked' };
  }

  return {
    valid: true,
    reason: 'valid',
    payload: {
      v: CONSENT_POLICY_VERSION,
      h: rec.h,
      m: true,
      jti: rec.jti,
      iat: rec.iat,
      exp: rec.exp,
    },
  };
}

/**
 * Verifies Marketing consent receipt directly from an Express HTTP request.
 * Enforces exact allowlisted hostname, GPC header, and signed host-only cookie.
 */
export function verifyRequestMarketingConsent(
  req: Pick<Request, 'headers'>,
  options: { nowSec?: number; secretOverride?: string | null; env?: NodeJS.ProcessEnv } = {}
): ConsentVerificationResult {
  if (isRequestGpcEnabled(req)) {
    return { valid: false, reason: 'gpc_active' };
  }

  const host = normalizeServerHostname(req.headers.host);
  const resolved = resolveServerSiteForHost(host);
  if (!resolved) {
    return { valid: false, reason: 'host_not_allowed' };
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const rawToken = cookies[CONSENT_RECEIPT_COOKIE_NAME];
  return verifySignedConsentReceiptToken(rawToken, resolved.canonicalHost, {
    nowSec: options.nowSec,
    gpcActive: false,
    secretOverride: options.secretOverride,
    env: options.env,
  });
}

/**
 * Validates strict same-origin / CSRF protection for state-changing consent and event endpoints.
 * - Rejects requests from cross-site contexts (`Sec-Fetch-Site: cross-site`)
 * - Requires an `Origin` header whose normalized hostname strictly matches the validated `Host` header
 *   (or falls back to exact `Referer` origin only when `Origin` is absent on same-origin requests)
 * - Strictly enforces that the host is on the production site allowlist
 */
export function validateSameOriginRequest(
  req: Pick<Request, 'headers'>
): { ok: boolean; canonicalHost: string | null; reason: string } {
  const host = normalizeServerHostname(req.headers.host);
  const resolved = resolveServerSiteForHost(host);
  if (!resolved) {
    return { ok: false, canonicalHost: null, reason: 'host_not_allowed' };
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return { ok: false, canonicalHost: resolved.canonicalHost, reason: 'cross_site_rejected' };
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!originHeader || originHeader === 'null') {
    return { ok: false, canonicalHost: resolved.canonicalHost, reason: 'missing_origin' };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return { ok: false, canonicalHost: resolved.canonicalHost, reason: 'invalid_origin' };
  }

  if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
    return { ok: false, canonicalHost: resolved.canonicalHost, reason: 'invalid_origin_protocol' };
  }

  const originHost = normalizeServerHostname(parsedOrigin.hostname);
  if (originHost !== resolved.canonicalHost) {
    return { ok: false, canonicalHost: resolved.canonicalHost, reason: 'origin_host_mismatch' };
  }

  return { ok: true, canonicalHost: resolved.canonicalHost, reason: 'ok' };
}

function shouldSetSecureCookie(req: Pick<Request, 'secure' | 'headers'>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === 'production') return true;
  if (req.secure) return true;
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  if (origin.startsWith('https://')) return true;
  return false;
}

/**
 * Formats and attaches a host-only (NO Domain attribute) HttpOnly SameSite=Lax consent receipt cookie.
 */
export function setConsentReceiptCookie(
  req: Pick<Request, 'secure' | 'headers'>,
  res: Pick<Response, 'append' | 'setHeader' | 'getHeader'>,
  token: string,
  ttlSec: number = CONSENT_RECEIPT_TTL_SECONDS,
  env: NodeJS.ProcessEnv = process.env
): void {
  const parts = [
    `${CONSENT_RECEIPT_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(ttlSec))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldSetSecureCookie(req, env)) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));
}

/**
 * Immediately clears the host-only consent receipt cookie and revokes any active receipt `jti`
 * present on the request so pending/queued CAPI retries are suppressed immediately.
 */
export function clearAndRevokeConsentReceipt(
  req: Pick<Request, 'secure' | 'headers'>,
  res: Pick<Response, 'append' | 'setHeader' | 'getHeader'>,
  options: { secretOverride?: string | null; env?: NodeJS.ProcessEnv } = {}
): { revokedJti: string | null } {
  let revokedJti: string | null = null;
  const host = normalizeServerHostname(req.headers.host);
  const cookies = parseCookieHeader(req.headers.cookie);
  const existingToken = cookies[CONSENT_RECEIPT_COOKIE_NAME];

  if (existingToken && host) {
    const verification = verifySignedConsentReceiptToken(existingToken, host, {
      gpcActive: false,
      secretOverride: options.secretOverride,
      env: options.env,
    });
    if (verification.payload?.jti) {
      revokeConsentReceiptId(verification.payload.jti, verification.payload.exp);
      revokedJti = verification.payload.jti;
    }
  }

  const parts = [
    `${CONSENT_RECEIPT_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldSetSecureCookie(req, options.env)) {
    parts.push('Secure');
  }
  appendSetCookie(res, parts.join('; '));

  return { revokedJti };
}

function appendSetCookie(res: Pick<Response, 'append' | 'setHeader' | 'getHeader'>, cookieValue: string): void {
  if (typeof res.append === 'function') {
    res.append('Set-Cookie', cookieValue);
    return;
  }
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieValue]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieValue]);
  }
}

export function __resetConsentRevocationsForTests(): void {
  revokedReceipts.clear();
}
