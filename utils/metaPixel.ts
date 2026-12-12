/**
 * TechDefends Meta Pixel Controller (PageView-Only, Opt-In, Fail-Closed)
 *
 * Hostname Allowlist:
 * - techdefends.com           -> 2175467999811760
 * - www.techdefends.com       -> 2175467999811760
 * - academy.techdefends.com   -> 1624096726151919
 * - php2shell.techdefends.com -> Disabled (null)
 * - localhost / preview / all other hostnames -> Disabled (null)
 *
 * Enforces:
 * - Strict own-property allowlist lookup (fail-closed)
 * - Complete exclusion of PHP2Shell scanner routes and dev simulation parameters
 * - Explicit Marketing opt-in consent gate before script injection or fbq calls
 * - Single Pixel initialization per document (never initializes multiple Pixels)
 * - Zero Advanced Matching, autoConfig disabled, trackSingle PageView-only dispatch
 * - Sensitive URL, query parameter, fragment, and referrer blocking
 * - Monotonic generation guard against async script-load consent races
 */

import {
  ConsentPreferences,
  clearFirstPartyMarketingCookies,
  getConsentPreferences,
  isGlobalPrivacyControlEnabled,
} from './consent';

export const META_PIXEL_SCRIPT_ID = 'td-meta-pixel-script';
export const META_PIXEL_SCRIPT_URL = 'https://connect.facebook.net/en_US/fbevents.js';

export const PRODUCTION_PIXEL_ALLOWLIST: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    'techdefends.com': '2175467999811760',
    'www.techdefends.com': '2175467999811760',
    'academy.techdefends.com': '1624096726151919',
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
    | 'missing_marketing_consent';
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
}

interface PendingMetaRoute {
  canonicalKey: string;
  pixelId: string;
  generation: number;
  consentOverride?: ConsentPreferences;
}

interface MetaPixelInternalState {
  scriptRequested: boolean;
  scriptLoaded: boolean;
  scriptBlocked: boolean;
  initializedPixelId: string | null;
  lastTrackedCanonicalKey: string | null;
  pendingRoute: PendingMetaRoute | null;
  consentGeneration: number;
  runtime: MetaPixelRuntimeHooks;
}

const state: MetaPixelInternalState = {
  scriptRequested: false,
  scriptLoaded: false,
  scriptBlocked: false,
  initializedPixelId: null,
  lastTrackedCanonicalKey: null,
  pendingRoute: null,
  consentGeneration: 0,
  runtime: {},
};

/**
 * Normalizes a hostname safely (trim, lowercase, strip trailing dot and optional port).
 */
export function normalizeHostname(hostname: string | null | undefined): string {
  if (!hostname || typeof hostname !== 'string') return '';
  let normalized = hostname.trim().toLowerCase();
  if (!normalized) return '';
  // Strip optional port suffix if passed
  const colonIdx = normalized.indexOf(':');
  if (colonIdx !== -1 && !normalized.startsWith('[')) {
    normalized = normalized.slice(0, colonIdx);
  }
  // Strip trailing DNS root dot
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
    return true; // Fail closed on unparseable search strings
  }
  return false;
}

/**
 * Determines whether the current host/path/search represents a PHP2Shell scanner context.
 * Scanner exclusions always take precedence over hostname eligibility and user consent.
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
 * Checks whether a route path is sensitive (e.g. internship applications containing student PII).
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
    return true; // Fail closed on malformed query string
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
    // Non-URL referrer string — check raw patterns defensively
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
 * Strict, fail-closed Pixel ID resolver using safe own-property lookup.
 * Returns null for php2shell, localhost, AI Studio preview, staging, simulation params,
 * and every non-allowlisted hostname.
 */
export function getMetaPixelIdForHost(
  hostname: string,
  search = ''
): string | null {
  if (hasDevSimulationParam(search)) {
    return null;
  }

  const normalized = normalizeHostname(hostname);
  if (!normalized) return null;

  if (Object.prototype.hasOwnProperty.call(PRODUCTION_PIXEL_ALLOWLIST, normalized)) {
    return PRODUCTION_PIXEL_ALLOWLIST[normalized];
  }

  return null;
}

/**
 * Evaluates full eligibility for Meta Pixel initialization and PageView dispatch.
 */
export function evaluateMetaPixelEligibility(
  ctx: MetaPixelContext,
  consent: ConsentPreferences
): RouteEligibilityResult {
  if (isScannerContext(ctx.hostname, ctx.pathname, ctx.search || '')) {
    return { eligible: false, pixelId: null, reason: 'scanner_excluded' };
  }

  if (hasDevSimulationParam(ctx.search)) {
    return { eligible: false, pixelId: null, reason: 'simulation_param_active' };
  }

  const pixelId = getMetaPixelIdForHost(ctx.hostname, ctx.search);
  if (!pixelId) {
    return { eligible: false, pixelId: null, reason: 'hostname_not_allowed' };
  }

  if (isSensitiveRoutePath(ctx.pathname)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_route' };
  }

  if (hasSensitiveQueryParams(ctx.search)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_query_param' };
  }

  if (hasSensitiveHashFragment(ctx.hash)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_hash_fragment' };
  }

  if (isSensitiveReferrer(ctx.referrer)) {
    return { eligible: false, pixelId: null, reason: 'sensitive_referrer' };
  }

  if (isGlobalPrivacyControlEnabled()) {
    return { eligible: false, pixelId, reason: 'gpc_enabled' };
  }

  if (!consent || consent.status !== 'decided' || consent.marketing !== true) {
    return { eligible: false, pixelId, reason: 'missing_marketing_consent' };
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
 * Installs the standard Meta Pixel fbq command queue stub safely (idempotent).
 * Sets Meta's documented `fbq.disablePushState = true` BEFORE fbevents.js loads so
 * Meta's implicit History API (pushState/replaceState) hook never fires automatic
 * PageViews alongside our centralized React Router tracker.
 */
function ensureFbqStub(win: Window & { fbq?: FbqFunction; _fbq?: FbqFunction }): FbqFunction {
  if (typeof win.fbq === 'function') {
    win.fbq.disablePushState = true;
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
    // Script already in flight; do not inject a duplicate <script> element
    return;
  }

  state.scriptRequested = true;
  state.scriptBlocked = false;

  const handleLoad = () => {
    state.scriptLoaded = true;
    // Guard against consent withdrawal or scanner navigation during async script load
    if (generation !== state.consentGeneration) {
      const win = getWin();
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
    // Strictly prevent initializing a second Pixel ID on the same document
    return state.initializedPixelId === pixelId;
  }

  const fbq = ensureFbqStub(win);

  try {
    // Keep Meta's implicit History API auto-tracking disabled on SPA route changes
    fbq.disablePushState = true;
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
 * - Strictly enforces hostname allowlist, scanner exclusion, sensitive URL/referrer guards,
 *   and Marketing opt-in consent.
 * - Never replays prior pre-consent routes.
 * - Deduplicates unchanged locations and React StrictMode double effects.
 * - Dispatches Pixel-specific `trackSingle(pixelId, 'PageView')` only.
 */
export function syncAndTrackMetaPageView(
  ctx: MetaPixelContext,
  consentOverride?: ConsentPreferences
): { tracked: boolean; reason: string; reloadedForIsolation?: boolean } {
  const consent = consentOverride || getConsentPreferences();

  // Scanner boundary enforcement: if a previously tracked session enters a scanner route,
  // revoke immediately and force a clean document reload to evict any loaded Meta script.
  if (isScannerContext(ctx.hostname, ctx.pathname, ctx.search || '')) {
    const wasLoaded = isMetaPixelLoadedInDocument();
    revokeMetaPixel(ctx.hostname, { triggerReloadIfLoaded: false });
    if (wasLoaded) {
      triggerCleanDocumentReload();
      return { tracked: false, reason: 'scanner_boundary_reloaded', reloadedForIsolation: true };
    }
    return { tracked: false, reason: 'scanner_excluded' };
  }

  const eligibility = evaluateMetaPixelEligibility(ctx, consent);
  if (!eligibility.eligible || !eligibility.pixelId) {
    // Leaving an eligible route for a sensitive route clears the last canonical key and
    // cancels any pending async PageView so sensitive transitions never fire.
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

  const flushPendingOrCurrent = (route: PendingMetaRoute) => {
    // Re-verify generation & consent in case state changed asynchronously
    if (route.generation !== state.consentGeneration) return;
    if (!route.consentOverride) {
      const latest = getConsentPreferences();
      if (latest.status !== 'decided' || latest.marketing !== true) return;
    }
    if (state.lastTrackedCanonicalKey === route.canonicalKey) return;

    const activeWin = getWin();
    if (!activeWin) return;
    if (!ensurePixelInitialized(activeWin, route.pixelId)) return;

    try {
      activeWin.fbq?.('trackSingle', route.pixelId, 'PageView');
      state.lastTrackedCanonicalKey = route.canonicalKey;
    } catch {
      // Never throw into React render/effect lifecycle
    }
  };

  const targetRoute: PendingMetaRoute = {
    canonicalKey,
    pixelId,
    generation: currentGeneration,
    consentOverride,
  };

  if (state.scriptLoaded) {
    state.pendingRoute = null;
    flushPendingOrCurrent(targetRoute);
    return { tracked: true, reason: 'tracked' };
  }

  // Record latest eligible route while fbevents.js is loading asynchronously
  state.pendingRoute = targetRoute;
  ensureFbqStub(win);
  loadMetaPixelScript(currentGeneration, () => {
    const pending = state.pendingRoute;
    state.pendingRoute = null;
    if (pending) {
      flushPendingOrCurrent(pending);
    }
  });

  return { tracked: state.scriptLoaded, reason: state.scriptLoaded ? 'tracked' : 'script_loading' };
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
  state.pendingRoute = null;

  const win = getWin();
  if (win && typeof win.fbq === 'function') {
    try {
      // Clear any unsent queued commands if script had not finished executing yet
      if (Array.isArray(win.fbq.queue)) {
        win.fbq.queue.length = 0;
      }
      win.fbq('consent', 'revoke');
    } catch {
      // Ignore errors from blocked/stubbed fbq
    }
  }

  // Remove any pending script element if not yet loaded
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
  state.pendingRoute = null;
  state.consentGeneration = 0;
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
    consentGeneration: state.consentGeneration,
  };
}
