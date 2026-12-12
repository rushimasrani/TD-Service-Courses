/**
 * TechDefends Analytics Controller (GA4 / GTM)
 *
 * Preserves existing approved GA4/GTM event names and payloads while gating
 * script injection and event dispatch behind explicit Analytics opt-in consent.
 *
 * Analytics consent is strictly independent of Marketing consent (Meta Pixel).
 * Optional analytics scripts are never loaded or triggered on PHP2Shell scanner routes
 * or before explicit Analytics consent is granted.
 */

import {
  ConsentPreferences,
  clearFirstPartyAnalyticsCookies,
  getConsentPreferences,
  isGlobalPrivacyControlEnabled,
} from './consent';
import { isScannerContext, isSensitiveTrackingContext } from './metaPixel';

const GA_SCRIPT_ID = 'td-ga4-script';
const GTM_SCRIPT_ID = 'td-gtm-script';

let gaScriptLoaded = false;
let gtmScriptLoaded = false;
let consentDefaultInitialized = false;
let analyticsGeneration = 0;

function getConfiguredId(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('%VITE_') || trimmed === 'undefined') {
    return null;
  }
  return trimmed;
}

export function getAnalyticsConfigIds(): { gaMeasurementId: string | null; gtmId: string | null } {
  const viteGa =
    typeof import.meta !== 'undefined'
      ? (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_GA_MEASUREMENT_ID
      : undefined;
  const viteGtm =
    typeof import.meta !== 'undefined'
      ? (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_GTM_ID
      : undefined;

  const nodeGa = typeof process !== 'undefined' ? process.env?.VITE_GA_MEASUREMENT_ID : undefined;
  const nodeGtm = typeof process !== 'undefined' ? process.env?.VITE_GTM_ID : undefined;

  return {
    gaMeasurementId: getConfiguredId(viteGa || nodeGa),
    gtmId: getConfiguredId(viteGtm || nodeGtm),
  };
}

export interface AnalyticsLocationContext {
  hostname: string;
  pathname: string;
  search?: string;
  hash?: string;
  referrer?: string;
}

/**
 * Returns true if optional Analytics tracking is currently permitted.
 * Strictly enforces Analytics consent, GPC, scanner exclusion, and sensitive URL/referrer guards.
 */
export function isAnalyticsTrackingAllowed(
  consentOverride?: ConsentPreferences,
  locationOverride?: AnalyticsLocationContext
): boolean {
  if (isGlobalPrivacyControlEnabled()) {
    return false;
  }

  const consent = consentOverride || getConsentPreferences();
  if (!consent || consent.status !== 'decided' || consent.analytics !== true) {
    return false;
  }

  const host =
    locationOverride?.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : '');
  const path =
    locationOverride?.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
  const search =
    locationOverride?.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const hash =
    locationOverride?.hash ?? (typeof window !== 'undefined' ? window.location.hash : '');
  const referrer =
    locationOverride?.referrer ?? (typeof document !== 'undefined' ? document.referrer : '');

  if (isScannerContext(host, path, search)) {
    return false;
  }

  if (isSensitiveTrackingContext({ hostname: host, pathname: path, search, hash, referrer })) {
    return false;
  }

  return true;
}

export function isAnalyticsLoadedInDocument(): boolean {
  return gaScriptLoaded || gtmScriptLoaded;
}

/**
 * Synchronizes GA4 / GTM script loading and Google Consent Mode v2 state with the user's Analytics preference.
 * Never loads scripts before Analytics consent is granted, never on scanner/sensitive routes,
 * and always keeps ad_storage / ad_user_data / ad_personalization denied unless Marketing consent is granted.
 */
export function syncAnalyticsConsent(
  consent: ConsentPreferences,
  locationCtx?: AnalyticsLocationContext
): { active: boolean; gaLoaded: boolean; gtmLoaded: boolean } {
  const allowed = isAnalyticsTrackingAllowed(consent, locationCtx);
  const { gaMeasurementId, gtmId } = getAnalyticsConfigIds();

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { active: allowed, gaLoaded: false, gtmLoaded: false };
  }

  const win = window as unknown as Record<string, unknown> & {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  };

  if (!allowed) {
    analyticsGeneration += 1;
    if (gaMeasurementId) {
      win[`ga-disable-${gaMeasurementId}`] = true;
    }
    if (typeof win.gtag === 'function') {
      try {
        win.gtag('consent', 'update', {
          analytics_storage: 'denied',
          ad_storage: 'denied',
          ad_user_data: 'denied',
          ad_personalization: 'denied',
          personalization_storage: 'denied',
        });
      } catch {
        // Ignore
      }
    }
    if (gaScriptLoaded || gtmScriptLoaded) {
      clearFirstPartyAnalyticsCookies({ hostname: locationCtx?.hostname || window.location.hostname });
    }
    return { active: false, gaLoaded: gaScriptLoaded, gtmLoaded: gtmScriptLoaded };
  }

  const currentGen = analyticsGeneration;

  // Ensure dataLayer & standard arguments-based gtag helper exist only once Analytics consent is granted
  if (!Array.isArray(win.dataLayer)) {
    win.dataLayer = [];
  }
  if (typeof win.gtag !== 'function') {
    win.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      win.dataLayer?.push(arguments);
    };
  }

  // Establish fail-closed Google Consent Mode v2 defaults before any update or GTM/GA4 script load
  if (!consentDefaultInitialized) {
    win.gtag('consent', 'default', {
      analytics_storage: 'denied',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      personalization_storage: 'denied',
      functionality_storage: 'granted',
      security_storage: 'granted',
    });
    consentDefaultInitialized = true;
  }

  // Keep Analytics and Marketing consent strictly independent in Google Consent Mode v2
  const marketingGranted = consent.marketing === true;
  win.gtag('consent', 'update', {
    analytics_storage: 'granted',
    ad_storage: marketingGranted ? 'granted' : 'denied',
    ad_user_data: marketingGranted ? 'granted' : 'denied',
    ad_personalization: marketingGranted ? 'granted' : 'denied',
    personalization_storage: marketingGranted ? 'granted' : 'denied',
  });

  // Expose explicit consent flags for GTM trigger/exception rules
  win.dataLayer.push({
    event: 'td_consent_update',
    td_analytics_consent: true,
    td_marketing_consent: marketingGranted,
  });

  if (gaMeasurementId) {
    win[`ga-disable-${gaMeasurementId}`] = false;
    if (!gaScriptLoaded && !document.getElementById(GA_SCRIPT_ID)) {
      try {
        const gaScript = document.createElement('script');
        gaScript.id = GA_SCRIPT_ID;
        gaScript.async = true;
        gaScript.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaMeasurementId)}`;
        gaScript.onload = () => {
          if (currentGen !== analyticsGeneration) return;
          gaScriptLoaded = true;
        };
        document.head.appendChild(gaScript);
        win.gtag('js', new Date());
        win.gtag('config', gaMeasurementId);
        gaScriptLoaded = true;
      } catch {
        // Fail silently if script blocked
      }
    }
  }

  if (gtmId && !gtmScriptLoaded && !document.getElementById(GTM_SCRIPT_ID)) {
    try {
      win.dataLayer.push({ 'gtm.start': new Date().getTime(), event: 'gtm.js' });
      const gtmScript = document.createElement('script');
      gtmScript.id = GTM_SCRIPT_ID;
      gtmScript.async = true;
      gtmScript.src = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(gtmId)}`;
      gtmScript.onload = () => {
        if (currentGen !== analyticsGeneration) return;
        gtmScriptLoaded = true;
      };
      document.head.appendChild(gtmScript);
      gtmScriptLoaded = true;
    } catch {
      // Fail silently if script blocked
    }
  }

  return { active: true, gaLoaded: gaScriptLoaded, gtmLoaded: gtmScriptLoaded };
}

/**
 * Tracks approved business analytics events (GA4 / GTM) ONLY when Analytics consent is granted
 * and the user is not on an excluded scanner or sensitive route.
 */
export const trackEvent = (
  eventName: string,
  eventParams: Record<string, unknown> = {},
  options?: {
    consentOverride?: ConsentPreferences;
    locationOverride?: AnalyticsLocationContext;
  }
): boolean => {
  if (!isAnalyticsTrackingAllowed(options?.consentOverride, options?.locationOverride)) {
    return false;
  }

  let dispatched = false;
  const win =
    typeof window !== 'undefined'
      ? (window as unknown as { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void })
      : null;

  // Push to dataLayer for GTM
  if (win && Array.isArray(win.dataLayer)) {
    try {
      win.dataLayer.push({
        event: eventName,
        ...eventParams,
      });
      dispatched = true;
    } catch {
      // Ignore
    }
  }

  // Also push directly to gtag if available (for standard GA4 implementation)
  if (win && typeof win.gtag === 'function') {
    try {
      win.gtag('event', eventName, eventParams);
      dispatched = true;
    } catch {
      // Ignore
    }
  }

  return dispatched;
};

export function __resetAnalyticsStateForTests(): void {
  gaScriptLoaded = false;
  gtmScriptLoaded = false;
  consentDefaultInitialized = false;
  analyticsGeneration = 0;
}
