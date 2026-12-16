/**
 * TechDefends Granular Cookie Consent Store + Server Consent Receipt Synchronization
 *
 * Implements strict fail-closed opt-in consent with three independent categories:
 * - Strictly Necessary (always enabled, immutable)
 * - Analytics (disabled by default — governs GA4 / GTM)
 * - Marketing (disabled by default — governs Meta Pixel & Meta Conversions API)
 *
 * Server-verifiable Marketing consent synchronization:
 * - Browser consent state alone is not trusted by the backend.
 * - Explicit Marketing opt-in/withdrawal syncs with same-origin `/api/consent/preferences`,
 *   which issues or revokes a host-only HttpOnly HMAC-signed cookie (`td_marketing_consent_v1`).
 * - Returning visitors verify their server receipt via `GET /api/consent/status` before
 *   any Meta Browser Pixel or CAPI event can fire (fail closed).
 * - Global Privacy Control (GPC) always overrides Marketing and Analytics tracking.
 */

export const CONSENT_STORAGE_KEY = 'td_cookie_consent_v1';
export const CONSENT_SCHEMA_VERSION = 1;

export type ConsentStatus = 'undecided' | 'decided';
export type ConsentSource = 'default' | 'banner' | 'preferences' | 'gpc';
export type ServerConsentSyncStatus = 'unverified' | 'checking' | 'verified';

export interface ConsentPreferences {
  version: number;
  necessary: true;
  analytics: boolean;
  marketing: boolean;
  status: ConsentStatus;
  source: ConsentSource;
  updatedAt: string | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ConsentEnvironment {
  storage?: StorageLike | null;
  navigator?: { globalPrivacyControl?: boolean } | null;
  document?: { cookie: string } | null;
  hostname?: string;
}

type ConsentListener = (prefs: ConsentPreferences) => void;
type ModalListener = () => void;
type ServerSyncListener = (status: ServerConsentSyncStatus) => void;

let memoryFallbackConsent: ConsentPreferences | null = null;
let serverMarketingConsentStatus: ServerConsentSyncStatus = 'unverified';
let serverSyncGeneration = 0;

const consentListeners = new Set<ConsentListener>();
const modalListeners = new Set<ModalListener>();
const serverSyncListeners = new Set<ServerSyncListener>();

function notifyServerSyncListeners(next: ServerConsentSyncStatus): void {
  serverMarketingConsentStatus = next;
  serverSyncListeners.forEach((listener) => {
    try {
      listener(next);
    } catch {
      // Never let a subscriber error break consent synchronization
    }
  });
}

/**
 * Returns true if the browser advertises Global Privacy Control (GPC).
 */
export function isGlobalPrivacyControlEnabled(
  nav?: { globalPrivacyControl?: boolean } | null
): boolean {
  const targetNav =
    nav !== undefined
      ? nav
      : typeof navigator !== 'undefined'
        ? (navigator as Navigator & { globalPrivacyControl?: boolean })
        : null;
  return Boolean(targetNav && targetNav.globalPrivacyControl === true);
}

/**
 * Returns current server-verifiable Marketing consent receipt status.
 * Fails closed (`unverified`) whenever GPC is active.
 */
export function getServerMarketingConsentStatus(): ServerConsentSyncStatus {
  if (isGlobalPrivacyControlEnabled()) {
    return 'unverified';
  }
  return serverMarketingConsentStatus;
}

/**
 * Returns true ONLY when the server has verified/issued an active host-only signed
 * Marketing consent receipt AND Global Privacy Control is not enabled.
 */
export function isServerMarketingConsentVerified(): boolean {
  return getServerMarketingConsentStatus() === 'verified';
}

export function subscribeServerConsentSync(listener: ServerSyncListener): () => void {
  serverSyncListeners.add(listener);
  return () => {
    serverSyncListeners.delete(listener);
  };
}

/**
 * Creates a fresh fail-closed default consent object.
 * If Global Privacy Control (GPC) is enabled, marks status as decided with
 * all optional categories disabled so GPC is never silently overridden.
 */
export function createDefaultConsent(gpcEnabled = false): ConsentPreferences {
  if (gpcEnabled) {
    return {
      version: CONSENT_SCHEMA_VERSION,
      necessary: true,
      analytics: false,
      marketing: false,
      status: 'decided',
      source: 'gpc',
      updatedAt: null,
    };
  }

  return {
    version: CONSENT_SCHEMA_VERSION,
    necessary: true,
    analytics: false,
    marketing: false,
    status: 'undecided',
    source: 'default',
    updatedAt: null,
  };
}

/**
 * Strictly validates a serialized consent payload from storage.
 * Returns null if the JSON is malformed, corrupted, wrong version, or has invalid field types.
 */
export function parseStoredConsent(raw: string | null | undefined): ConsentPreferences | null {
  if (!raw || typeof raw !== 'string') return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    if (record.version !== CONSENT_SCHEMA_VERSION) return null;
    if (record.necessary !== true) return null;
    if (typeof record.analytics !== 'boolean') return null;
    if (typeof record.marketing !== 'boolean') return null;
    if (record.status !== 'decided') return null;

    const validSources: ConsentSource[] = ['banner', 'preferences', 'gpc'];
    const source: ConsentSource = validSources.includes(record.source as ConsentSource)
      ? (record.source as ConsentSource)
      : 'preferences';

    const updatedAt =
      typeof record.updatedAt === 'string' && !Number.isNaN(Date.parse(record.updatedAt))
        ? record.updatedAt
        : null;

    return {
      version: CONSENT_SCHEMA_VERSION,
      necessary: true,
      analytics: record.analytics,
      marketing: record.marketing,
      status: 'decided',
      source,
      updatedAt,
    };
  } catch {
    return null;
  }
}

function getSafeStorage(env?: ConsentEnvironment): StorageLike | null {
  if (env && env.storage !== undefined) {
    return env.storage;
  }
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Reads the active consent preferences safely.
 * Enforces Global Privacy Control (GPC) even when previously stored consent exists.
 * Falls back to memory store or fail-closed defaults when storage is unavailable or corrupted.
 */
export function getConsentPreferences(env?: ConsentEnvironment): ConsentPreferences {
  const gpc = isGlobalPrivacyControlEnabled(env?.navigator);
  if (gpc) {
    const gpcDefault = createDefaultConsent(true);
    memoryFallbackConsent = gpcDefault;
    return gpcDefault;
  }

  const storage = getSafeStorage(env);

  if (storage) {
    try {
      const raw = storage.getItem(CONSENT_STORAGE_KEY);
      if (raw !== null) {
        const parsed = parseStoredConsent(raw);
        if (parsed) {
          memoryFallbackConsent = parsed;
          return parsed;
        }
        // Corrupted value in storage — remove cleanly and fall back to fail-closed default
        try {
          storage.removeItem(CONSENT_STORAGE_KEY);
        } catch {
          // Ignore storage removal errors
        }
      }
    } catch {
      // Storage threw (e.g. SecurityError in private mode) — fall through to memory fallback
    }
  }

  if (memoryFallbackConsent && memoryFallbackConsent.status === 'decided') {
    return memoryFallbackConsent;
  }

  return createDefaultConsent(false);
}

/**
 * Synchronizes the user's explicit consent preference with the same-origin backend
 * (`POST /api/consent/preferences`) to issue or immediately revoke the host-only
 * HttpOnly HMAC-signed Marketing consent receipt.
 */
export async function syncConsentPreferencesWithServer(
  prefs: Pick<ConsentPreferences, 'analytics' | 'marketing' | 'source'>,
  options?: { fetchImpl?: typeof fetch }
): Promise<boolean> {
  const activeFetch = options?.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const gpc = isGlobalPrivacyControlEnabled();
  const gen = ++serverSyncGeneration;

  // Immediately invalidate server verification before network roundtrip on withdrawal or GPC
  if (gpc || prefs.marketing !== true) {
    notifyServerSyncListeners('unverified');
  } else {
    notifyServerSyncListeners('checking');
  }

  if (!activeFetch || typeof window === 'undefined') {
    notifyServerSyncListeners('unverified');
    return false;
  }

  const sourcePayload = prefs.source === 'banner' ? 'banner' : 'preferences';

  try {
    const response = await activeFetch('/api/consent/preferences', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: prefs.marketing !== true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        analytics: Boolean(prefs.analytics && !gpc),
        marketing: Boolean(prefs.marketing && !gpc),
        source: sourcePayload,
      }),
    });

    if (gen !== serverSyncGeneration) {
      return false;
    }

    if (!response.ok) {
      notifyServerSyncListeners('unverified');
      return false;
    }

    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; serverConsentVerified?: boolean; marketing?: boolean; gpcActive?: boolean }
      | null;

    const verified = Boolean(
      !gpc &&
        prefs.marketing === true &&
        data?.ok === true &&
        data?.serverConsentVerified === true &&
        data?.marketing === true &&
        data?.gpcActive !== true
    );

    notifyServerSyncListeners(verified ? 'verified' : 'unverified');
    return verified;
  } catch {
    if (gen === serverSyncGeneration) {
      notifyServerSyncListeners('unverified');
    }
    return false;
  }
}

/**
 * Queries `GET /api/consent/status` on app boot for returning visitors who already saved
 * Marketing consent locally, verifying that a valid host-only HttpOnly server receipt exists.
 * Never auto-mints a receipt from localStorage (fails closed if receipt is missing/expired).
 */
export async function refreshServerConsentStatus(
  options?: { fetchImpl?: typeof fetch }
): Promise<boolean> {
  const activeFetch = options?.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const gpc = isGlobalPrivacyControlEnabled();
  const gen = ++serverSyncGeneration;

  if (gpc) {
    notifyServerSyncListeners('unverified');
    return false;
  }

  if (!activeFetch || typeof window === 'undefined') {
    notifyServerSyncListeners('unverified');
    return false;
  }

  notifyServerSyncListeners('checking');

  try {
    const response = await activeFetch('/api/consent/status', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });

    if (gen !== serverSyncGeneration) {
      return false;
    }

    if (!response.ok) {
      notifyServerSyncListeners('unverified');
      return false;
    }

    const data = (await response.json().catch(() => null)) as
      | { serverConsentVerified?: boolean; marketing?: boolean; gpcActive?: boolean }
      | null;

    const verified = Boolean(
      data?.serverConsentVerified === true &&
        data?.marketing === true &&
        data?.gpcActive !== true
    );
    notifyServerSyncListeners(verified ? 'verified' : 'unverified');
    return verified;
  } catch {
    if (gen === serverSyncGeneration) {
      notifyServerSyncListeners('unverified');
    }
    return false;
  }
}

/**
 * Persists explicit user consent preferences and notifies all listeners.
 * Never silently overrides an active Global Privacy Control (GPC) browser signal.
 */
export function saveConsentPreferences(
  input: { analytics: boolean; marketing: boolean; source?: 'banner' | 'preferences' },
  env?: ConsentEnvironment
): ConsentPreferences {
  const gpc = isGlobalPrivacyControlEnabled(env?.navigator);
  const next: ConsentPreferences = gpc
    ? createDefaultConsent(true)
    : {
        version: CONSENT_SCHEMA_VERSION,
        necessary: true,
        analytics: Boolean(input.analytics),
        marketing: Boolean(input.marketing),
        status: 'decided',
        source: input.source || 'preferences',
        updatedAt: new Date().toISOString(),
      };

  memoryFallbackConsent = next;

  // Immediately clear server verification state on withdrawal/GPC so no Meta event can fire
  if (gpc || !next.marketing) {
    serverSyncGeneration += 1;
    notifyServerSyncListeners('unverified');
  }

  const storage = getSafeStorage(env);
  if (storage && !gpc) {
    try {
      storage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Retain in-memory fallback if storage is blocked or full
    }
  }

  consentListeners.forEach((listener) => {
    try {
      listener(next);
    } catch {
      // Never let a subscriber error break consent state updates
    }
  });

  return next;
}

export function acceptAllConsent(env?: ConsentEnvironment): ConsentPreferences {
  return saveConsentPreferences({ analytics: true, marketing: true, source: 'banner' }, env);
}

export function rejectAllConsent(env?: ConsentEnvironment): ConsentPreferences {
  return saveConsentPreferences({ analytics: false, marketing: false, source: 'banner' }, env);
}

export function saveCustomConsent(
  choices: { analytics: boolean; marketing: boolean },
  env?: ConsentEnvironment
): ConsentPreferences {
  return saveConsentPreferences(
    { analytics: choices.analytics, marketing: choices.marketing, source: 'preferences' },
    env
  );
}

/**
 * Subscribes to consent preference changes. Returns an unsubscribe function.
 */
export function subscribeConsent(listener: ConsentListener): () => void {
  consentListeners.add(listener);
  return () => {
    consentListeners.delete(listener);
  };
}

/**
 * Opens the Cookie Preferences customization modal from anywhere (e.g. Footer or Privacy Policy).
 */
export function openCookiePreferences(): void {
  modalListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function subscribeCookiePreferencesModal(listener: ModalListener): () => void {
  modalListeners.add(listener);
  return () => {
    modalListeners.delete(listener);
  };
}

/**
 * Attempts to expire applicable first-party cookies on the current host and apex domain.
 * Note: Third-party cookies set on external domains (e.g. .facebook.com) cannot be cleared by JS.
 */
export function clearFirstPartyCookies(
  cookieNames: string[],
  env?: { document?: { cookie: string } | null; hostname?: string }
): string[] {
  const doc = env?.document !== undefined ? env.document : typeof document !== 'undefined' ? document : null;
  if (!doc) return [];

  const host =
    env?.hostname !== undefined
      ? env.hostname
      : typeof window !== 'undefined'
        ? window.location.hostname
        : '';

  const normalizedHost = host.trim().toLowerCase().replace(/\.$/, '');
  const domainCandidates: Array<string | null> = [null];
  if (normalizedHost && normalizedHost !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(normalizedHost)) {
    domainCandidates.push(normalizedHost);
    const parts = normalizedHost.split('.');
    if (parts.length >= 2) {
      domainCandidates.push(`.${parts.slice(-2).join('.')}`);
    }
  }

  const cleared: string[] = [];

  for (const name of cookieNames) {
    const safeName = name.trim();
    if (!safeName) continue;
    for (const domain of domainCandidates) {
      const domainAttr = domain ? `; domain=${domain}` : '';
      try {
        doc.cookie = `${safeName}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; path=/${domainAttr}; SameSite=Lax`;
      } catch {
        // Ignore cookie write restrictions
      }
    }
    cleared.push(safeName);
  }

  return cleared;
}

/**
 * Clears known first-party Meta Pixel marketing cookies (_fbp, _fbc, fr).
 */
export function clearFirstPartyMarketingCookies(env?: {
  document?: { cookie: string } | null;
  hostname?: string;
}): string[] {
  return clearFirstPartyCookies(['_fbp', '_fbc', 'fr'], env);
}

/**
 * Clears known first-party Google Analytics cookies (_ga, _gid, _gat, and dynamic _ga_* cookies).
 */
export function clearFirstPartyAnalyticsCookies(env?: {
  document?: { cookie: string } | null;
  hostname?: string;
}): string[] {
  const doc = env?.document !== undefined ? env.document : typeof document !== 'undefined' ? document : null;
  const dynamicGaCookies: string[] = [];

  if (doc && typeof doc.cookie === 'string') {
    doc.cookie.split(';').forEach((pair) => {
      const name = pair.split('=')[0]?.trim();
      if (name && (name === '_ga' || name.startsWith('_ga_') || name === '_gid' || name.startsWith('_gat'))) {
        dynamicGaCookies.push(name);
      }
    });
  }

  const names = Array.from(new Set(['_ga', '_gid', '_gat', ...dynamicGaCookies]));
  return clearFirstPartyCookies(names, env);
}

/**
 * Test helper: sets server consent verification status explicitly.
 */
export function __setServerMarketingConsentVerifiedForTests(verified: boolean): void {
  serverMarketingConsentStatus = verified ? 'verified' : 'unverified';
}

/**
 * Resets in-memory consent cache (for isolated automated tests).
 */
export function __resetConsentMemoryForTests(): void {
  memoryFallbackConsent = null;
  serverMarketingConsentStatus = 'unverified';
  serverSyncGeneration = 0;
}
