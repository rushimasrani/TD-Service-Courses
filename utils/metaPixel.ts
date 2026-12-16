/**
 * TechDefends Meta Pixel & Conversions API Client Controller
 *
 * Hostname & Route Policy:
 * - Services Pixel / Dataset: 2175467999811760
 *   - techdefends.com, www.techdefends.com -> PageView, Contact, confirmed Lead
 *   - techdefends.com/security-check, www.techdefends.com/security-check -> PageView ONLY (Task 2)
 *   - php2shell.techdefends.com/ (exact root landing page ONLY) -> PageView ONLY (Task 2)
 * - Academy Pixel / Dataset: 1624096726151919
 *   - academy.techdefends.com -> PageView, Contact, confirmed Lead
 *   - academy.techdefends.com/trainings/internship -> PageView & confirmed SubmitApplication ONLY (Task 1)
 * - All excluded scanner subroutes, scan APIs, localhost, preview, staging, simulation params -> Disabled (null)
 *
 * Enforces:
 * - Strict own-property allowlist lookup (fail-closed)
 * - Explicit client Marketing opt-in consent AND server-verifiable consent receipt before any Browser or CAPI event
 * - Single Pixel initialization per document (never initializes multiple Pixels)
 * - Zero Advanced Matching, autoConfig disabled, fbq.disablePushState = true before fbevents.js loads
 * - Matching opaque `eventID` / `event_id` across Browser Pixel and Server CAPI for deduplication
 * - Zero PII, zero scan targets/results, zero contact hrefs/numbers/messages transmitted to Meta
 * - Sensitive URL, query parameter, fragment, and referrer blocking
 * - Monotonic generation guard against async script-load consent races
 */

import {
  ConsentPreferences,
  clearFirstPartyMarketingCookies,
  getConsentPreferences,
  isGlobalPrivacyControlEnabled,
  isServerMarketingConsentVerified,
} from './consent';

export const META_PIXEL_SCRIPT_ID = 'td-meta-pixel-script';
export const META_PIXEL_SCRIPT_URL = 'https://connect.facebook.net/en_US/fbevents.js';
export const SERVICES_META_PIXEL_ID = '2175467999811760';
export const ACADEMY_META_PIXEL_ID = '1624096726151919';

export type MetaTrackedEventName = 'PageView' | 'Contact' | 'Lead' | 'SubmitApplication';
export type MetaContactChannel = 'phone' | 'email' | 'whatsapp';

export const PRODUCTION_PIXEL_ALLOWLIST: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    'techdefends.com': SERVICES_META_PIXEL_ID,
    'www.techdefends.com': SERVICES_META_PIXEL_ID,
    'academy.techdefends.com': ACADEMY_META_PIXEL_ID,
  })
);

/**
 * Query parameters that represent legitimate page-navigation state
 * (all other non-sensitive params like utm_* or fbclid are ignored when
 * deduplicating unchanged SPA locations).
 */
export const NAVIGATIONAL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'category',
  'page',
  'tab',
  'filter',
  'sort',
  'course',
  'service',
  'slug',
  'topic',
]);

/**
 * Query parameter names that may carry tokens, PII, student/internship details,
 * admin session flags, or scanner target URLs.
 */
const SENSITIVE_QUERY_KEYS: ReadonlySet<string> = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'auth_token',
  'reset_token',
  'password_reset',
  'reset',
  'session',
  'session_id',
  'sid',
  'code',
  'secret',
  'key',
  'api_key',
  'apikey',
  'jwt',
  'oauth',
  'admin_session',
  'verify',
  'verification_token',
  'email',
  'e-mail',
  'mail',
  'phone',
  'tel',
  'mobile',
  'name',
  'full_name',
  'fullname',
  'first_name',
  'last_name',
  'student',
  'student_id',
  'applicant',
  'application_id',
  'resume',
  'cv',
  'college',
  'cgpa',
  'dob',
  'ssn',
  'address',
  'password',
  'passwd',
  'pwd',
  'url',
  'target',
  'targeturl',
  'target_url',
  'host',
  'domain',
  'scan',
  'subdomain',
]);

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;
const PHONE_PATTERN = /(?:\+?\d[\d\s\-()]{8,}\d)/;
const EMBEDDED_URL_PATTERN = /https?:\/\//i;
const SENSITIVE_FRAGMENT_KEY_PATTERN =
  /(?:^|[#&?])(access_token|id_token|refresh_token|token|reset_token|auth|code|email|phone|password|session|target|url|student|applicant)=/i;
const OPAQUE_EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

export interface FbqFunction {
  (...args: unknown[]): void;
  callMethod?: (...args: unknown[]) => void;
  queue?: unknown[][];
  push?: (...args: unknown[]) => void;
  loaded?: boolean;
  version?: string;
  disablePushState?: boolean;
}

export interface MetaPixelContext {
  hostname: string;
  pathname: string;
  search?: string;
  hash?: string;
  referrer?: string;
}

export interface RouteEligibilityResult {
  eligible: boolean;
  pixelId: string | null;
  reason:
    | 'eligible'
    | 'scanner_excluded'
    | 'simulation_param_active'
    | 'hostname_not_allowed'
    | 'sensitive_route'
    | 'sensitive_query_param'
    | 'sensitive_hash_fragment'
    | 'sensitive_referrer'
    | 'gpc_enabled'
    | 'missing_marketing_consent'
    | 'missing_server_consent_receipt'
    | 'event_not_allowed_for_route';
}

export interface MetaCapiMirrorRequest {
  eventName: 'PageView' | 'Contact';
  eventId: string;
  pathname: string;
  contactChannel?: MetaContactChannel;
}

export interface MetaPixelRuntimeHooks {
  getWindow?: () => (Window & { fbq?: FbqFunction; _fbq?: FbqFunction }) | null;
  getDocument?: () => Document | null;
  injectScript?: (
    url: string,
    scriptId: string,
    onLoad: () => void,
    onError: () => void
  ) => void;
  reloadDocument?: () => void;
  clearCookies?: (hostname: string) => void;
  isServerConsentVerified?: () => boolean;
  sendCapiMirror?: (payload: MetaCapiMirrorRequest) => void;
  generateEventId?: (prefix: 'pv' | 'ct') => string;
}

interface PendingMetaRoute {
  canonicalKey: string;
  canonicalPathname: string;
  pixelId: string;
  eventId: string;
  generation: number;
  consentOverride?: ConsentPreferences;
  serverConsentOverride?: boolean;
}

interface MetaPixelInternalState {
  scriptRequested: boolean;
  scriptLoaded: boolean;
  scriptBlocked: boolean;
  initializedPixelId: string | null;
  lastTrackedCanonicalKey: string | null;
  lastTrackedEventId: string | null;
  pendingRoute: PendingMetaRoute | null;
  consentGeneration: number;
  dispatchedConversionEventIds: Set<string>;
  runtime: MetaPixelRuntimeHooks;
}

const state: MetaPixelInternalState = {
  scriptRequested: false,
  scriptLoaded: false,
  scriptBlocked: false,
  initializedPixelId: null,
  lastTrackedCanonicalKey: null,
  lastTrackedEventId: null,
  pendingRoute: null,
  consentGeneration: 0,
  dispatchedConversionEventIds: new Set<string>(),
  runtime: {},
};

/**
 * Generates a unique, opaque event ID for Browser Pixel (`eventID`) and Server CAPI (`event_id`).
 */
export function generateMetaEventId(prefix: 'pv' | 'ct' = 'pv'): string {
  if (state.runtime.generateEventId) {
    return state.runtime.generateEventId(prefix);
  }
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `td_${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `td_${prefix}_${hex}`;
  }
  return `td_${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

/**
 * Normalizes a hostname safely (trim, lowercase, strip trailing dot and optional port).
 */
export function normalizeHostname(hostname: string | null | undefined): string {
  if (!hostname || typeof hostname !== 'string') return '';
  let normalized = hostname.trim().toLowerCase();
  if (!normalized) return '';
  const colonIdx = normalized.indexOf(':');
  if (colonIdx !== -1 && !normalized.startsWith('[')) {
    normalized = normalized.slice(0, colonIdx);
  }
  if (normalized.endsWith('.')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Normalizes a route pathname (ensures leading slash, strips trailing slash except root).
 */
export function normalizePathname(pathname: string | null | undefined): string {
  if (!pathname || typeof pathname !== 'string') return '/';
  let p = pathname.trim();
  if (!p.startsWith('/')) p = `/${p}`;
  if (p.length > 1 && p.endsWith('/')) {
    p = p.replace(/\/+$/, '');
  }
  return p.toLowerCase();
}

/**
 * Returns true if any development simulation parameter (e.g. ?subdomain=...) is present.
 */
export function hasDevSimulationParam(search?: string): boolean {
  if (!search) return false;
  try {
    const params = new URLSearchParams(search);
    if (params.has('subdomain')) {
      return true;
    }
    for (const [key] of params.entries()) {
      if (key.toLowerCase() === 'subdomain') return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Determines whether the current host/path/search represents ANY PHP2Shell scanner context.
 * Used by Analytics (GA4/GTM) to remain 100% excluded across all scanner pages, and as the
 * base check for Meta scanner isolation.
 */
export function isScannerContext(
  hostname: string,
  pathname = '/',
  search = ''
): boolean {
  const host = normalizeHostname(hostname);
  if (host === 'php2shell.techdefends.com' || host.startsWith('php2shell.')) {
    return true;
  }

  const path = normalizePathname(pathname);
  if (
    path === '/security-check' ||
    path.startsWith('/security-check/') ||
    path === '/php2shell' ||
    path.startsWith('/php2shell/')
  ) {
    return true;
  }

  if (search) {
    try {
      const params = new URLSearchParams(search);
      const sub = params.get('subdomain');
      if (sub && sub.trim().toLowerCase() === 'php2shell') {
        return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

/**
 * Task 2: Returns true ONLY for the explicitly approved public PHP2Shell scanner landing pages
 * eligible for Services Meta Pixel (`2175467999811760`) PageView measurement ONLY:
 * - https://techdefends.com/security-check
 * - https://www.techdefends.com/security-check
 * - https://php2shell.techdefends.com/ (exact root landing page only)
 *
 * Excludes dev simulation params, scanner subroutes, Academy host, localhost, and preview domains.
 */
export function isApprovedScannerLandingRoute(
  hostname: string,
  pathname = '/',
  search = ''
): boolean {
  if (hasDevSimulationParam(search)) {
    return false;
  }
  const host = normalizeHostname(hostname);
  const path = normalizePathname(pathname);

  if ((host === 'techdefends.com' || host === 'www.techdefends.com') && path === '/security-check') {
    return true;
  }
  if (host === 'php2shell.techdefends.com' && path === '/') {
    return true;
  }
  return false;
}

/**
 * Returns true if the context is a scanner route that remains STRICTLY excluded from Meta Pixel
 * (all scanner subpaths, scan APIs, ?subdomain=php2shell, Academy /security-check, localhost, etc.).
 */
export function isExcludedScannerRoute(
  hostname: string,
  pathname = '/',
  search = ''
): boolean {
  return isScannerContext(hostname, pathname, search) && !isApprovedScannerLandingRoute(hostname, pathname, search);
}

/**
 * Task 1: Returns true ONLY for the exact Academy Internship Application route:
 * - https://academy.techdefends.com/trainings/internship
 * Eligible for Academy Pixel (`1624096726151919`) PageView & backend-confirmed SubmitApplication ONLY.
 */
export function isApprovedInternshipLandingRoute(
  hostname: string,
  pathname = '/',
  search = ''
): boolean {
  if (hasDevSimulationParam(search)) {
    return false;
  }
  return (
    normalizeHostname(hostname) === 'academy.techdefends.com' &&
    normalizePathname(pathname) === '/trainings/internship'
  );
}

/**
 * Checks whether a route path is sensitive (e.g. internship application paths).
 * GA4/GTM Analytics remains strictly excluded on all sensitive paths.
 */
export function isSensitiveRoutePath(pathname: string): boolean {
  const path = normalizePathname(pathname);
  return (
    path === '/trainings/internship' ||
    path.startsWith('/trainings/internship/') ||
    path === '/internship' ||
    path.startsWith('/internship/')
  );
}

/**
 * Checks whether any query parameter name or value contains sensitive tokens, PII, or scanner targets.
 */
export function hasSensitiveQueryParams(search?: string): boolean {
  if (!search) return false;
  try {
    const params = new URLSearchParams(search);
    for (const [rawKey, rawVal] of params.entries()) {
      const key = rawKey.trim().toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(key)) {
        return true;
      }
      if (
        key.includes('token') ||
        key.includes('secret') ||
        key.includes('password') ||
        key.includes('email') ||
        key.includes('phone') ||
        key.includes('applicant') ||
        key.includes('student')
      ) {
        return true;
      }

      const val = rawVal.trim();
      if (!val) continue;
      if (
        EMAIL_PATTERN.test(val) ||
        JWT_PATTERN.test(val) ||
        EMBEDDED_URL_PATTERN.test(val) ||
        PHONE_PATTERN.test(val)
      ) {
        return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Checks whether the URL hash fragment contains tokens, PII, or sensitive data.
 */
export function hasSensitiveHashFragment(hash?: string): boolean {
  if (!hash || hash === '#') return false;
  let decoded = hash;
  try {
    decoded = decodeURIComponent(hash);
  } catch {
    // Use raw hash if malformed percent-encoding
  }
  return (
    SENSITIVE_FRAGMENT_KEY_PATTERN.test(decoded) ||
    EMAIL_PATTERN.test(decoded) ||
    JWT_PATTERN.test(decoded) ||
    EMBEDDED_URL_PATTERN.test(decoded) ||
    PHONE_PATTERN.test(decoded)
  );
}

/**
 * Checks whether document.referrer originates from a scanner route, sensitive route,
 * or contains sensitive query/fragment parameters.
 */
export function isSensitiveReferrer(referrer?: string): boolean {
  if (!referrer || typeof referrer !== 'string' || !referrer.trim()) {
    return false;
  }
  try {
    const parsed = new URL(referrer);
    if (isScannerContext(parsed.hostname, parsed.pathname, parsed.search)) {
      return true;
    }
    if (isSensitiveRoutePath(parsed.pathname)) {
      return true;
    }
    if (hasSensitiveQueryParams(parsed.search) || hasSensitiveHashFragment(parsed.hash)) {
      return true;
    }
    return false;
  } catch {
    return (
      /php2shell|security-check|internship/i.test(referrer) ||
      EMAIL_PATTERN.test(referrer) ||
      JWT_PATTERN.test(referrer)
    );
  }
}

/**
 * Returns true if the current route, query parameters, hash fragment, or referrer
 * contains sensitive application, authentication, PII, or scanner data.
 * Note: Used directly by GA4/GTM Analytics to keep Analytics blocked on internship & scanner routes.
 */
export function isSensitiveTrackingContext(ctx: MetaPixelContext): boolean {
  return (
    isSensitiveRoutePath(ctx.pathname) ||
    hasSensitiveQueryParams(ctx.search) ||
    hasSensitiveHashFragment(ctx.hash) ||
    isSensitiveReferrer(ctx.referrer)
  );
}

/**
 * Returns true if the current context is sensitive for Meta Pixel specifically
 * (respecting the minimal Task 1 allowance for exact `academy.techdefends.com/trainings/internship`
 * while still enforcing query, hash, and referrer sensitivity guards).
 */
export function isSensitiveMetaTrackingContext(ctx: MetaPixelContext): boolean {
  const pathIsSensitiveForMeta =
    isSensitiveRoutePath(ctx.pathname) &&
    !isApprovedInternshipLandingRoute(ctx.hostname, ctx.pathname, ctx.search || '');

  return (
    pathIsSensitiveForMeta ||
    hasSensitiveQueryParams(ctx.search) ||
    hasSensitiveHashFragment(ctx.hash) ||
    isSensitiveReferrer(ctx.referrer)
  );
}

/**
 * Strict, fail-closed Pixel ID resolver using safe own-property lookup.
 * - techdefends.com, www.techdefends.com -> 2175467999811760 (Services)
 * - academy.techdefends.com -> 1624096726151919 (Academy)
 * - php2shell.techdefends.com -> 2175467999811760 ONLY when pathname === '/' (exact approved landing page)
 * - All other hostnames / simulation params -> null
 */
export function getMetaPixelIdForHost(
  hostname: string,
  search = '',
  pathname?: string
): string | null {
  if (hasDevSimulationParam(search)) {
    return null;
  }

  const normalized = normalizeHostname(hostname);
  if (!normalized) return null;

  if (normalized === 'php2shell.techdefends.com') {
    if (pathname !== undefined && normalizePathname(pathname) === '/') {
      return SERVICES_META_PIXEL_ID;
    }
    return null;
  }

  if (Object.prototype.hasOwnProperty.call(PRODUCTION_PIXEL_ALLOWLIST, normalized)) {
    return PRODUCTION_PIXEL_ALLOWLIST[normalized];
  }

  return null;
}

/**
 * Evaluates full eligibility for Meta Pixel & CAPI event dispatch.
 */
export function evaluateMetaPixelEligibility(
  ctx: MetaPixelContext,
  consent: ConsentPreferences,
  options?: {
    eventName?: MetaTrackedEventName;
    serverConsentVerified?: boolean;
  }
): RouteEligibilityResult {
  const eventName: MetaTrackedEventName = options?.eventName || 'PageView';

  // 1. Dev simulation parameters always disable production tracking
  if (hasDevSimulationParam(ctx.search)) {
    if (isScannerContext(ctx.hostname, ctx.pathname, ctx.search || '')) {
      return { eligible: false, pixelId: null, reason: 'scanner_excluded' };
    }
    return { eligible: false, pixelId: null, reason: 'simulation_param_active' };
  }

  // 2. Excluded scanner routes (all scanner subpaths, Academy /security-check, localhost scanner, etc.)
  if (isExcludedScannerRoute(ctx.hostname, ctx.pathname, ctx.search || '')) {
    return { eligible: false, pixelId: null, reason: 'scanner_excluded' };
  }

  // 3. Approved PHP2Shell landing pages (Task 2): PageView ONLY (never Contact, Lead, or SubmitApplication)
  if (isApprovedScannerLandingRoute(ctx.hostname, ctx.pathname, ctx.search || '')) {
    if (eventName !== 'PageView') {
      return { eligible: false, pixelId: null, reason: 'scanner_excluded' };
    }
  }

  // 4. Strict hostname -> Pixel ID allowlist
  const pixelId = getMetaPixelIdForHost(ctx.hostname, ctx.search, ctx.pathname);
  if (!pixelId) {
    return { eligible: false, pixelId: null, reason: 'hostname_not_allowed' };
  }

  // 5. Strict event-route scoping: SubmitApplication is strictly Academy Internship only;
  //    sensitive routes remain blocked except Task 1 exact academy.techdefends.com/trainings/internship
  if (
    eventName === 'SubmitApplication' &&
    !isApprovedInternshipLandingRoute(ctx.hostname, ctx.pathname, ctx.search || '')
  ) {
    return { eligible: false, pixelId: null, reason: 'event_not_allowed_for_route' };
  }

  if (isSensitiveRoutePath(ctx.pathname)) {
    const isApprovedInternship =
      isApprovedInternshipLandingRoute(ctx.hostname, ctx.pathname, ctx.search || '') &&
      (eventName === 'PageView' || eventName === 'SubmitApplication');
    if (!isApprovedInternship) {
      return { eligible: false, pixelId: null, reason: 'sensitive_route' };
    }
  }

  // 6. Sensitive URL query params, hash fragments, and referrers
  if (hasSensitiveQueryParams(ctx.search)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_query_param' };
  }

  if (hasSensitiveHashFragment(ctx.hash)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_hash_fragment' };
  }

  if (isSensitiveReferrer(ctx.referrer)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_referrer' };
  }

  // 7. Global Privacy Control (GPC) always overrides tracking
  if (isGlobalPrivacyControlEnabled()) {
    return { eligible: false, pixelId, reason: 'gpc_enabled' };
  }

  // 8. Explicit client Marketing consent
  if (!consent || consent.status !== 'decided' || consent.marketing !== true) {
    return { eligible: false, pixelId, reason: 'missing_marketing_consent' };
  }

  // 9. Server-verifiable Marketing consent receipt synchronization
  const serverVerified =
    options?.serverConsentVerified !== undefined
      ? options.serverConsentVerified
      : state.runtime.isServerConsentVerified
        ? state.runtime.isServerConsentVerified()
        : isServerMarketingConsentVerified();

  if (!serverVerified) {
    return { eligible: false, pixelId, reason: 'missing_server_consent_receipt' };
  }

  return { eligible: true, pixelId, reason: 'eligible' };
}

/**
 * Builds a deterministic canonical route key for SPA PageView deduplication.
 * Preserves pathname and explicitly allowlisted navigational query parameters;
 * ignores hash-only changes and campaign click IDs/UTMs.
 */
export function buildCanonicalRouteKey(pathname: string, search = ''): string {
  const path = normalizePathname(pathname);
  if (!search) return path;

  try {
    const params = new URLSearchParams(search);
    const kept: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      const lower = k.trim().toLowerCase();
      if (NAVIGATIONAL_QUERY_PARAMS.has(lower) && v.trim() !== '') {
        kept.push([lower, v.trim()]);
      }
    }
    if (kept.length === 0) return path;
    kept.sort(([a], [b]) => a.localeCompare(b));
    const canonicalSearch = kept
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    return `${path}?${canonicalSearch}`;
  } catch {
    return path;
  }
}

function getWin(): (Window & { fbq?: FbqFunction; _fbq?: FbqFunction }) | null {
  if (state.runtime.getWindow) return state.runtime.getWindow();
  if (typeof window === 'undefined') return null;
  return window as Window & { fbq?: FbqFunction; _fbq?: FbqFunction };
}

function getDoc(): Document | null {
  if (state.runtime.getDocument) return state.runtime.getDocument();
  if (typeof document === 'undefined') return null;
  return document;
}

/**
 * Returns true if Meta Pixel script was ever requested or loaded in the current JS document.
 */
export function isMetaPixelLoadedInDocument(): boolean {
  return state.scriptRequested || state.scriptLoaded || state.initializedPixelId !== null;
}

/**
 * Returns the currently initialized Meta Pixel ID in this document, if any.
 */
export function getInitializedMetaPixelId(): string | null {
  return state.initializedPixelId;
}

/**
 * Sends a non-blocking, same-origin mirror event (`PageView` or `Contact`) to `/api/meta/events`.
 * Never transmits Dataset IDs, Pixel IDs, tokens, hrefs, phone numbers, emails, or scan data.
 */
function dispatchCapiMirrorEvent(payload: MetaCapiMirrorRequest): void {
  if (state.runtime.sendCapiMirror) {
    try {
      state.runtime.sendCapiMirror(payload);
    } catch {
      // Never throw into UI event handlers
    }
    return;
  }

  if (typeof window === 'undefined') return;
  const serialized = JSON.stringify(payload);

  // For Contact clicks (which may trigger external navigation / mailto / tel), prefer keepalive fetch
  // with sendBeacon fallback so user actions are never blocked or delayed.
  if (typeof fetch === 'function') {
    try {
      void fetch('/api/meta/events', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: serialized,
      }).catch(() => {
        if (payload.eventName === 'Contact' && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          try {
            const blob = new Blob([serialized], { type: 'application/json' });
            navigator.sendBeacon('/api/meta/events', blob);
          } catch {
            // Silent fail
          }
        }
      });
      return;
    } catch {
      // Fall through to sendBeacon
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([serialized], { type: 'application/json' });
      navigator.sendBeacon('/api/meta/events', blob);
    } catch {
      // Silent fail
    }
  }
}

/**
 * Installs the standard Meta Pixel fbq command queue stub safely (idempotent).
 * Sets Meta's documented `fbq.disablePushState = true` on BOTH `win.fbq` and `win._fbq`
 * BEFORE fbevents.js loads so Meta's implicit History API hook never fires duplicate PageViews.
 */
function ensureFbqStub(win: Window & { fbq?: FbqFunction; _fbq?: FbqFunction }): FbqFunction {
  if (typeof win.fbq === 'function') {
    win.fbq.disablePushState = true;
    if (win._fbq) {
      win._fbq.disablePushState = true;
    }
    return win.fbq;
  }

  const fbqStub: FbqFunction = function () {
    if (fbqStub.callMethod) {
      // eslint-disable-next-line prefer-rest-params
      fbqStub.callMethod.apply(fbqStub, arguments as unknown as unknown[]);
    } else if (fbqStub.queue) {
      // eslint-disable-next-line prefer-rest-params
      fbqStub.queue.push(arguments as unknown as unknown[]);
    }
  };

  fbqStub.queue = [];
  fbqStub.loaded = true;
  fbqStub.version = '2.0';
  fbqStub.push = fbqStub;
  fbqStub.disablePushState = true;

  win.fbq = fbqStub;
  if (!win._fbq) {
    win._fbq = fbqStub;
  }

  return fbqStub;
}

/**
 * Injects connect.facebook.net/en_US/fbevents.js dynamically once (idempotent).
 * Captures the active consent generation so async completion cannot bypass later withdrawal.
 */
function loadMetaPixelScript(
  generation: number,
  onReady: () => void
): void {
  const doc = getDoc();
  if (!doc) return;

  if (state.scriptLoaded) {
    onReady();
    return;
  }

  if (state.scriptRequested) {
    return;
  }

  state.scriptRequested = true;
  state.scriptBlocked = false;

  const handleLoad = () => {
    state.scriptLoaded = true;
    const win = getWin();
    if (win?.fbq) {
      win.fbq.disablePushState = true;
    }
    if (win?._fbq) {
      win._fbq.disablePushState = true;
    }
    if (generation !== state.consentGeneration) {
      try {
        win?.fbq?.('consent', 'revoke');
      } catch {
        // Ignore
      }
      return;
    }
    onReady();
  };

  const handleError = () => {
    state.scriptBlocked = true;
    state.scriptRequested = false;
  };

  if (state.runtime.injectScript) {
    state.runtime.injectScript(META_PIXEL_SCRIPT_URL, META_PIXEL_SCRIPT_ID, handleLoad, handleError);
    return;
  }

  try {
    const existing = doc.getElementById(META_PIXEL_SCRIPT_ID);
    if (existing) {
      return;
    }

    const script = doc.createElement('script');
    script.id = META_PIXEL_SCRIPT_ID;
    script.async = true;
    script.src = META_PIXEL_SCRIPT_URL;
    script.onload = handleLoad;
    script.onerror = handleError;

    const firstScript = doc.getElementsByTagName('script')[0];
    if (firstScript && firstScript.parentNode) {
      firstScript.parentNode.insertBefore(script, firstScript);
    } else if (doc.head) {
      doc.head.appendChild(script);
    }
  } catch {
    state.scriptBlocked = true;
    state.scriptRequested = false;
  }
}

/**
 * Initializes the single hostname-approved Pixel ID for this document (never initializes two Pixels).
 * Intentionally does NOT dispatch PageView here; `syncAndTrackMetaPageView` is the sole
 * authoritative owner of both the initial PageView and subsequent SPA PageViews.
 */
function ensurePixelInitialized(
  win: Window & { fbq?: FbqFunction; _fbq?: FbqFunction },
  pixelId: string
): boolean {
  if (state.initializedPixelId) {
    return state.initializedPixelId === pixelId;
  }

  const fbq = ensureFbqStub(win);

  try {
    fbq.disablePushState = true;
    if (win._fbq) {
      win._fbq.disablePushState = true;
    }
    // Disable automatic event scraping and automatic metadata collection
    fbq('set', 'autoConfig', false, pixelId);
    fbq('consent', 'grant');
    // Initialize with NO Advanced Matching / NO PII user data object
    fbq('init', pixelId);
    state.initializedPixelId = pixelId;
    return true;
  } catch {
    return false;
  }
}

/**
 * Main entry point called on route transitions and consent changes.
 *
 * - Strictly enforces hostname allowlist, excluded scanner isolation, sensitive URL/referrer guards,
 *   client Marketing opt-in consent, and verified server consent receipt.
 * - Never replays prior pre-consent routes.
 * - Deduplicates unchanged locations and React StrictMode double effects.
 * - Generates one opaque `eventID` per genuine PageView and dispatches BOTH:
 *   1) Browser `fbq('trackSingle', pixelId, 'PageView', {}, { eventID })`
 *   2) Mirrored same-origin `POST /api/meta/events` with exact same `event_id`
 */
export function syncAndTrackMetaPageView(
  ctx: MetaPixelContext,
  consentOverride?: ConsentPreferences,
  options?: { serverConsentVerified?: boolean }
): { tracked: boolean; reason: string; eventId?: string; reloadedForIsolation?: boolean } {
  const consent = consentOverride || getConsentPreferences();

  // Excluded scanner boundary enforcement: if a previously tracked session enters an excluded
  // scanner route (e.g. /security-check/*, ?subdomain=php2shell, or Academy /security-check),
  // revoke immediately and force a clean document reload to evict any loaded Meta script.
  if (isExcludedScannerRoute(ctx.hostname, ctx.pathname, ctx.search || '')) {
    const wasLoaded = isMetaPixelLoadedInDocument();
    revokeMetaPixel(ctx.hostname, { triggerReloadIfLoaded: false });
    if (wasLoaded) {
      triggerCleanDocumentReload();
      return { tracked: false, reason: 'scanner_boundary_reloaded', reloadedForIsolation: true };
    }
    return { tracked: false, reason: 'scanner_excluded' };
  }

  const eligibility = evaluateMetaPixelEligibility(ctx, consent, {
    eventName: 'PageView',
    serverConsentVerified: options?.serverConsentVerified,
  });
  if (!eligibility.eligible || !eligibility.pixelId) {
    state.lastTrackedCanonicalKey = null;
    state.pendingRoute = null;
    return { tracked: false, reason: eligibility.reason };
  }

  const canonicalKey = buildCanonicalRouteKey(ctx.pathname, ctx.search || '');
  if (state.lastTrackedCanonicalKey === canonicalKey) {
    return { tracked: false, reason: 'deduplicated_same_route' };
  }

  const win = getWin();
  if (!win) {
    return { tracked: false, reason: 'no_window' };
  }

  const pixelId = eligibility.pixelId;
  const currentGeneration = state.consentGeneration;

  // Guard against dual-Pixel initialization on the same document
  if (state.initializedPixelId && state.initializedPixelId !== pixelId) {
    return { tracked: false, reason: 'different_pixel_already_initialized' };
  }

  const canonicalPathname = normalizePathname(ctx.pathname);

  // Preserve the same eventId if React StrictMode double-invokes while script is still loading for same route
  const eventId =
    state.pendingRoute &&
    state.pendingRoute.canonicalKey === canonicalKey &&
    state.pendingRoute.generation === currentGeneration
      ? state.pendingRoute.eventId
      : generateMetaEventId('pv');

  const flushPendingOrCurrent = (route: PendingMetaRoute) => {
    if (route.generation !== state.consentGeneration) return;
    if (!route.consentOverride) {
      const latest = getConsentPreferences();
      if (latest.status !== 'decided' || latest.marketing !== true) return;
    }
    const serverOk =
      route.serverConsentOverride !== undefined
        ? route.serverConsentOverride
        : state.runtime.isServerConsentVerified
          ? state.runtime.isServerConsentVerified()
          : isServerMarketingConsentVerified();
    if (!serverOk) return;
    if (state.lastTrackedCanonicalKey === route.canonicalKey) return;

    const activeWin = getWin();
    if (!activeWin) return;
    if (!ensurePixelInitialized(activeWin, route.pixelId)) return;

    try {
      activeWin.fbq?.('trackSingle', route.pixelId, 'PageView', {}, { eventID: route.eventId });
      state.lastTrackedCanonicalKey = route.canonicalKey;
      state.lastTrackedEventId = route.eventId;
      dispatchCapiMirrorEvent({
        eventName: 'PageView',
        eventId: route.eventId,
        pathname: route.canonicalPathname,
      });
    } catch {
      // Never throw into React render/effect lifecycle
    }
  };

  const targetRoute: PendingMetaRoute = {
    canonicalKey,
    canonicalPathname,
    pixelId,
    eventId,
    generation: currentGeneration,
    consentOverride,
    serverConsentOverride: options?.serverConsentVerified,
  };

  if (state.scriptLoaded) {
    state.pendingRoute = null;
    flushPendingOrCurrent(targetRoute);
    return { tracked: true, reason: 'tracked', eventId };
  }

  state.pendingRoute = targetRoute;
  ensureFbqStub(win);
  loadMetaPixelScript(currentGeneration, () => {
    const pending = state.pendingRoute;
    state.pendingRoute = null;
    if (pending) {
      flushPendingOrCurrent(pending);
    }
  });

  return {
    tracked: state.scriptLoaded,
    reason: state.scriptLoaded ? 'tracked' : 'script_loading',
    eventId,
  };
}

/**
 * Tracks an intentional direct contact click (`tel:`, `mailto:`, WhatsApp) as a standard Meta `Contact` event.
 * - Requires explicit client Marketing consent + verified server consent receipt + no GPC.
 * - Blocked on PHP2Shell scanner pages, localhost, preview, and sensitive contexts.
 * - Sends Browser `fbq('trackSingle', PIXEL_ID, 'Contact', {}, { eventID })` AND
 *   non-blocking same-origin CAPI `POST /api/meta/events` with the exact same `event_id`.
 * - NEVER sends destination phone number, email address, WhatsApp number, href, or prefilled message.
 * - NEVER blocks or delays the visitor's contact action.
 */
export function trackMetaContactAction(
  contactChannel: MetaContactChannel,
  ctxOverride?: Partial<MetaPixelContext>,
  consentOverride?: ConsentPreferences,
  options?: { serverConsentVerified?: boolean }
): { tracked: boolean; reason: string; eventId?: string; pixelId?: string | null } {
  const win = getWin();
  const doc = getDoc();
  const ctx: MetaPixelContext = {
    hostname: ctxOverride?.hostname ?? win?.location?.hostname ?? '',
    pathname: ctxOverride?.pathname ?? win?.location?.pathname ?? '/',
    search: ctxOverride?.search ?? win?.location?.search ?? '',
    hash: ctxOverride?.hash ?? win?.location?.hash ?? '',
    referrer: ctxOverride?.referrer ?? doc?.referrer ?? '',
  };

  const consent = consentOverride || getConsentPreferences();
  const eligibility = evaluateMetaPixelEligibility(ctx, consent, {
    eventName: 'Contact',
    serverConsentVerified: options?.serverConsentVerified,
  });

  if (!eligibility.eligible || !eligibility.pixelId) {
    return { tracked: false, reason: eligibility.reason, pixelId: eligibility.pixelId };
  }

  const pixelId = eligibility.pixelId;
  if (state.initializedPixelId && state.initializedPixelId !== pixelId) {
    return { tracked: false, reason: 'different_pixel_already_initialized', pixelId };
  }

  const eventId = generateMetaEventId('ct');

  // Dispatch Browser Contact event if Pixel is loaded/ready (never block click waiting for script)
  if (win && state.scriptLoaded && ensurePixelInitialized(win, pixelId)) {
    try {
      win.fbq?.('trackSingle', pixelId, 'Contact', {}, { eventID: eventId });
    } catch {
      // Never block or throw on user click
    }
  }

  // Dispatch non-blocking server CAPI Contact with exact same event_id (zero href/phone/email/message)
  dispatchCapiMirrorEvent({
    eventName: 'Contact',
    eventId,
    pathname: normalizePathname(ctx.pathname),
    contactChannel,
  });

  return { tracked: true, reason: 'tracked', eventId, pixelId };
}

/**
 * Dispatches Browser Pixel `Lead` or `SubmitApplication` ONLY after the backend has confirmed
 * acceptance of the submission and returned an opaque `serverEventId` (matching server CAPI `event_id`).
 *
 * - Never calls `/api/meta/events` (server already dispatched CAPI from `/api/inquiry` or `/api/internship-application`).
 * - Deduplicates by `serverEventId` so retries never double-fire in the browser.
 * - Sends zero form values or applicant PII.
 */
export function trackMetaConfirmedConversion(
  eventName: 'Lead' | 'SubmitApplication',
  serverEventId: string,
  ctxOverride?: Partial<MetaPixelContext>,
  consentOverride?: ConsentPreferences,
  options?: { serverConsentVerified?: boolean }
): { tracked: boolean; reason: string; eventId?: string; pixelId?: string | null } {
  if (!serverEventId || typeof serverEventId !== 'string' || !OPAQUE_EVENT_ID_PATTERN.test(serverEventId)) {
    return { tracked: false, reason: 'invalid_server_event_id', pixelId: null };
  }

  if (state.dispatchedConversionEventIds.has(serverEventId)) {
    return { tracked: false, reason: 'deduplicated_conversion_event', eventId: serverEventId };
  }

  const win = getWin();
  const doc = getDoc();
  const ctx: MetaPixelContext = {
    hostname: ctxOverride?.hostname ?? win?.location?.hostname ?? '',
    pathname: ctxOverride?.pathname ?? win?.location?.pathname ?? '/',
    search: ctxOverride?.search ?? win?.location?.search ?? '',
    hash: ctxOverride?.hash ?? win?.location?.hash ?? '',
    referrer: ctxOverride?.referrer ?? doc?.referrer ?? '',
  };

  const consent = consentOverride || getConsentPreferences();
  const eligibility = evaluateMetaPixelEligibility(ctx, consent, {
    eventName,
    serverConsentVerified: options?.serverConsentVerified,
  });

  if (!eligibility.eligible || !eligibility.pixelId) {
    return { tracked: false, reason: eligibility.reason, pixelId: eligibility.pixelId };
  }

  const pixelId = eligibility.pixelId;
  if (state.initializedPixelId && state.initializedPixelId !== pixelId) {
    return { tracked: false, reason: 'different_pixel_already_initialized', pixelId };
  }

  if (!win || !state.scriptLoaded || !ensurePixelInitialized(win, pixelId)) {
    // Even if ad-blocker prevented fbevents.js from loading, server CAPI already dispatched with serverEventId
    return { tracked: false, reason: 'browser_pixel_not_loaded', eventId: serverEventId, pixelId };
  }

  try {
    win.fbq?.('trackSingle', pixelId, eventName, {}, { eventID: serverEventId });
    state.dispatchedConversionEventIds.add(serverEventId);
    if (state.dispatchedConversionEventIds.size > 500) {
      const oldest = state.dispatchedConversionEventIds.values().next().value;
      if (oldest) state.dispatchedConversionEventIds.delete(oldest);
    }
    return { tracked: true, reason: 'tracked', eventId: serverEventId, pixelId };
  } catch {
    return { tracked: false, reason: 'fbq_error', eventId: serverEventId, pixelId };
  }
}

/**
 * Revokes Meta Pixel consent immediately, cancels in-flight async script loads,
 * clears queued stub calls, deletes first-party marketing cookies, and optionally
 * performs a clean document reload if Meta scripts had already loaded in memory.
 */
export function revokeMetaPixel(
  hostname?: string,
  options: { triggerReloadIfLoaded?: boolean } = {}
): { wasLoaded: boolean; reloaded: boolean } {
  const wasLoaded = isMetaPixelLoadedInDocument();
  state.consentGeneration += 1;
  state.lastTrackedCanonicalKey = null;
  state.lastTrackedEventId = null;
  state.pendingRoute = null;

  const win = getWin();
  if (win && typeof win.fbq === 'function') {
    try {
      if (Array.isArray(win.fbq.queue)) {
        win.fbq.queue.length = 0;
      }
      win.fbq('consent', 'revoke');
    } catch {
      // Ignore errors from blocked/stubbed fbq
    }
  }

  const doc = getDoc();
  if (doc && !state.scriptLoaded) {
    try {
      const pendingScript = doc.getElementById(META_PIXEL_SCRIPT_ID);
      if (pendingScript && pendingScript.parentNode) {
        pendingScript.parentNode.removeChild(pendingScript);
      }
    } catch {
      // Ignore DOM cleanup errors
    }
    state.scriptRequested = false;
  }

  const host = hostname || (win?.location?.hostname ?? '');
  if (state.runtime.clearCookies) {
    state.runtime.clearCookies(host);
  } else {
    clearFirstPartyMarketingCookies({ hostname: host });
  }

  let reloaded = false;
  if (options.triggerReloadIfLoaded && state.scriptLoaded) {
    triggerCleanDocumentReload();
    reloaded = true;
  }

  return { wasLoaded, reloaded };
}

function triggerCleanDocumentReload(): void {
  if (state.runtime.reloadDocument) {
    state.runtime.reloadDocument();
    return;
  }
  const win = getWin();
  if (win && win.location && typeof win.location.replace === 'function') {
    try {
      win.location.replace(win.location.href);
    } catch {
      // Fallback
    }
  }
}

/**
 * Configures runtime test hooks (used strictly by isolated unit tests).
 */
export function __configureMetaPixelRuntimeForTests(hooks: MetaPixelRuntimeHooks): void {
  state.runtime = hooks;
}

/**
 * Resets internal Meta Pixel module state (used strictly by isolated unit tests).
 */
export function __resetMetaPixelStateForTests(): void {
  state.scriptRequested = false;
  state.scriptLoaded = false;
  state.scriptBlocked = false;
  state.initializedPixelId = null;
  state.lastTrackedCanonicalKey = null;
  state.lastTrackedEventId = null;
  state.pendingRoute = null;
  state.consentGeneration = 0;
  state.dispatchedConversionEventIds.clear();
  state.runtime = {};
}

/**
 * Exposes read-only internal diagnostics for unit test assertions.
 */
export function __getMetaPixelStateForTests() {
  return {
    scriptRequested: state.scriptRequested,
    scriptLoaded: state.scriptLoaded,
    scriptBlocked: state.scriptBlocked,
    initializedPixelId: state.initializedPixelId,
    lastTrackedCanonicalKey: state.lastTrackedCanonicalKey,
    lastTrackedEventId: state.lastTrackedEventId,
    consentGeneration: state.consentGeneration,
  };
}
