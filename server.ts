import crypto from "node:crypto";
import express from "express";
import path from "path";
import dotenv from "dotenv";
import { isValidStartDateKolkata } from "./utils/date";
import { runSecurityCheck } from "./server/securityScanner";
import {
  MetaContactChannel,
  MetaCapiRuntimeConfig,
  buildSanitizedEventSourceUrl,
  isApprovedRouteForServerEvent,
  loadMetaCapiConfig,
  normalizeServerHostname,
  normalizeServerPathname,
  resolveServerSiteForHost,
} from "./server/metaCapiConfig";
import {
  CONSENT_POLICY_VERSION,
  clearAndRevokeConsentReceipt,
  createSignedConsentReceipt,
  isRequestGpcEnabled,
  setConsentReceiptCookie,
  validateSameOriginRequest,
  verifyRequestMarketingConsent,
} from "./server/consentReceipt";
import {
  MetaCapiService,
  extractTechnicalUserDataFromRequest,
  generateServerMetaEventId,
} from "./server/metaCapiService";

dotenv.config();

// In-memory rate limiting and concurrency control for security scanner
const scanRateLimitMap = new Map<string, number[]>();
const MAX_SCANS_PER_WINDOW = 10;
const SCAN_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

let activeScanCount = 0;
const MAX_CONCURRENT_SCANS = 3;

function checkScanRateLimit(ip: string): boolean {
  const now = Date.now();
  const timestamps = scanRateLimitMap.get(ip) || [];
  const recent = timestamps.filter(t => now - t < SCAN_WINDOW_MS);
  if (recent.length >= MAX_SCANS_PER_WINDOW) {
    scanRateLimitMap.set(ip, recent);
    return false;
  }
  recent.push(now);
  scanRateLimitMap.set(ip, recent);
  return true;
}

// Privacy-preserving per-IP rate limiter (hashes IP with ephemeral per-process salt; never stores/logs raw IP)
class HashedRateLimiter {
  private readonly salt = crypto.randomBytes(16).toString('hex');
  private readonly buckets = new Map<string, number[]>();

  public allow(rawIp: string, bucketName: string, limit: number, windowMs: number): boolean {
    const hashedIp = crypto
      .createHmac('sha256', this.salt)
      .update(`${bucketName}:${rawIp || 'unknown'}`)
      .digest('hex')
      .slice(0, 24);
    const now = Date.now();
    const existing = this.buckets.get(hashedIp) || [];
    const recent = existing.filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      this.buckets.set(hashedIp, recent);
      return false;
    }
    recent.push(now);
    this.buckets.set(hashedIp, recent);
    if (this.buckets.size > 10_000) {
      const oldest = this.buckets.keys().next().value;
      if (oldest) this.buckets.delete(oldest);
    }
    return true;
  }
}

interface CachedSubmissionRecord {
  createdAtMs: number;
  ttlMs: number;
  responseBody: Record<string, unknown>;
}

const SUBMISSION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const FALLBACK_FINGERPRINT_TTL_MS = 2 * 60 * 1000;
const MAX_CACHED_SUBMISSIONS = 5_000;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{12,80}$/;
const ALLOWED_CONTACT_CHANNELS = new Set<MetaContactChannel>(['phone', 'email', 'whatsapp']);

function getHeaderIdempotencyKey(req: express.Request): string | null {
  const raw = req.headers['idempotency-key'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return IDEMPOTENCY_KEY_PATTERN.test(trimmed) ? trimmed : null;
}

function hashSubmissionFingerprint(parts: string[]): string {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

async function getGraphToken(tenantId: string, clientId: string, clientSecret: string) {
  const url = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
  const params = new URLSearchParams();
  params.append('client_id', clientId);
  params.append('scope', 'https://graph.microsoft.com/.default');
  params.append('client_secret', clientSecret);
  params.append('grant_type', 'client_credentials');

  const response = await fetch(url, {
    method: 'POST',
    body: params,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get MS token: ${errorText}`);
  }
  
  const data = await response.json();
  return data.access_token;
}

async function sendGraphEmail(accessToken: string, senderEmail: string, destinationEmail: string, subject: string, htmlContent: string) {
  const url = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(senderEmail)}/sendMail`;
  
  const mailData = {
    message: {
      subject: subject,
      body: {
        contentType: 'HTML',
        content: htmlContent
      },
      toRecipients: [
        {
          emailAddress: {
            address: destinationEmail
          }
        }
      ]
    },
    saveToSentItems: 'true'
  };
  
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(mailData)
  });
  
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to send MS Graph email: ${errorText}`);
  }
}

export interface CreateExpressAppOptions {
  metaCapiConfig?: MetaCapiRuntimeConfig;
  metaCapiService?: MetaCapiService;
  consentSecretOverride?: string | null;
  sendInquiryMail?: (subject: string, htmlContent: string) => Promise<void>;
  sendInternshipMail?: (subject: string, htmlContent: string) => Promise<void>;
  rateLimits?: {
    pageViewPerMinute?: number;
    contactPerMinute?: number;
    consentPer10Minutes?: number;
  };
}

export function createExpressApp(options: CreateExpressAppOptions = {}) {
  const app = express();
  const getRuntimeConfig = options.metaCapiConfig
    ? () => options.metaCapiConfig!
    : () => loadMetaCapiConfig();
  const initialConfig = getRuntimeConfig();

  // Explicit trusted proxy configuration before deriving req.ip
  app.set('trust proxy', initialConfig.trustProxyHops);

  const metaCapiService =
    options.metaCapiService || new MetaCapiService({ config: options.metaCapiConfig });
  const rateLimiter = new HashedRateLimiter();
  const submissionCache = new Map<string, CachedSubmissionRecord>();
  const inFlightSubmissions = new Map<string, Promise<Record<string, unknown>>>();

  const pageViewRateLimit = options.rateLimits?.pageViewPerMinute ?? 120;
  const contactRateLimit = options.rateLimits?.contactPerMinute ?? 20;
  const consentRateLimit = options.rateLimits?.consentPer10Minutes ?? 30;

  const pruneSubmissionCache = () => {
    const now = Date.now();
    for (const [k, rec] of submissionCache.entries()) {
      if (now - rec.createdAtMs > rec.ttlMs) {
        submissionCache.delete(k);
      }
    }
    while (submissionCache.size > MAX_CACHED_SUBMISSIONS) {
      const oldest = submissionCache.keys().next().value;
      if (!oldest) break;
      submissionCache.delete(oldest);
    }
  };

  const globalJsonParser = express.json({ limit: '100kb' });
  app.use((req, res, next) => {
    if (req.path === '/api/meta/events' || req.path === '/api/consent/preferences') {
      return next();
    }
    return globalJsonParser(req, res, next);
  });

  // CORS middleware supporting techdefends.com, academy.techdefends.com, and php2shell.techdefends.com
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedOrigins = [
      'https://techdefends.com',
      'https://www.techdefends.com',
      'https://academy.techdefends.com',
      'https://php2shell.techdefends.com',
      'http://techdefends.com',
      'http://www.techdefends.com',
      'http://academy.techdefends.com',
      'http://php2shell.techdefends.com'
    ];

    if (origin) {
      if (
        allowedOrigins.includes(origin) ||
        origin.includes('localhost') ||
        origin.includes('127.0.0.1') ||
        origin.endsWith('.run.app')
      ) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  // Flag-gated 301 Migration Redirects (enabled when ENABLE_ACADEMY_REDIRECTS=true in .env)
  if (process.env.ENABLE_ACADEMY_REDIRECTS === 'true') {
    app.use((req, res, next) => {
      const host = (req.headers.host || '').toLowerCase();
      // Only redirect if arriving on the main domain (not academy subdomain)
      if (host.includes('techdefends.com') && !host.startsWith('academy.')) {
        const p = req.path.toLowerCase();
        if (
          p === '/trainings' ||
          p.startsWith('/trainings/') ||
          p === '/courses' ||
          p.startsWith('/courses/') ||
          p === '/internship'
        ) {
          return res.redirect(301, `https://academy.techdefends.com${req.originalUrl}`);
        }
      }
      next();
    });
  }

  // Legacy 301 Redirects
  app.get('/services/offensive-security', (req, res) => res.redirect(301, '/services/vapt'));
  app.get('/services/defensive-security', (req, res) => res.redirect(301, '/services/managed-soc'));
  app.get('/services/managed-it', (req, res) => res.redirect(301, '/services/microsoft-365'));

  // =========================================================================
  // Server-Verifiable Marketing Consent Receipt Endpoints
  // =========================================================================

  app.get('/api/consent/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const gpcActive = isRequestGpcEnabled(req);
    const verification = verifyRequestMarketingConsent(req, {
      secretOverride: options.consentSecretOverride,
    });

    if (gpcActive) {
      const { revokedJti } = clearAndRevokeConsentReceipt(req, res, {
        secretOverride: options.consentSecretOverride,
      });
      if (revokedJti) {
        metaCapiService.suppressRetriesForReceipt(revokedJti);
      }
      return res.status(200).json({
        serverConsentVerified: false,
        marketing: false,
        gpcActive: true,
        policyVersion: CONSENT_POLICY_VERSION,
        reason: 'gpc_active',
      });
    }

    return res.status(200).json({
      serverConsentVerified: verification.valid,
      marketing: verification.valid,
      gpcActive: false,
      host: verification.payload?.h || null,
      policyVersion: CONSENT_POLICY_VERSION,
      reason: verification.reason,
    });
  });

  app.post('/api/consent/preferences', express.json({ limit: '2kb' }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    const sameOrigin = validateSameOriginRequest(req);
    if (!sameOrigin.ok || !sameOrigin.canonicalHost) {
      return res.status(403).json({
        ok: false,
        serverConsentVerified: false,
        marketing: false,
        reason: sameOrigin.reason,
      });
    }

    if (!rateLimiter.allow(req.ip || 'unknown', 'consent', consentRateLimit, 10 * 60 * 1000)) {
      return res.status(429).json({
        ok: false,
        serverConsentVerified: false,
        marketing: false,
        reason: 'rate_limited',
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, serverConsentVerified: false, reason: 'invalid_body' });
    }

    const allowedKeys = new Set(['analytics', 'marketing', 'source']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return res.status(400).json({ ok: false, serverConsentVerified: false, reason: 'unknown_property' });
      }
    }

    if (typeof body.analytics !== 'boolean' || typeof body.marketing !== 'boolean') {
      return res.status(400).json({ ok: false, serverConsentVerified: false, reason: 'invalid_booleans' });
    }

    if (body.source !== undefined && body.source !== 'banner' && body.source !== 'preferences') {
      return res.status(400).json({ ok: false, serverConsentVerified: false, reason: 'invalid_source' });
    }

    // Global Privacy Control (GPC) always overrides Marketing consent
    if (isRequestGpcEnabled(req)) {
      const { revokedJti } = clearAndRevokeConsentReceipt(req, res, {
        secretOverride: options.consentSecretOverride,
      });
      if (revokedJti) {
        metaCapiService.suppressRetriesForReceipt(revokedJti);
      }
      return res.status(200).json({
        ok: true,
        serverConsentVerified: false,
        marketing: false,
        gpcActive: true,
        policyVersion: CONSENT_POLICY_VERSION,
        reason: 'gpc_active',
      });
    }

    // Marketing withdrawal / rejection: revoke receipt & suppress unsent retries immediately
    if (body.marketing !== true) {
      const { revokedJti } = clearAndRevokeConsentReceipt(req, res, {
        secretOverride: options.consentSecretOverride,
      });
      if (revokedJti) {
        metaCapiService.suppressRetriesForReceipt(revokedJti);
      }
      return res.status(200).json({
        ok: true,
        serverConsentVerified: false,
        marketing: false,
        gpcActive: false,
        policyVersion: CONSENT_POLICY_VERSION,
        reason: 'marketing_disabled',
      });
    }

    // Explicit Marketing opt-in: issue signed host-only HttpOnly receipt bound to exact hostname
    const signed = createSignedConsentReceipt(sameOrigin.canonicalHost, {
      secretOverride: options.consentSecretOverride,
    });
    if (!signed) {
      return res.status(503).json({
        ok: false,
        serverConsentVerified: false,
        marketing: false,
        reason: 'signing_secret_unavailable',
      });
    }

    setConsentReceiptCookie(req, res, signed.token);
    return res.status(200).json({
      ok: true,
      serverConsentVerified: true,
      marketing: true,
      gpcActive: false,
      host: signed.payload.h,
      policyVersion: signed.payload.v,
      expiresAt: signed.payload.exp,
    });
  });

  // =========================================================================
  // Narrow Meta Conversions API Ingestion Endpoint (PageView & Contact ONLY)
  // =========================================================================

  app.post('/api/meta/events', express.json({ limit: '4kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    if (!req.is('application/json')) {
      return res.status(415).json({ accepted: false, reason: 'unsupported_content_type' });
    }

    // 1. Strict same-origin & allowlisted host validation
    const sameOrigin = validateSameOriginRequest(req);
    if (!sameOrigin.ok || !sameOrigin.canonicalHost) {
      return res.status(403).json({ accepted: false, reason: sameOrigin.reason });
    }

    const runtimeConfig = getRuntimeConfig();
    const resolvedSite = resolveServerSiteForHost(sameOrigin.canonicalHost, runtimeConfig);
    if (!resolvedSite) {
      return res.status(403).json({ accepted: false, reason: 'host_not_allowed' });
    }

    // 2. Strict schema validation — reject arbitrary events, IDs, tokens, URLs, user_data, or unknown keys
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ accepted: false, reason: 'invalid_payload' });
    }

    const allowedKeys = new Set(['eventName', 'eventId', 'pathname', 'contactChannel']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return res.status(400).json({ accepted: false, reason: 'unknown_property_rejected' });
      }
    }

    const { eventName, eventId, pathname, contactChannel } = body as Record<string, unknown>;
    if (eventName !== 'PageView' && eventName !== 'Contact') {
      return res.status(400).json({ accepted: false, reason: 'disallowed_event_name' });
    }

    if (typeof eventId !== 'string' || !EVENT_ID_PATTERN.test(eventId)) {
      return res.status(400).json({ accepted: false, reason: 'invalid_event_id' });
    }

    const canonicalPath = normalizeServerPathname(typeof pathname === 'string' ? pathname : null);
    if (!canonicalPath) {
      return res.status(400).json({ accepted: false, reason: 'invalid_pathname' });
    }

    if (eventName === 'Contact') {
      if (
        typeof contactChannel !== 'string' ||
        !ALLOWED_CONTACT_CHANNELS.has(contactChannel as MetaContactChannel)
      ) {
        return res.status(400).json({ accepted: false, reason: 'invalid_contact_channel' });
      }
    } else if (contactChannel !== undefined) {
      return res.status(400).json({ accepted: false, reason: 'unexpected_contact_channel' });
    }

    // 3. Per-IP and per-event-type rate limits
    const limit = eventName === 'Contact' ? contactRateLimit : pageViewRateLimit;
    if (!rateLimiter.allow(req.ip || 'unknown', `meta:${eventName}`, limit, 60 * 1000)) {
      return res.status(429).json({ accepted: false, reason: 'rate_limited' });
    }

    // 4. Server-verifiable Marketing consent receipt & GPC enforcement (fail closed)
    const consentCheck = verifyRequestMarketingConsent(req, {
      secretOverride: options.consentSecretOverride,
    });
    if (!consentCheck.valid || !consentCheck.payload) {
      return res.status(403).json({ accepted: false, reason: consentCheck.reason });
    }

    // 5. Strict approved route & site check
    if (!isApprovedRouteForServerEvent(resolvedSite, canonicalPath, eventName)) {
      return res.status(403).json({ accepted: false, reason: 'route_not_allowed' });
    }

    // 6. Populate real client_user_agent & permitted technical identifiers from request
    const techUserData = extractTechnicalUserDataFromRequest(req, {
      includeClientIp: true,
      includeFbCookies: true,
    });
    if (!techUserData.clientUserAgent) {
      return res.status(400).json({ accepted: false, reason: 'missing_user_agent' });
    }

    const eventSourceUrl = buildSanitizedEventSourceUrl(resolvedSite.canonicalHost, canonicalPath);
    const eventTime = Math.floor(Date.now() / 1000);

    try {
      const result = await metaCapiService.dispatchEvent({
        site: resolvedSite.site,
        datasetId: resolvedSite.datasetId,
        eventName,
        eventId,
        eventTime,
        eventSourceUrl,
        clientUserAgent: techUserData.clientUserAgent,
        clientIpAddress: techUserData.clientIpAddress,
        fbp: techUserData.fbp,
        fbc: techUserData.fbc,
        receiptJti: consentCheck.payload.jti,
        receiptExp: consentCheck.payload.exp,
      });

      return res.status(202).json({
        accepted: true,
        deduplicated: result.status === 'deduplicated',
        deliveryStatus: result.status,
        eventId,
        eventName,
        site: resolvedSite.site,
      });
    } catch {
      // Never leak internals or fail browser interactions
      return res.status(202).json({
        accepted: true,
        deduplicated: false,
        deliveryStatus: 'queued_for_retry',
        eventId,
        eventName,
        site: resolvedSite.site,
      });
    }
  });

  // =========================================================================
  // Confirmed Backend Conversion Helper for Lead & SubmitApplication
  // =========================================================================

  const dispatchConfirmedConversion = async (params: {
    req: express.Request;
    eventName: 'Lead' | 'SubmitApplication';
    canonicalPath: string;
    requireAcademyOnly?: boolean;
  }): Promise<{ eligible: boolean; eventName: 'Lead' | 'SubmitApplication'; eventId: string | null }> => {
    const runtimeConfig = getRuntimeConfig();
    const resolvedSite = resolveServerSiteForHost(params.req.headers.host, runtimeConfig);
    if (!resolvedSite) {
      return { eligible: false, eventName: params.eventName, eventId: null };
    }
    if (params.requireAcademyOnly && resolvedSite.site !== 'academy') {
      return { eligible: false, eventName: params.eventName, eventId: null };
    }

    const consentCheck = verifyRequestMarketingConsent(params.req, {
      secretOverride: options.consentSecretOverride,
    });
    if (!consentCheck.valid || !consentCheck.payload) {
      return { eligible: false, eventName: params.eventName, eventId: null };
    }

    if (!isApprovedRouteForServerEvent(resolvedSite, params.canonicalPath, params.eventName)) {
      return { eligible: false, eventName: params.eventName, eventId: null };
    }

    const techUserData = extractTechnicalUserDataFromRequest(params.req, {
      includeClientIp: true,
      includeFbCookies: true,
    });
    if (!techUserData.clientUserAgent) {
      return { eligible: false, eventName: params.eventName, eventId: null };
    }

    const eventId = generateServerMetaEventId(params.eventName === 'SubmitApplication' ? 'subapp' : 'lead');
    const eventSourceUrl = buildSanitizedEventSourceUrl(resolvedSite.canonicalHost, params.canonicalPath);
    const eventTime = Math.floor(Date.now() / 1000);

    try {
      await metaCapiService.dispatchEvent({
        site: resolvedSite.site,
        datasetId: resolvedSite.datasetId,
        eventName: params.eventName,
        eventId,
        eventTime,
        eventSourceUrl,
        clientUserAgent: techUserData.clientUserAgent,
        clientIpAddress: techUserData.clientIpAddress,
        fbp: techUserData.fbp,
        fbc: techUserData.fbc,
        receiptJti: consentCheck.payload.jti,
        receiptExp: consentCheck.payload.exp,
      });
    } catch {
      // Meta CAPI failures must NEVER fail an accepted visitor form/application submission
    }

    return {
      eligible: true,
      eventName: params.eventName,
      eventId,
    };
  };

  // =========================================================================
  // API Route for handling Inquiries (Confirmed Backend Lead)
  // =========================================================================

  app.post("/api/inquiry", async (req, res) => {
    const { name, email, phone, company, course, reason, message, leadType, sourcePage } = req.body || {};

    if (!name || !email || !phone) {
      return res.status(400).json({ error: "Name, email, and phone are required." });
    }

    pruneSubmissionCache();
    const headerIdempKey = getHeaderIdempotencyKey(req);
    const normalizedHostKey = normalizeServerHostname(req.headers.host) || 'unknown';
    const cacheKey = headerIdempKey
      ? `inquiry:${normalizedHostKey}:key:${headerIdempKey}`
      : `inquiry:${normalizedHostKey}:fp:${hashSubmissionFingerprint([
          String(name).trim().toLowerCase(),
          String(email).trim().toLowerCase(),
          String(phone).trim(),
          String(reason || course || '').trim().toLowerCase(),
          String(message || '').trim().slice(0, 120),
        ])}`;

    const cached = submissionCache.get(cacheKey);
    if (cached && Date.now() - cached.createdAtMs <= cached.ttlMs) {
      return res.status(200).json(cached.responseBody);
    }

    const pendingInFlight = inFlightSubmissions.get(cacheKey);
    if (pendingInFlight) {
      try {
        const sharedResponseBody = await pendingInFlight;
        return res.status(200).json(sharedResponseBody);
      } catch (error: any) {
        return res.status(500).json({ error: "Failed to process inquiry.", details: error?.message || String(error) });
      }
    }

    const workPromise = (async (): Promise<Record<string, unknown>> => {
      const subject = `New TechDefends Website Enquiry: ${name}`;
      const htmlContent = `
        <h3>New TechDefends Website Enquiry</h3>
        <p><strong>Name:</strong> ${name}</p>
        <p><strong>Company Name:</strong> ${company || 'Not specified'}</p>
        <p><strong>Email:</strong> ${email}</p>
        <p><strong>Phone:</strong> ${phone}</p>
        <p><strong>Reason for Inquiry:</strong> ${reason || course || 'Not specified'}</p>
        <p><strong>Lead Type:</strong> ${leadType || 'business_enquiry'}</p>
        <p><strong>Source Page:</strong> ${sourcePage || 'Not specified'}</p>
        <p><strong>Message:</strong></p>
        <p>${message ? String(message).replace(/\n/g, '<br>') : 'No additional message'}</p>
      `;

      if (options.sendInquiryMail) {
        await options.sendInquiryMail(subject, htmlContent);
      } else {
        const tenantId = process.env.MS_TENANT_ID;
        const clientId = process.env.MS_CLIENT_ID;
        const clientSecret = process.env.MS_CLIENT_SECRET;
        const senderEmail = process.env.MS_SENDER_EMAIL || process.env.INQUIRY_DESTINATION_EMAIL || "info@yourdomain.com";
        const destinationEmail = process.env.INQUIRY_DESTINATION_EMAIL || "info@yourdomain.com";

        if (!tenantId || !clientId || !clientSecret) {
          throw new Error("Missing Microsoft Graph API credentials in environment variables (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET).");
        }

        const accessToken = await getGraphToken(tenantId, clientId, clientSecret);
        await sendGraphEmail(accessToken, senderEmail, destinationEmail, subject, htmlContent);
      }

      // Backend acceptance confirmed — dispatch server-side Meta CAPI Lead if eligible
      const normalizedSourcePath = normalizeServerPathname(
        typeof sourcePage === 'string' ? sourcePage : null
      );
      const resolvedHost = resolveServerSiteForHost(req.headers.host, getRuntimeConfig());
      const safeLeadPath =
        resolvedHost &&
        normalizedSourcePath &&
        isApprovedRouteForServerEvent(resolvedHost, normalizedSourcePath, 'Lead')
          ? normalizedSourcePath
          : '/contact';

      const metaTracking = await dispatchConfirmedConversion({
        req,
        eventName: 'Lead',
        canonicalPath: safeLeadPath,
      });

      const responseBody: Record<string, unknown> = {
        success: true,
        message: "Inquiry sent successfully",
        metaTracking,
      };
      submissionCache.set(cacheKey, {
        createdAtMs: Date.now(),
        ttlMs: headerIdempKey ? SUBMISSION_IDEMPOTENCY_TTL_MS : FALLBACK_FINGERPRINT_TTL_MS,
        responseBody,
      });
      return responseBody;
    })();

    inFlightSubmissions.set(cacheKey, workPromise);

    try {
      const responseBody = await workPromise;
      return res.status(200).json(responseBody);
    } catch (error: any) {
      console.error("Error processing inquiry:", error);
      return res.status(500).json({ error: "Failed to process inquiry.", details: error.message || String(error) });
    } finally {
      inFlightSubmissions.delete(cacheKey);
    }
  });

  // =========================================================================
  // API Route for Internship Applications (Confirmed Backend SubmitApplication)
  // =========================================================================

  app.post("/api/internship-application", async (req, res) => {
    const { 
      fullName, 
      email, 
      phone, 
      cityState, 
      collegeName, 
      degree, 
      branch, 
      yearOfStudy, 
      cgpa, 
      domain, 
      duration, 
      mode, 
      startDate, 
      skills, 
      projects, 
      statementOfPurpose, 
      resumeType, 
      resumeFileName, 
      resumeLink, 
      referralSource, 
      linkedIn, 
      github 
    } = req.body || {};

    if (!fullName || !email || !phone || !collegeName || !domain || !duration || !statementOfPurpose || !startDate) {
      return res.status(400).json({ error: "Missing required fields for internship application." });
    }

    if (!isValidStartDateKolkata(startDate)) {
      return res.status(400).json({ 
        error: "Invalid start date. Please select a start date from tomorrow onwards." 
      });
    }

    pruneSubmissionCache();
    const headerIdempKey = getHeaderIdempotencyKey(req);
    const normalizedHostKey = normalizeServerHostname(req.headers.host) || 'unknown';
    const cacheKey = headerIdempKey
      ? `internship:${normalizedHostKey}:key:${headerIdempKey}`
      : `internship:${normalizedHostKey}:fp:${hashSubmissionFingerprint([
          String(fullName).trim().toLowerCase(),
          String(email).trim().toLowerCase(),
          String(phone).trim(),
          String(collegeName).trim().toLowerCase(),
          String(domain).trim().toLowerCase(),
          String(startDate).trim(),
        ])}`;

    const cached = submissionCache.get(cacheKey);
    if (cached && Date.now() - cached.createdAtMs <= cached.ttlMs) {
      return res.status(200).json(cached.responseBody);
    }

    const pendingInFlight = inFlightSubmissions.get(cacheKey);
    if (pendingInFlight) {
      try {
        const sharedResponseBody = await pendingInFlight;
        return res.status(200).json(sharedResponseBody);
      } catch (error: any) {
        return res.status(500).json({ error: "Failed to process internship application.", details: error?.message || String(error) });
      }
    }

    const applicationId = `TDA-2026-${Math.floor(100000 + Math.random() * 900000)}`;

    const workPromise = (async (): Promise<Record<string, unknown>> => {
      const subject = `[Internship Application] ${domain} - ${fullName} (${applicationId})`;
      const htmlContent = `
        <h3>TechDefends Academy Internship Application</h3>
        <p><strong>Application Reference:</strong> ${applicationId}</p>
        <hr />
        <h4>Applicant Information</h4>
        <p><strong>Full Name:</strong> ${fullName}</p>
        <p><strong>Email:</strong> ${email}</p>
        <p><strong>Phone:</strong> ${phone}</p>
        <p><strong>City & State:</strong> ${cityState || 'Not specified'}</p>
        <p><strong>LinkedIn:</strong> ${linkedIn || 'Not provided'}</p>
        <p><strong>GitHub / Portfolio:</strong> ${github || 'Not provided'}</p>
        <hr />
        <h4>Academic Details</h4>
        <p><strong>College / University:</strong> ${collegeName}</p>
        <p><strong>Degree & Branch:</strong> ${degree} - ${branch}</p>
        <p><strong>Current Year of Study:</strong> ${yearOfStudy}</p>
        <p><strong>CGPA / Percentage:</strong> ${cgpa || 'Not provided'}</p>
        <hr />
        <h4>Internship Track & Preferences</h4>
        <p><strong>Chosen Domain Track:</strong> ${domain}</p>
        <p><strong>Internship Duration:</strong> ${duration}</p>
        <p><strong>Preferred Mode:</strong> ${mode}</p>
        <p><strong>Earliest Available Start Date:</strong> ${startDate || 'Immediate'}</p>
        <p><strong>Familiar Skills / Tools:</strong> ${Array.isArray(skills) ? skills.join(', ') : (skills || 'None selected')}</p>
        <p><strong>Prior Projects / CTF Experience:</strong> ${projects ? String(projects).replace(/\n/g, '<br>') : 'None'}</p>
        <p><strong>Resume:</strong> ${resumeType === 'upload' ? (resumeFileName || 'Uploaded file') : (resumeLink || 'None')}</p>
        <p><strong>Referral Source:</strong> ${referralSource || 'Website'}</p>
        <hr />
        <h4>Statement of Purpose</h4>
        <p>${statementOfPurpose ? String(statementOfPurpose).replace(/\n/g, '<br>') : 'No statement provided'}</p>
      `;

      if (options.sendInternshipMail) {
        await options.sendInternshipMail(subject, htmlContent);
      } else {
        const tenantId = process.env.MS_TENANT_ID;
        const clientId = process.env.MS_CLIENT_ID;
        const clientSecret = process.env.MS_CLIENT_SECRET;
        const senderEmail = process.env.MS_SENDER_EMAIL || process.env.INQUIRY_DESTINATION_EMAIL || "info@techdefends.com";
        const destinationEmail = process.env.INQUIRY_DESTINATION_EMAIL || "info@techdefends.com";

        if (tenantId && clientId && clientSecret) {
          try {
            const accessToken = await getGraphToken(tenantId, clientId, clientSecret);
            await sendGraphEmail(accessToken, senderEmail, destinationEmail, subject, htmlContent);
          } catch (mailErr) {
            console.warn("Could not send email via MS Graph (will still accept application):", mailErr);
          }
        } else {
          console.log(`[TechDefends Academy] New Internship Application accepted (${applicationId})`);
        }
      }

      // Backend acceptance confirmed — dispatch Academy-only server CAPI SubmitApplication (zero PII)
      const metaTracking = await dispatchConfirmedConversion({
        req,
        eventName: 'SubmitApplication',
        canonicalPath: '/trainings/internship',
        requireAcademyOnly: true,
      });

      const responseBody: Record<string, unknown> = {
        success: true,
        applicationId,
        message: "Internship application submitted successfully!",
        metaTracking,
      };
      submissionCache.set(cacheKey, {
        createdAtMs: Date.now(),
        ttlMs: headerIdempKey ? SUBMISSION_IDEMPOTENCY_TTL_MS : FALLBACK_FINGERPRINT_TTL_MS,
        responseBody,
      });
      return responseBody;
    })();

    inFlightSubmissions.set(cacheKey, workPromise);

    try {
      const responseBody = await workPromise;
      return res.status(200).json(responseBody);
    } catch (error: any) {
      console.error("Error processing internship application:", error);
      return res.status(500).json({ error: "Failed to process internship application.", details: error.message || String(error) });
    } finally {
      inFlightSubmissions.delete(cacheKey);
    }
  });

  // =========================================================================
  // API Route for TechDefends Security Check (STRICTLY ZERO META TRACKING)
  // =========================================================================

  app.post("/api/security-check", async (req, res) => {
    const url = req.body?.url || req.body?.targetUrl;
    const authorized = req.body?.authorized;

    if (!authorized) {
      return res.status(400).json({
        error: "Authorization required: Please confirm that you own this website or have explicit authorization to assess it."
      });
    }

    if (!url || typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({
        error: "A valid website URL is required (e.g. https://example.com)."
      });
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    if (!checkScanRateLimit(clientIp)) {
      return res.status(429).json({
        error: "Rate limit exceeded. To protect service availability, maximum 10 assessments are allowed per 10 minutes per IP. Please try again shortly."
      });
    }

    if (activeScanCount >= MAX_CONCURRENT_SCANS) {
      return res.status(503).json({
        error: "The scanner is currently processing the maximum number of concurrent scans. Please retry in a few moments."
      });
    }

    activeScanCount++;
    try {
      const report = await runSecurityCheck(url.trim());
      return res.status(200).json({ success: true, report });
    } catch (err: any) {
      const msg = err.message || "Failed to inspect the target website.";
      return res.status(400).json({
        error: msg
      });
    } finally {
      activeScanCount = Math.max(0, activeScanCount - 1);
    }
  });

  return { app, metaCapiService };
}

async function startServer() {
  const { app } = createExpressApp();
  const PORT = Number(process.env.PORT) || 3000;

  // Vite middleware for development
  let isDev = process.env.NODE_ENV !== "production";
  if (isDev) {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch (e) {
      console.warn("Vite not found or failed to load. Falling back to static serving.");
      isDev = false;
    }
  }
  
  if (!isDev) {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    // Express SPA fallback using app.use to avoid path-to-regexp v8 errors in Express 5
    app.use((req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

if (process.env.TD_DISABLE_AUTO_LISTEN !== 'true') {
  startServer();
}
