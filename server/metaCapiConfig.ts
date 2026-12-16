/**
 * TechDefends Meta Conversions API (CAPI) — Central Server Configuration & Routing
 *
 * Single source of truth for:
 * - Pinned Meta Graph API version
 * - Shared System User token (`META_CAPI_TOKEN`) and Dataset IDs from existing `.env`
 * - Strict server-side hostname-to-Dataset isolation (Services vs. Academy)
 * - Canonical approved route allowlists (including Task 1 Internship & Task 2 PHP2Shell landing pages)
 * - Trusted proxy hops configuration
 *
 * SECURITY: Never expose this module or any secret values to client bundles.
 */

export type MetaBusinessSite = 'services' | 'academy';
export type MetaApprovedEventName = 'PageView' | 'Contact' | 'Lead' | 'SubmitApplication';
export type MetaContactChannel = 'phone' | 'email' | 'whatsapp';

/**
 * Pinned supported Meta Graph API version (verified active through July 29, 2028).
 * Centrally configurable via META_GRAPH_API_VERSION without scattering version strings.
 */
export const DEFAULT_META_GRAPH_API_VERSION = 'v25.0';

export const DEFAULT_SERVICES_DATASET_ID = '2175467999811760';
export const DEFAULT_ACADEMY_DATASET_ID = '1624096726151919';

const PLACEHOLDER_TOKENS = new Set([
  '',
  'SET_DIRECTLY_ON_SERVER',
  'GENERATE_SECURELY_ON_SERVER_IF_REQUIRED',
  'YOUR_META_CAPI_TOKEN',
  'CHANGEME',
]);

export interface MetaCapiRuntimeConfig {
  graphApiVersion: string;
  accessToken: string | null;
  tokenConfigured: boolean;
  servicesDatasetId: string;
  academyDatasetId: string;
  testMode: boolean;
  servicesTestEventCode: string | null;
  academyTestEventCode: string | null;
  trustProxyHops: number;
}

export interface ResolvedServerSite {
  site: MetaBusinessSite;
  canonicalHost: string;
  datasetId: string;
  isScannerLandingHost: boolean;
}

function cleanEnvValue(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlaceholderValue(value: string): boolean {
  return !value || PLACEHOLDER_TOKENS.has(value);
}

function parseDatasetId(raw: string | undefined, fallback: string): string {
  const cleaned = cleanEnvValue(raw);
  if (/^\d{8,24}$/.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

function parseGraphApiVersion(raw: string | undefined): string {
  const cleaned = cleanEnvValue(raw);
  if (/^v\d{2,3}\.\d+$/.test(cleaned)) {
    return cleaned;
  }
  return DEFAULT_META_GRAPH_API_VERSION;
}

function parseTrustProxyHops(raw: string | undefined, nodeEnv: string | undefined): number {
  const cleaned = cleanEnvValue(raw);
  if (cleaned !== '') {
    const parsed = Number.parseInt(cleaned, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5) {
      return parsed;
    }
  }
  // Behind AWS EC2 Nginx reverse proxy in production (1 hop); direct in local dev (0 hops)
  return nodeEnv === 'production' ? 1 : 0;
}

/**
 * Loads sanitized Meta CAPI runtime configuration from process.env (populated from existing `.env`).
 */
export function loadMetaCapiConfig(env: NodeJS.ProcessEnv = process.env): MetaCapiRuntimeConfig {
  const rawToken = cleanEnvValue(env.META_CAPI_TOKEN);
  const tokenConfigured = !isPlaceholderValue(rawToken);
  const testMode = cleanEnvValue(env.META_CAPI_TEST_MODE).toLowerCase() === 'true';

  const servicesTestCodeRaw = cleanEnvValue(env.META_SERVICES_TEST_EVENT_CODE);
  const academyTestCodeRaw = cleanEnvValue(env.META_ACADEMY_TEST_EVENT_CODE);

  return {
    graphApiVersion: parseGraphApiVersion(env.META_GRAPH_API_VERSION),
    accessToken: tokenConfigured ? rawToken : null,
    tokenConfigured,
    servicesDatasetId: parseDatasetId(env.META_SERVICES_DATASET_ID, DEFAULT_SERVICES_DATASET_ID),
    academyDatasetId: parseDatasetId(env.META_ACADEMY_DATASET_ID, DEFAULT_ACADEMY_DATASET_ID),
    testMode,
    servicesTestEventCode: testMode && /^[A-Z0-9_-]{3,40}$/i.test(servicesTestCodeRaw) ? servicesTestCodeRaw : null,
    academyTestEventCode: testMode && /^[A-Z0-9_-]{3,40}$/i.test(academyTestCodeRaw) ? academyTestCodeRaw : null,
    trustProxyHops: parseTrustProxyHops(env.TRUST_PROXY_HOPS, env.NODE_ENV),
  };
}

/**
 * Normalizes a request Host header value (lowercase, trim, strip optional port & trailing root dot).
 * Rejects multi-host headers, whitespace, or invalid characters.
 */
export function normalizeServerHostname(rawHost: string | undefined | null): string {
  if (!rawHost || typeof rawHost !== 'string') return '';
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.includes(',') || /\s/.test(trimmed)) return '';

  // Reject IPv6 brackets or malformed host headers with path/query characters
  if (/[/?#@\\]/.test(trimmed)) return '';

  let host = trimmed;
  const colonIdx = host.indexOf(':');
  if (colonIdx !== -1) {
    const portPart = host.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portPart)) return '';
    host = host.slice(0, colonIdx);
  }

  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }

  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return '';
  return host;
}

/**
 * Normalizes and strictly validates a canonical route pathname (no query strings, fragments,
 * traversal segments, or control characters).
 */
export function normalizeServerPathname(rawPathname: string | undefined | null): string | null {
  if (typeof rawPathname !== 'string') return null;
  const trimmed = rawPathname.trim();
  if (!trimmed || trimmed.length > 200) return null;
  if (!trimmed.startsWith('/')) return null;
  if (/[?#\\]/.test(trimmed) || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('//')) return null;

  let normalized = trimmed.toLowerCase();
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

const SERVICES_HOSTNAMES = new Set(['techdefends.com', 'www.techdefends.com']);
const ACADEMY_HOSTNAMES = new Set(['academy.techdefends.com']);
const SCANNER_LANDING_HOSTNAMES = new Set(['php2shell.techdefends.com']);

/**
 * Strict server-side allowlist mapping validated request hostname to business site & Dataset ID.
 * Fails closed (returns null) for localhost, preview, staging, and any unrecognized host.
 */
export function resolveServerSiteForHost(
  rawHost: string | undefined | null,
  config: MetaCapiRuntimeConfig = loadMetaCapiConfig()
): ResolvedServerSite | null {
  const host = normalizeServerHostname(rawHost);
  if (!host) return null;

  if (SERVICES_HOSTNAMES.has(host)) {
    return {
      site: 'services',
      canonicalHost: host,
      datasetId: config.servicesDatasetId,
      isScannerLandingHost: false,
    };
  }

  if (SCANNER_LANDING_HOSTNAMES.has(host)) {
    return {
      site: 'services',
      canonicalHost: host,
      datasetId: config.servicesDatasetId,
      isScannerLandingHost: true,
    };
  }

  if (ACADEMY_HOSTNAMES.has(host)) {
    return {
      site: 'academy',
      canonicalHost: host,
      datasetId: config.academyDatasetId,
      isScannerLandingHost: false,
    };
  }

  return null;
}

const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,119}$/;

function isApprovedServicesStandardPath(path: string): boolean {
  if (
    path === '/' ||
    path === '/about' ||
    path === '/contact' ||
    path === '/careers' ||
    path === '/case-studies' ||
    path === '/resources' ||
    path === '/privacy-policy'
  ) {
    return true;
  }

  const prefixes = ['/services/', '/industries/', '/case-studies/', '/resources/'];
  for (const prefix of prefixes) {
    if (path.startsWith(prefix)) {
      const slug = path.slice(prefix.length);
      return SAFE_SLUG_PATTERN.test(slug);
    }
  }

  return false;
}

function isApprovedAcademyStandardPath(path: string): boolean {
  if (
    path === '/' ||
    path === '/trainings' ||
    path === '/courses' ||
    path === '/contact' ||
    path === '/about' ||
    path === '/privacy-policy'
  ) {
    return true;
  }

  if (path.startsWith('/courses/')) {
    const slug = path.slice('/courses/'.length);
    return SAFE_SLUG_PATTERN.test(slug);
  }

  return false;
}

/**
 * Validates whether a canonical pathname is approved for the given resolved site and Meta event.
 *
 * Enforces:
 * - Task 1: academy.techdefends.com/trainings/internship -> PageView & SubmitApplication only
 * - Task 2: techdefends.com/security-check, www.techdefends.com/security-check,
 *           and php2shell.techdefends.com/ -> Services PageView only (zero scan subpaths/APIs/Contact/Lead)
 * - Strict Services vs. Academy route isolation
 */
export function isApprovedRouteForServerEvent(
  resolved: ResolvedServerSite,
  canonicalPath: string,
  eventName: MetaApprovedEventName
): boolean {
  // Always block API routes, scanner subpaths, internship subpaths, and admin/auth routes
  if (
    canonicalPath.startsWith('/api') ||
    canonicalPath.startsWith('/security-check/') ||
    canonicalPath === '/php2shell' ||
    canonicalPath.startsWith('/php2shell/') ||
    canonicalPath.startsWith('/trainings/internship/') ||
    canonicalPath === '/internship' ||
    canonicalPath.startsWith('/internship/')
  ) {
    return false;
  }

  // Task 2: php2shell.techdefends.com -> exact root landing page '/' PageView ONLY
  if (resolved.isScannerLandingHost) {
    return eventName === 'PageView' && canonicalPath === '/';
  }

  if (resolved.site === 'services') {
    // Task 2: techdefends.com/security-check & www.techdefends.com/security-check -> PageView ONLY
    if (canonicalPath === '/security-check') {
      return eventName === 'PageView';
    }

    if (eventName === 'SubmitApplication') {
      // SubmitApplication is strictly Academy Internship only
      return false;
    }

    if (eventName === 'Lead') {
      return canonicalPath === '/contact' || isApprovedServicesStandardPath(canonicalPath);
    }

    return isApprovedServicesStandardPath(canonicalPath);
  }

  // Academy site (academy.techdefends.com)
  if (canonicalPath === '/trainings/internship') {
    // Task 1: exact internship route permits PageView and backend-confirmed SubmitApplication only
    return eventName === 'PageView' || eventName === 'SubmitApplication';
  }

  if (eventName === 'SubmitApplication') {
    return false;
  }

  if (eventName === 'Lead') {
    return (
      canonicalPath === '/contact' ||
      canonicalPath === '/trainings' ||
      canonicalPath === '/courses' ||
      canonicalPath === '/' ||
      isApprovedAcademyStandardPath(canonicalPath)
    );
  }

  return isApprovedAcademyStandardPath(canonicalPath);
}

/**
 * Constructs a strictly sanitized canonical HTTPS event_source_url from validated server-side host & path.
 * Never includes query parameters, hash fragments, scan targets, or untrusted client URLs.
 */
export function buildSanitizedEventSourceUrl(canonicalHost: string, canonicalPath: string): string {
  const safePath = canonicalPath === '/' ? '/' : canonicalPath;
  return `https://${canonicalHost}${safePath}`;
}

export function getTestEventCodeForSite(
  site: MetaBusinessSite,
  config: MetaCapiRuntimeConfig
): string | null {
  if (!config.testMode) return null;
  return site === 'services' ? config.servicesTestEventCode : config.academyTestEventCode;
}
