/**
 * Automated Verification Suite — TechDefends Meta Pixel, Granular Consent,
 * Task 1 (Academy Internship), Task 2 (PHP2Shell Landing PageView),
 * and Task 3 (Browser EventID / Contact / Confirmed Conversion Deduplication)
 *
 * Strictly isolated: uses mocked window, document, localStorage, script loader, fbq, and CAPI mirror.
 * Makes ZERO live network calls to Meta or Google servers.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  CONSENT_STORAGE_KEY,
  CONSENT_SCHEMA_VERSION,
  StorageLike,
  __resetConsentMemoryForTests,
  acceptAllConsent,
  getConsentPreferences,
  parseStoredConsent,
  rejectAllConsent,
  saveCustomConsent,
} from './utils/consent';
import {
  ACADEMY_META_PIXEL_ID,
  FbqFunction,
  META_PIXEL_SCRIPT_ID,
  META_PIXEL_SCRIPT_URL,
  MetaCapiMirrorRequest,
  SERVICES_META_PIXEL_ID,
  __configureMetaPixelRuntimeForTests,
  __getMetaPixelStateForTests,
  __resetMetaPixelStateForTests,
  buildCanonicalRouteKey,
  evaluateMetaPixelEligibility,
  getMetaPixelIdForHost,
  hasDevSimulationParam,
  hasSensitiveHashFragment,
  hasSensitiveQueryParams,
  isApprovedInternshipLandingRoute,
  isApprovedScannerLandingRoute,
  isExcludedScannerRoute,
  isScannerContext,
  isSensitiveReferrer,
  isSensitiveRoutePath,
  revokeMetaPixel,
  syncAndTrackMetaPageView,
  trackMetaConfirmedConversion,
  trackMetaContactAction,
} from './utils/metaPixel';
import {
  __resetAnalyticsStateForTests,
  isAnalyticsTrackingAllowed,
  trackEvent,
} from './utils/analytics';

class MemoryStorage implements StorageLike {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
}

class ThrowingStorage implements StorageLike {
  getItem(): string | null {
    throw new Error('SecurityError: storage denied');
  }
  setItem(): void {
    throw new Error('SecurityError: storage denied');
  }
  removeItem(): void {
    throw new Error('SecurityError: storage denied');
  }
}

interface MockHarness {
  win: Record<string, unknown> & {
    fbq?: FbqFunction;
    _fbq?: FbqFunction;
    location: { hostname: string; pathname: string; search: string; hash: string; href: string; replace: (u: string) => void };
  };
  fbqCalls: unknown[][];
  capiMirrorCalls: MetaCapiMirrorRequest[];
  injectedScripts: Array<{ url: string; scriptId: string; onLoad: () => void; onError: () => void }>;
  clearedCookieHosts: string[];
  reloadCount: number;
  setServerConsentVerified: (verified: boolean) => void;
  completeNextScriptLoad: () => void;
  failNextScriptLoad: () => void;
}

function createMockHarness(
  hostname = 'techdefends.com',
  autoLoad = true,
  initialServerConsentVerified = true
): MockHarness {
  __resetMetaPixelStateForTests();
  __resetConsentMemoryForTests();
  __resetAnalyticsStateForTests();

  const fbqCalls: unknown[][] = [];
  const capiMirrorCalls: MetaCapiMirrorRequest[] = [];
  const injectedScripts: Array<{ url: string; scriptId: string; onLoad: () => void; onError: () => void }> = [];
  const clearedCookieHosts: string[] = [];
  let reloadCount = 0;
  let serverConsentVerified = initialServerConsentVerified;

  const win: MockHarness['win'] = {
    location: {
      hostname,
      pathname: '/',
      search: '',
      hash: '',
      href: `https://${hostname}/`,
      replace: () => {
        reloadCount += 1;
      },
    },
  };

  const attachCallMethod = () => {
    if (win.fbq) {
      const queued = Array.isArray(win.fbq.queue) ? [...win.fbq.queue] : [];
      if (win.fbq.queue) {
        win.fbq.queue.length = 0;
      }
      win.fbq.callMethod = (...args: unknown[]) => {
        fbqCalls.push(args);
      };
      for (const q of queued) {
        fbqCalls.push(Array.from(q as ArrayLike<unknown>));
      }
    }
  };

  const harness: MockHarness = {
    win,
    fbqCalls,
    capiMirrorCalls,
    injectedScripts,
    clearedCookieHosts,
    get reloadCount() {
      return reloadCount;
    },
    setServerConsentVerified(verified: boolean) {
      serverConsentVerified = verified;
    },
    completeNextScriptLoad() {
      const next = injectedScripts[injectedScripts.length - 1];
      assert.ok(next, 'Expected an injected script to complete');
      attachCallMethod();
      next.onLoad();
    },
    failNextScriptLoad() {
      const next = injectedScripts[injectedScripts.length - 1];
      assert.ok(next, 'Expected an injected script to fail');
      next.onError();
    },
  };

  __configureMetaPixelRuntimeForTests({
    getWindow: () => win as unknown as Window & { fbq?: FbqFunction; _fbq?: FbqFunction },
    getDocument: () =>
      ({
        getElementById: () => null,
        referrer: '',
      }) as unknown as Document,
    injectScript: (url, scriptId, onLoad, onError) => {
      injectedScripts.push({ url, scriptId, onLoad, onError });
      if (autoLoad) {
        attachCallMethod();
        onLoad();
      }
    },
    reloadDocument: () => {
      reloadCount += 1;
    },
    clearCookies: (h) => {
      clearedCookieHosts.push(h);
    },
    isServerConsentVerified: () => serverConsentVerified,
    sendCapiMirror: (req) => {
      capiMirrorCalls.push(req);
    },
  });

  return harness;
}

const tests: Array<{ name: string; fn: () => void }> = [];
function test(name: string, fn: () => void) {
  tests.push({ name, fn });
}

// 1. Default consent state
test('1. Default consent state is fail-closed with zero scripts or fbq calls', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const prefs = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });

  assert.equal(prefs.version, CONSENT_SCHEMA_VERSION);
  assert.equal(prefs.necessary, true);
  assert.equal(prefs.analytics, false);
  assert.equal(prefs.marketing, false);
  assert.equal(prefs.status, 'undecided');

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, prefs);
  assert.equal(res.tracked, false);
  assert.equal(res.reason, 'missing_marketing_consent');
  assert.equal(h.injectedScripts.length, 0);
  assert.equal(h.fbqCalls.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);
});

// 2. Accept All
test('2. Accept All enables analytics & marketing and persists versioned JSON', () => {
  const storage = new MemoryStorage();
  __resetConsentMemoryForTests();

  const saved = acceptAllConsent({ storage });
  assert.equal(saved.status, 'decided');
  assert.equal(saved.necessary, true);
  assert.equal(saved.analytics, true);
  assert.equal(saved.marketing, true);

  const raw = storage.getItem(CONSENT_STORAGE_KEY);
  assert.ok(raw, 'Consent should be stored in localStorage');
  const parsed = parseStoredConsent(raw);
  assert.ok(parsed);
  assert.equal(parsed.analytics, true);
  assert.equal(parsed.marketing, true);
});

// 3. Reject All
test('3. Reject All keeps optional categories disabled and loads zero Meta scripts', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const saved = rejectAllConsent({ storage });

  assert.equal(saved.status, 'decided');
  assert.equal(saved.analytics, false);
  assert.equal(saved.marketing, false);

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, saved);
  assert.equal(res.tracked, false);
  assert.equal(h.injectedScripts.length, 0);
  assert.equal(h.fbqCalls.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);
});

// 4. Analytics-only consent
test('4. Analytics-only consent permits GA4/GTM while keeping Meta Pixel completely disabled', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const prefs = saveCustomConsent({ analytics: true, marketing: false }, { storage });

  assert.equal(isAnalyticsTrackingAllowed(prefs, { hostname: 'techdefends.com', pathname: '/' }), true);

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, prefs);
  assert.equal(res.tracked, false);
  assert.equal(res.reason, 'missing_marketing_consent');
  assert.equal(h.injectedScripts.length, 0);
  assert.equal(h.fbqCalls.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);
});

// 5. Marketing-only consent (with matching Browser eventID & CAPI mirror eventId)
test('5. Marketing-only consent loads Meta Pixel (PageView with eventID + CAPI mirror) while keeping GA4/GTM disabled', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const prefs = saveCustomConsent({ analytics: false, marketing: true }, { storage });

  assert.equal(isAnalyticsTrackingAllowed(prefs, { hostname: 'techdefends.com', pathname: '/' }), false);

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, prefs);
  assert.equal(res.tracked, true);
  assert.ok(res.eventId && res.eventId.startsWith('td_pv_'));
  assert.equal(h.injectedScripts.length, 1);
  assert.equal(h.injectedScripts[0].url, META_PIXEL_SCRIPT_URL);
  assert.equal(h.injectedScripts[0].scriptId, META_PIXEL_SCRIPT_ID);

  // Verify exact calls: autoConfig false, consent grant, init (no PII), trackSingle PageView with matching eventID
  assert.equal(h.fbqCalls.length, 4);
  assert.deepEqual(h.fbqCalls[0], ['set', 'autoConfig', false, SERVICES_META_PIXEL_ID]);
  assert.deepEqual(h.fbqCalls[1], ['consent', 'grant']);
  assert.deepEqual(h.fbqCalls[2], ['init', SERVICES_META_PIXEL_ID]);
  assert.deepEqual(h.fbqCalls[3], ['trackSingle', SERVICES_META_PIXEL_ID, 'PageView', {}, { eventID: res.eventId }]);

  // Verify CAPI mirror received exact same eventID and sanitized pathname
  assert.equal(h.capiMirrorCalls.length, 1);
  assert.deepEqual(h.capiMirrorCalls[0], {
    eventName: 'PageView',
    eventId: res.eventId,
    pathname: '/',
  });
});

// 6. Consent withdrawal
test('6. Marketing consent withdrawal revokes fbq, clears first-party cookies, reloads when loaded, and blocks future events', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);

  const revokedResult = revokeMetaPixel('techdefends.com', { triggerReloadIfLoaded: true });
  assert.equal(revokedResult.wasLoaded, true);
  assert.equal(revokedResult.reloaded, true);
  assert.equal(h.reloadCount, 1);
  assert.deepEqual(h.clearedCookieHosts, ['techdefends.com']);
  assert.deepEqual(h.fbqCalls[h.fbqCalls.length - 1], ['consent', 'revoke']);

  const rejected = rejectAllConsent({ storage });
  const after = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, rejected);
  assert.equal(after.tracked, false);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);
});

// 7. Consent withdrawal during async script loading
test('7. Consent withdrawal during async script loading cancels pending PageView and sends 0 events', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', false); // manual async completion
  const granted = acceptAllConsent({ storage });

  const pending = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(pending.tracked, false);
  assert.equal(pending.reason, 'script_loading');
  assert.equal(h.injectedScripts.length, 1);

  // User withdraws consent BEFORE fbevents.js finishes loading
  const rev = revokeMetaPixel('techdefends.com', { triggerReloadIfLoaded: true });
  assert.equal(rev.reloaded, false); // script wasn't loaded yet, so clean cancellation without reload

  // Now fbevents.js onload fires late
  h.completeNextScriptLoad();

  // Must NOT initialize or send any PageView; must revoke
  const pageViews = h.fbqCalls.filter((c) => c[0] === 'trackSingle' || c[0] === 'track');
  const inits = h.fbqCalls.filter((c) => c[0] === 'init');
  assert.equal(pageViews.length, 0);
  assert.equal(inits.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);
  assert.ok(h.fbqCalls.some((c) => c[0] === 'consent' && c[1] === 'revoke'));
});

// 8. Invalid or corrupted localStorage values
test('8. Invalid or corrupted localStorage values reset safely to fail-closed default', () => {
  const storage = new MemoryStorage();
  const badValues = [
    '{broken json',
    'null',
    '[]',
    JSON.stringify({ version: 999, necessary: true, analytics: true, marketing: true, status: 'decided' }),
    JSON.stringify({ version: 1, necessary: false, analytics: true, marketing: true, status: 'decided' }),
    JSON.stringify({ version: 1, necessary: true, analytics: 'yes', marketing: true, status: 'decided' }),
    JSON.stringify({ version: 1, necessary: true, analytics: true, marketing: true, status: 'undecided' }),
  ];

  for (const bad of badValues) {
    __resetConsentMemoryForTests();
    storage.setItem(CONSENT_STORAGE_KEY, bad);
    const prefs = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });
    assert.equal(prefs.status, 'undecided');
    assert.equal(prefs.analytics, false);
    assert.equal(prefs.marketing, false);
    assert.equal(storage.getItem(CONSENT_STORAGE_KEY), null);
  }
});

// 9. Unavailable or throwing localStorage
test('9. Unavailable / throwing localStorage falls back cleanly to in-memory session storage', () => {
  __resetConsentMemoryForTests();
  const brokenStorage = new ThrowingStorage();

  const initial = getConsentPreferences({ storage: brokenStorage, navigator: { globalPrivacyControl: false } });
  assert.equal(initial.status, 'undecided');
  assert.equal(initial.marketing, false);

  const saved = saveCustomConsent({ analytics: false, marketing: true }, { storage: brokenStorage });
  assert.equal(saved.marketing, true);

  const reread = getConsentPreferences({ storage: brokenStorage, navigator: { globalPrivacyControl: false } });
  assert.equal(reread.status, 'decided');
  assert.equal(reread.marketing, true);
  assert.equal(reread.analytics, false);
});

// 10. Global Privacy Control (GPC) — including when previously stored consent exists
test('10. Global Privacy Control (GPC) overrides previously stored consent and prevents silent override', () => {
  __resetConsentMemoryForTests();
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);

  // Simulate previously stored consent from before GPC was enabled
  acceptAllConsent({ storage, navigator: { globalPrivacyControl: false } });
  const beforeGpc = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });
  assert.equal(beforeGpc.marketing, true);
  assert.equal(beforeGpc.analytics, true);

  // Now GPC is enabled in the browser — previously stored consent MUST NOT override GPC
  const gpcPrefs = getConsentPreferences({ storage, navigator: { globalPrivacyControl: true } });
  assert.equal(gpcPrefs.status, 'decided');
  assert.equal(gpcPrefs.source, 'gpc');
  assert.equal(gpcPrefs.analytics, false);
  assert.equal(gpcPrefs.marketing, false);

  // Attempting to save consent while GPC is active cannot silently override GPC
  const attempt = acceptAllConsent({ storage, navigator: { globalPrivacyControl: true } });
  assert.equal(attempt.analytics, false);
  assert.equal(attempt.marketing, false);
  assert.equal(attempt.source, 'gpc');

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, gpcPrefs);
  assert.equal(res.tracked, false);
  assert.equal(h.injectedScripts.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);
});

// 11. Exact hostname allowlist (including Task 2 exact root rule for php2shell.techdefends.com)
test('11. Strict hostname allowlist maps exact production domains and fails closed on all others', () => {
  assert.equal(getMetaPixelIdForHost('techdefends.com'), SERVICES_META_PIXEL_ID);
  assert.equal(getMetaPixelIdForHost('WWW.TECHDEFENDS.COM.'), SERVICES_META_PIXEL_ID);
  assert.equal(getMetaPixelIdForHost('techdefends.com:443'), SERVICES_META_PIXEL_ID);
  assert.equal(getMetaPixelIdForHost('academy.techdefends.com'), ACADEMY_META_PIXEL_ID);
  assert.equal(getMetaPixelIdForHost('ACADEMY.TECHDEFENDS.COM'), ACADEMY_META_PIXEL_ID);

  // Task 2: php2shell.techdefends.com resolves to Services Pixel ONLY on exact root '/'
  assert.equal(getMetaPixelIdForHost('php2shell.techdefends.com', '', '/'), SERVICES_META_PIXEL_ID);
  assert.equal(getMetaPixelIdForHost('PHP2SHELL.TECHDEFENDS.COM', '', '/'), SERVICES_META_PIXEL_ID);
  // Fail-closed without explicit root pathname or on any scanner subroute
  assert.equal(getMetaPixelIdForHost('php2shell.techdefends.com'), null);
  assert.equal(getMetaPixelIdForHost('php2shell.techdefends.com', '', '/scan'), null);
  assert.equal(getMetaPixelIdForHost('php2shell.techdefends.com', '', '/security-check'), null);

  const disallowed = [
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    'ais-dev-abc123.us-west1.run.app',
    'ais-pre-xyz999.us-west1.run.app',
    'staging.techdefends.com',
    'dev.techdefends.com',
    'evil-techdefends.com',
    'techdefends.com.evil.com',
    'academy.techdefends.com.evil.com',
    'toString',
    'constructor',
    '__proto__',
    'valueOf',
    '',
  ];

  for (const host of disallowed) {
    assert.equal(getMetaPixelIdForHost(host, '', '/'), null, `Expected null Pixel ID for host "${host}"`);
  }
});

// 12. Development simulation parameters
test('12. Development simulation parameters (?subdomain=...) disable Meta Pixel even on allowlisted hosts', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  assert.equal(hasDevSimulationParam('?subdomain=academy'), true);
  assert.equal(hasDevSimulationParam('?SUBDOMAIN=php2shell'), true);
  assert.equal(getMetaPixelIdForHost('techdefends.com', '?subdomain=academy'), null);

  const resAcademySim = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/', search: '?subdomain=academy' },
    granted
  );
  assert.equal(resAcademySim.tracked, false);
  assert.equal(resAcademySim.reason, 'simulation_param_active');

  const resScannerSim = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/', search: '?subdomain=php2shell' },
    granted
  );
  assert.equal(resScannerSim.tracked, false);
  assert.equal(resScannerSim.reason, 'scanner_excluded');
  assert.equal(h.injectedScripts.length, 0);
});

// 13. Task 1 (Academy Internship), Task 2 (PHP2Shell Landing PageView), and Sensitive URL/Referrer Protection
test('13. Task 1 Academy Internship & Task 2 PHP2Shell landing pages work strictly while blocking all sensitive/excluded contexts', () => {
  const storage = new MemoryStorage();
  const granted = acceptAllConsent({ storage });

  // Classification helpers
  assert.equal(isScannerContext('php2shell.techdefends.com', '/'), true);
  assert.equal(isScannerContext('techdefends.com', '/security-check'), true);
  assert.equal(isScannerContext('techdefends.com', '/security-check/report'), true);
  assert.equal(isApprovedScannerLandingRoute('techdefends.com', '/security-check'), true);
  assert.equal(isApprovedScannerLandingRoute('www.techdefends.com', '/security-check/'), true);
  assert.equal(isApprovedScannerLandingRoute('php2shell.techdefends.com', '/'), true);
  assert.equal(isApprovedScannerLandingRoute('academy.techdefends.com', '/security-check'), false);
  assert.equal(isApprovedScannerLandingRoute('techdefends.com', '/security-check/report'), false);
  assert.equal(isApprovedScannerLandingRoute('php2shell.techdefends.com', '/scan'), false);
  assert.equal(isApprovedScannerLandingRoute('techdefends.com', '/security-check', '?subdomain=php2shell'), false);
  assert.equal(isExcludedScannerRoute('techdefends.com', '/security-check'), false);
  assert.equal(isExcludedScannerRoute('php2shell.techdefends.com', '/'), false);
  assert.equal(isExcludedScannerRoute('techdefends.com', '/security-check/report'), true);
  assert.equal(isExcludedScannerRoute('php2shell.techdefends.com', '/results'), true);
  assert.equal(isExcludedScannerRoute('academy.techdefends.com', '/security-check'), true);

  assert.equal(isSensitiveRoutePath('/trainings/internship'), true);
  assert.equal(isSensitiveRoutePath('/internship'), true);
  assert.equal(isApprovedInternshipLandingRoute('academy.techdefends.com', '/trainings/internship'), true);
  assert.equal(isApprovedInternshipLandingRoute('techdefends.com', '/trainings/internship'), false);
  assert.equal(isApprovedInternshipLandingRoute('academy.techdefends.com', '/trainings/internship/status'), false);

  // Sensitive queries, fragments, referrers MUST still block everywhere
  const hBlocked = createMockHarness('techdefends.com', true);
  const sensitiveQueries = [
    '?token=secret123',
    '?email=student@example.com',
    '?phone=+919876543210',
    '?admin_session=active',
    '?target=https://example.org',
    '?q=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
    '?student_id=TD2026',
  ];
  for (const q of sensitiveQueries) {
    assert.equal(hasSensitiveQueryParams(q), true, `Expected sensitive query detection for ${q}`);
    const r = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/contact', search: q }, granted);
    assert.equal(r.tracked, false);
  }

  // Scanner landing page with sensitive target query param MUST block
  const scannerWithTarget = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/security-check', search: '?target=https://victim.example' },
    granted
  );
  assert.equal(scannerWithTarget.tracked, false);
  assert.equal(scannerWithTarget.reason, 'sensitive_query_param');

  assert.equal(hasSensitiveHashFragment('#access_token=abc123'), true);
  assert.equal(hasSensitiveHashFragment('#user@example.com'), true);
  assert.equal(hasSensitiveHashFragment('#section-faq'), false);

  const rHash = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/about', hash: '#token=abc' },
    granted
  );
  assert.equal(rHash.tracked, false);
  assert.equal(rHash.reason, 'sensitive_hash_fragment');

  assert.equal(isSensitiveReferrer('https://php2shell.techdefends.com/'), true);
  assert.equal(isSensitiveReferrer('https://techdefends.com/security-check'), true);
  assert.equal(isSensitiveReferrer('https://techdefends.com/trainings/internship'), true);
  assert.equal(isSensitiveReferrer('https://techdefends.com/contact?email=a@b.com'), true);
  assert.equal(isSensitiveReferrer('https://google.com/'), false);

  const rRef = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/', referrer: 'https://php2shell.techdefends.com/' },
    granted
  );
  assert.equal(rRef.tracked, false);
  assert.equal(rRef.reason, 'sensitive_referrer');

  // Services host /trainings/internship MUST remain blocked (Academy only!)
  const rServicesIntern = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/trainings/internship' },
    granted
  );
  assert.equal(rServicesIntern.tracked, false);
  assert.equal(rServicesIntern.reason, 'sensitive_route');

  assert.equal(hBlocked.injectedScripts.length, 0);

  // Task 1: Academy /trainings/internship ALLOWS Academy Pixel (1624096726151919) PageView ONLY with consent
  const hAcademy = createMockHarness('academy.techdefends.com', true);
  const rAcademyIntern = syncAndTrackMetaPageView(
    { hostname: 'academy.techdefends.com', pathname: '/trainings/internship' },
    granted
  );
  assert.equal(rAcademyIntern.tracked, true);
  assert.deepEqual(hAcademy.fbqCalls[2], ['init', ACADEMY_META_PIXEL_ID]);
  assert.equal(hAcademy.capiMirrorCalls.length, 1);
  assert.equal(hAcademy.capiMirrorCalls[0].pathname, '/trainings/internship');

  // Task 2: techdefends.com/security-check ALLOWS Services Pixel (2175467999811760) PageView ONLY
  const hScannerPath = createMockHarness('techdefends.com', true);
  const rScannerPath = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/security-check' },
    granted
  );
  assert.equal(rScannerPath.tracked, true);
  assert.deepEqual(hScannerPath.fbqCalls[2], ['init', SERVICES_META_PIXEL_ID]);
  assert.equal(hScannerPath.capiMirrorCalls.length, 1);
  assert.equal(hScannerPath.capiMirrorCalls[0].pathname, '/security-check');

  // Task 2: php2shell.techdefends.com/ ALLOWS Services Pixel (2175467999811760) PageView ONLY
  const hScannerHost = createMockHarness('php2shell.techdefends.com', true);
  const rScannerHost = syncAndTrackMetaPageView(
    { hostname: 'php2shell.techdefends.com', pathname: '/' },
    granted
  );
  assert.equal(rScannerHost.tracked, true);
  assert.deepEqual(hScannerHost.fbqCalls[2], ['init', SERVICES_META_PIXEL_ID]);
  assert.equal(hScannerHost.capiMirrorCalls.length, 1);
  assert.equal(hScannerHost.capiMirrorCalls[0].pathname, '/');

  // Task 2: Contact / Lead / SubmitApplication MUST be blocked on approved scanner landing pages
  assert.equal(
    evaluateMetaPixelEligibility(
      { hostname: 'techdefends.com', pathname: '/security-check' },
      granted,
      { eventName: 'Contact', serverConsentVerified: true }
    ).eligible,
    false
  );
  assert.equal(
    evaluateMetaPixelEligibility(
      { hostname: 'php2shell.techdefends.com', pathname: '/' },
      granted,
      { eventName: 'Lead', serverConsentVerified: true }
    ).eligible,
    false
  );
});

// 14. Entering an excluded scanner subroute from an already tracked page
test('14. Entering excluded scanner subroute from an already tracked page revokes and triggers clean document reload', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  const home = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(home.tracked, true);
  assert.equal(h.reloadCount, 0);

  const scannerSubrouteEnter = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/security-check/report' },
    granted
  );
  assert.equal(scannerSubrouteEnter.tracked, false);
  assert.equal(scannerSubrouteEnter.reloadedForIsolation, true);
  assert.equal(h.reloadCount, 1);
  assert.deepEqual(h.fbqCalls[h.fbqCalls.length - 1], ['consent', 'revoke']);
});

// 15. Scanner exit to an eligible page
test('15. Exiting scanner (noreferrer) to eligible corporate page tracks cleanly once', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  const exitRes = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/', referrer: '' },
    granted
  );
  assert.equal(exitRes.tracked, true);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);
});

// 16. Browser Back/Forward, legitimate repeat visits, and unchanged-location deduplication
test('16. Back/Forward repeat visits track once per route transition while unchanged locations deduplicate', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  // Initial /
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted).tracked, true);
  // Same route with hash or campaign UTM -> deduplicated
  assert.equal(
    syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/', hash: '#services' }, granted).tracked,
    false
  );
  assert.equal(
    syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/', search: '?utm_source=meta&fbclid=123' }, granted).tracked,
    false
  );
  // Navigate to /about
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, true);
  // Browser Back to / -> legitimate repeat visit MUST track
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted).tracked, true);
  // Browser Forward to /about -> legitimate repeat visit MUST track
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, true);
  // Navigational query parameter changes track distinctly
  assert.equal(
    syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/resources', search: '?category=soc' }, granted).tracked,
    true
  );
  assert.equal(
    syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/resources', search: '?category=vapt' }, granted).tracked,
    true
  );

  assert.equal(buildCanonicalRouteKey('/resources/', '?utm_source=fb&category=soc'), '/resources?category=soc');
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 6);
  assert.equal(h.capiMirrorCalls.length, 6);
});

// 17. Cross-domain navigation isolation & dual-pixel prevention
test('17. Academy uses Pixel 1624096726151919 and two different Pixels can NEVER initialize on the same document', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('academy.techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  const academyTrack = syncAndTrackMetaPageView(
    { hostname: 'academy.techdefends.com', pathname: '/trainings' },
    granted
  );
  assert.equal(academyTrack.tracked, true);
  assert.ok(academyTrack.eventId);
  assert.deepEqual(h.fbqCalls, [
    ['set', 'autoConfig', false, ACADEMY_META_PIXEL_ID],
    ['consent', 'grant'],
    ['init', ACADEMY_META_PIXEL_ID],
    ['trackSingle', ACADEMY_META_PIXEL_ID, 'PageView', {}, { eventID: academyTrack.eventId }],
  ]);

  // Attempt to initialize corporate pixel in the same JS document must be rejected
  const dualAttempt = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/about' },
    granted
  );
  assert.equal(dualAttempt.tracked, false);
  assert.equal(dualAttempt.reason, 'different_pixel_already_initialized');
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'init').length, 1);
});

// 18. React StrictMode double-effect simulation
test('18. React 18 StrictMode double-effect invokes 1 script load, 1 init, and 1 PageView', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', false);
  const granted = acceptAllConsent({ storage });

  // StrictMode mounts effect twice before async script completes
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);

  assert.equal(h.injectedScripts.length, 1);
  h.completeNextScriptLoad();

  // And even if effect runs again right after load on same route
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);

  assert.equal(h.fbqCalls.filter((c) => c[0] === 'init').length, 1);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);
  assert.equal(h.capiMirrorCalls.length, 1);
});

// 19. Duplicate initialization prevention across multi-route navigation
test('19. Navigating across multiple SPA routes never duplicates script injection or fbq init', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  const routes = ['/', '/about', '/services/vapt', '/case-studies', '/contact'];
  for (const r of routes) {
    syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: r }, granted);
  }

  assert.equal(h.injectedScripts.length, 1);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'init').length, 1);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, routes.length);
  const nonPageViewEvents = h.fbqCalls.filter(
    (c) => (c[0] === 'trackSingle' && c[2] !== 'PageView') || c[0] === 'track' || c[0] === 'trackCustom'
  );
  assert.equal(nonPageViewEvents.length, 0);
});

// 20. Blocked Meta scripts (ad-blocker / network error)
test('20. Blocked Meta script (onerror) fails silently without throwing or breaking app', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', false);
  const granted = acceptAllConsent({ storage });

  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.doesNotThrow(() => h.failNextScriptLoad());

  const st = __getMetaPixelStateForTests();
  assert.equal(st.scriptBlocked, true);
  assert.equal(st.scriptLoaded, false);
  assert.equal(h.fbqCalls.length, 0);
});

// 21. Existing Google Analytics consent behavior & sensitive route/URL blocking
test('21. Existing GA4/GTM trackEvent respects Analytics consent independently and excludes ALL scanner & internship URLs', () => {
  const storage = new MemoryStorage();
  __resetConsentMemoryForTests();

  const undecided = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });
  assert.equal(
    trackEvent('whatsapp_click', { location: 'floating_button' }, { consentOverride: undecided, locationOverride: { hostname: 'techdefends.com', pathname: '/' } }),
    false
  );

  const marketingOnly = saveCustomConsent({ analytics: false, marketing: true }, { storage });
  assert.equal(
    isAnalyticsTrackingAllowed(marketingOnly, { hostname: 'techdefends.com', pathname: '/' }),
    false
  );

  const analyticsOnly = saveCustomConsent({ analytics: true, marketing: false }, { storage });
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/' }),
    true
  );

  // GA4/GTM MUST remain 100% blocked on ALL scanner routes (including landing pages!) even with Analytics consent
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'php2shell.techdefends.com', pathname: '/' }),
    false
  );
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/security-check' }),
    false
  );

  // GA4/GTM MUST remain blocked on internship route, sensitive query params, hash fragments, and scanner referrers
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'academy.techdefends.com', pathname: '/trainings/internship' }),
    false
  );
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/contact', search: '?token=secret' }),
    false
  );
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/about', hash: '#access_token=xyz' }),
    false
  );
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/', referrer: 'https://php2shell.techdefends.com/' }),
    false
  );
});

// 22. Mobile cookie banner layout, CSP, Footer, App isolation & Analytics static verification
test('22. Static source audit: banner layout, minimal CSP, pre-interactive scanner guard, Consent Mode v2, scanner noreferrer', () => {
  const root = process.cwd();
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const bannerSrc = fs.readFileSync(path.join(root, 'components/CookieConsentBanner.tsx'), 'utf8');
  const footerSrc = fs.readFileSync(path.join(root, 'components/Footer.tsx'), 'utf8');
  const scannerSrc = fs.readFileSync(path.join(root, 'pages/SecurityCheck.tsx'), 'utf8');
  const privacySrc = fs.readFileSync(path.join(root, 'pages/PrivacyPolicy.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'App.tsx'), 'utf8');
  const analyticsSrc = fs.readFileSync(path.join(root, 'utils/analytics.ts'), 'utf8');

  // index.html: no unconditional static fbevents.js, gtm.js, or gtag/js scripts
  assert.equal(indexHtml.includes('fbevents.js'), false, 'index.html must not statically load fbevents.js');
  assert.equal(indexHtml.includes('gtm.js'), false, 'index.html must not statically load gtm.js');
  assert.equal(indexHtml.includes('gtag/js'), false, 'index.html must not statically load gtag/js');
  assert.ok(indexHtml.includes('https://connect.facebook.net'));
  assert.ok(indexHtml.includes('https://www.facebook.com'));
  assert.equal(indexHtml.includes('unsafe-eval'), false);
  assert.equal(indexHtml.includes('frame-ancestors'), false);
  assert.ok(indexHtml.includes("object-src 'none'"));
  assert.ok(indexHtml.includes("base-uri 'self'"));

  // CookieConsentBanner
  assert.ok(bannerSrc.includes('bottom-24'));
  assert.ok(bannerSrc.includes('md:left-24'));
  assert.ok(bannerSrc.includes('md:right-24'));
  assert.ok(bannerSrc.includes('Accept All'));
  assert.ok(bannerSrc.includes('Reject All'));
  assert.ok(bannerSrc.includes('Customize Preferences'));
  assert.ok(bannerSrc.includes('Save Preferences'));
  assert.ok(bannerSrc.includes('/privacy-policy'));
  assert.ok(bannerSrc.includes('useState<boolean>(false)'));
  assert.ok(bannerSrc.includes('syncConsentPreferencesWithServer'));

  // App.tsx
  assert.ok(appSrc.includes('IsolatedScannerGuard'));
  assert.ok(appSrc.includes('useLayoutEffect'));
  assert.ok(appSrc.includes("'pageshow'"));
  assert.ok(appSrc.includes("'popstate'"));
  assert.ok(appSrc.includes('isSensitiveTrackingContext'));
  assert.ok(appSrc.includes('refreshServerConsentStatus'));

  // utils/analytics.ts
  assert.ok(analyticsSrc.includes("win.gtag('consent', 'default'"));
  assert.ok(analyticsSrc.includes('win.dataLayer?.push(arguments)'));
  assert.ok(analyticsSrc.includes('td_consent_update'));

  // Footer
  assert.ok(footerSrc.includes('Cookie Preferences'));
  assert.ok(footerSrc.includes('href="/security-check" rel="noreferrer"'));

  // SecurityCheck
  assert.ok(scannerSrc.includes('rel="noreferrer"'));

  // PrivacyPolicy
  assert.ok(privacySrc.includes('Meta Pixel'));
  assert.ok(privacySrc.includes('Conversions API'));
  assert.ok(privacySrc.includes('td_cookie_consent_v1'));
  assert.ok(privacySrc.includes('td_marketing_consent_v1'));
  assert.ok(privacySrc.includes('Manage Cookie Preferences'));
});

// 23. Pre-consent routes are never replayed when consent is granted later
test('23. Pre-consent visited routes are never replayed when Marketing consent is later granted', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const undecided = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });

  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, undecided);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, undecided);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/services/vapt' }, undecided);
  assert.equal(h.fbqCalls.length, 0);

  const granted = acceptAllConsent({ storage });
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/services/vapt' }, granted);

  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);
  assert.equal(h.capiMirrorCalls.length, 1);

  const elig = evaluateMetaPixelEligibility({ hostname: 'techdefends.com', pathname: '/contact' }, granted);
  assert.equal(elig.eligible, true);
  assert.equal(elig.pixelId, SERVICES_META_PIXEL_ID);
});

// 24. Documented disablePushState flag is set BEFORE fbevents.js loads on both fbq & _fbq
test('24. fbq.disablePushState is set true before fbevents.js loads and undocumented allowDuplicatePageViews is not set', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', false);
  const granted = acceptAllConsent({ storage });

  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(h.injectedScripts.length, 1);
  assert.equal(h.win.fbq?.disablePushState, true);
  assert.equal(h.win._fbq?.disablePushState, true);
  assert.equal((h.win.fbq as unknown as Record<string, unknown>)?.allowDuplicatePageViews, undefined);

  h.completeNextScriptLoad();
  assert.equal(h.win.fbq?.disablePushState, true);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'init').length, 1);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);

  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, true);
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, false);
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted).tracked, true);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 3);
});

// 25. Fail-closed when server-verifiable consent receipt is NOT verified
test('25. Missing server consent receipt blocks Browser Pixel and CAPI mirror even if localStorage has marketing=true', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true, false); // serverConsentVerified = false
  const granted = acceptAllConsent({ storage });

  const pv = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(pv.tracked, false);
  assert.equal(pv.reason, 'missing_server_consent_receipt');
  assert.equal(h.injectedScripts.length, 0);
  assert.equal(h.fbqCalls.length, 0);
  assert.equal(h.capiMirrorCalls.length, 0);

  // Once server consent receipt is verified, tracking proceeds cleanly
  h.setServerConsentVerified(true);
  const pvVerified = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(pvVerified.tracked, true);
  assert.equal(h.capiMirrorCalls.length, 1);
});

// 26. Browser Contact click tracking (phone, email, whatsapp) with matching eventID & zero PII
test('26. Contact click tracking fires matching Browser + CAPI Contact with distinct eventIDs, zero PII, and strict gating', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true, true);
  const granted = acceptAllConsent({ storage });

  // First load Pixel on page
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/contact' }, granted);

  // Phone, Email, WhatsApp clicks
  const phoneRes = trackMetaContactAction('phone', { hostname: 'techdefends.com', pathname: '/contact' }, granted);
  const emailRes = trackMetaContactAction('email', { hostname: 'techdefends.com', pathname: '/contact' }, granted);
  const waRes = trackMetaContactAction('whatsapp', { hostname: 'techdefends.com', pathname: '/contact' }, granted);

  assert.equal(phoneRes.tracked, true);
  assert.equal(emailRes.tracked, true);
  assert.equal(waRes.tracked, true);
  assert.ok(phoneRes.eventId && emailRes.eventId && waRes.eventId);
  assert.notEqual(phoneRes.eventId, emailRes.eventId);
  assert.notEqual(emailRes.eventId, waRes.eventId);

  const contactFbqCalls = h.fbqCalls.filter((c) => c[0] === 'trackSingle' && c[2] === 'Contact');
  assert.equal(contactFbqCalls.length, 3);
  assert.deepEqual(contactFbqCalls[0], ['trackSingle', SERVICES_META_PIXEL_ID, 'Contact', {}, { eventID: phoneRes.eventId }]);

  const contactMirrors = h.capiMirrorCalls.filter((c) => c.eventName === 'Contact');
  assert.equal(contactMirrors.length, 3);
  assert.deepEqual(contactMirrors[0], {
    eventName: 'Contact',
    eventId: phoneRes.eventId,
    pathname: '/contact',
    contactChannel: 'phone',
  });
  // Verify NO phone number, email address, href, or message is present anywhere in mirror or fbq payloads
  const serialized = JSON.stringify({ fbq: contactFbqCalls, mirrors: contactMirrors });
  assert.equal(serialized.includes('tel:'), false);
  assert.equal(serialized.includes('mailto:'), false);
  assert.equal(serialized.includes('wa.me'), false);
  assert.equal(serialized.includes('@'), false);

  // Blocked on Analytics-only, Reject All, and approved PHP2Shell landing pages
  const analyticsOnly = saveCustomConsent({ analytics: true, marketing: false }, { storage });
  assert.equal(
    trackMetaContactAction('whatsapp', { hostname: 'techdefends.com', pathname: '/contact' }, analyticsOnly).tracked,
    false
  );
  assert.equal(
    trackMetaContactAction('whatsapp', { hostname: 'techdefends.com', pathname: '/security-check' }, granted).tracked,
    false
  );
  assert.equal(
    trackMetaContactAction('phone', { hostname: 'php2shell.techdefends.com', pathname: '/' }, granted).tracked,
    false
  );
});

// 27. Backend-confirmed Lead & SubmitApplication browser mirror + deduplication
test('27. Confirmed Lead & SubmitApplication fire with exact server eventID, deduplicate repeats, and enforce site rules', () => {
  const storage = new MemoryStorage();
  const granted = acceptAllConsent({ storage });

  // Academy SubmitApplication on /trainings/internship
  const hAcademy = createMockHarness('academy.techdefends.com', true, true);
  syncAndTrackMetaPageView({ hostname: 'academy.techdefends.com', pathname: '/trainings/internship' }, granted);

  const serverEventId = 'td_app_server_confirmed_123456';
  const app1 = trackMetaConfirmedConversion(
    'SubmitApplication',
    serverEventId,
    { hostname: 'academy.techdefends.com', pathname: '/trainings/internship' },
    granted
  );
  assert.equal(app1.tracked, true);
  assert.equal(app1.eventId, serverEventId);

  // Duplicate call with same eventID MUST deduplicate
  const appDup = trackMetaConfirmedConversion(
    'SubmitApplication',
    serverEventId,
    { hostname: 'academy.techdefends.com', pathname: '/trainings/internship' },
    granted
  );
  assert.equal(appDup.tracked, false);
  assert.equal(appDup.reason, 'deduplicated_conversion_event');

  const submitCalls = hAcademy.fbqCalls.filter((c) => c[0] === 'trackSingle' && c[2] === 'SubmitApplication');
  assert.equal(submitCalls.length, 1);
  assert.deepEqual(submitCalls[0], [
    'trackSingle',
    ACADEMY_META_PIXEL_ID,
    'SubmitApplication',
    {},
    { eventID: serverEventId },
  ]);

  // Services host MUST reject SubmitApplication
  const hServices = createMockHarness('techdefends.com', true, true);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/contact' }, granted);
  const badServicesSubmit = trackMetaConfirmedConversion(
    'SubmitApplication',
    'td_app_should_block_123456',
    { hostname: 'techdefends.com', pathname: '/contact' },
    granted
  );
  assert.equal(badServicesSubmit.tracked, false);
  assert.equal(badServicesSubmit.reason, 'event_not_allowed_for_route');

  // Services host ALLOWS confirmed Lead
  const leadEventId = 'td_lead_server_confirmed_123456';
  const okServicesLead = trackMetaConfirmedConversion(
    'Lead',
    leadEventId,
    { hostname: 'techdefends.com', pathname: '/contact' },
    granted
  );
  assert.equal(okServicesLead.tracked, true);
  const leadCalls = hServices.fbqCalls.filter((c) => c[0] === 'trackSingle' && c[2] === 'Lead');
  assert.equal(leadCalls.length, 1);
  assert.deepEqual(leadCalls[0], [
    'trackSingle',
    SERVICES_META_PIXEL_ID,
    'Lead',
    {},
    { eventID: leadEventId },
  ]);
});

// Execute all tests
let passed = 0;
let failed = 0;

for (const t of tests) {
  try {
    t.fn();
    console.log(`PASS  ${t.name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL  ${t.name}`);
    console.error(err);
    failed += 1;
  }
}

console.log(`\nMeta Pixel & Consent Suite: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
