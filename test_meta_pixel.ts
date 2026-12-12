/**
 * Automated Verification Suite — TechDefends Meta Pixel & Granular Consent Integration
 *
 * Strictly isolated: uses mocked window, document, localStorage, script loader, and fbq.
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
  FbqFunction,
  META_PIXEL_SCRIPT_ID,
  META_PIXEL_SCRIPT_URL,
  __configureMetaPixelRuntimeForTests,
  __getMetaPixelStateForTests,
  __resetMetaPixelStateForTests,
  buildCanonicalRouteKey,
  evaluateMetaPixelEligibility,
  getMetaPixelIdForHost,
  hasDevSimulationParam,
  hasSensitiveHashFragment,
  hasSensitiveQueryParams,
  isScannerContext,
  isSensitiveReferrer,
  isSensitiveRoutePath,
  revokeMetaPixel,
  syncAndTrackMetaPageView,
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
  win: Record<string, unknown> & { fbq?: FbqFunction; _fbq?: FbqFunction; location: { hostname: string; href: string; replace: (u: string) => void } };
  fbqCalls: unknown[][];
  injectedScripts: Array<{ url: string; scriptId: string; onLoad: () => void; onError: () => void }>;
  clearedCookieHosts: string[];
  reloadCount: number;
  completeNextScriptLoad: () => void;
  failNextScriptLoad: () => void;
}

function createMockHarness(hostname = 'techdefends.com', autoLoad = true): MockHarness {
  __resetMetaPixelStateForTests();
  __resetConsentMemoryForTests();
  __resetAnalyticsStateForTests();

  const fbqCalls: unknown[][] = [];
  const injectedScripts: Array<{ url: string; scriptId: string; onLoad: () => void; onError: () => void }> = [];
  const clearedCookieHosts: string[] = [];
  let reloadCount = 0;

  const win: MockHarness['win'] = {
    location: {
      hostname,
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
    injectedScripts,
    clearedCookieHosts,
    get reloadCount() {
      return reloadCount;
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
});

// 5. Marketing-only consent
test('5. Marketing-only consent loads Meta Pixel (PageView only) while keeping GA4/GTM disabled', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const prefs = saveCustomConsent({ analytics: false, marketing: true }, { storage });

  assert.equal(isAnalyticsTrackingAllowed(prefs, { hostname: 'techdefends.com', pathname: '/' }), false);

  const res = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, prefs);
  assert.equal(res.tracked, true);
  assert.equal(h.injectedScripts.length, 1);
  assert.equal(h.injectedScripts[0].url, META_PIXEL_SCRIPT_URL);
  assert.equal(h.injectedScripts[0].scriptId, META_PIXEL_SCRIPT_ID);

  // Verify exact calls: autoConfig false, consent grant, init (no PII), trackSingle PageView
  assert.deepEqual(h.fbqCalls, [
    ['set', 'autoConfig', false, '2175467999811760'],
    ['consent', 'grant'],
    ['init', '2175467999811760'],
    ['trackSingle', '2175467999811760', 'PageView'],
  ]);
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
});

// 11. Exact hostname allowlist
test('11. Strict hostname allowlist maps exact production domains and fails closed on all others', () => {
  assert.equal(getMetaPixelIdForHost('techdefends.com'), '2175467999811760');
  assert.equal(getMetaPixelIdForHost('WWW.TECHDEFENDS.COM.'), '2175467999811760');
  assert.equal(getMetaPixelIdForHost('techdefends.com:443'), '2175467999811760');
  assert.equal(getMetaPixelIdForHost('academy.techdefends.com'), '1624096726151919');
  assert.equal(getMetaPixelIdForHost('ACADEMY.TECHDEFENDS.COM'), '1624096726151919');

  const disallowed = [
    'php2shell.techdefends.com',
    'PHP2SHELL.TECHDEFENDS.COM',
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
    assert.equal(getMetaPixelIdForHost(host), null, `Expected null Pixel ID for host "${host}"`);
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

// 13. Sensitive routes, query parameters, hash fragments, and referrers
test('13. Sensitive routes, query params, hash fragments, and scanner referrers block tracking', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  assert.equal(isScannerContext('php2shell.techdefends.com', '/'), true);
  assert.equal(isScannerContext('techdefends.com', '/security-check'), true);
  assert.equal(isScannerContext('techdefends.com', '/security-check/report'), true);
  assert.equal(isSensitiveRoutePath('/trainings/internship'), true);
  assert.equal(isSensitiveRoutePath('/internship'), true);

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

  // Sensitive route
  const rIntern = syncAndTrackMetaPageView(
    { hostname: 'academy.techdefends.com', pathname: '/trainings/internship' },
    granted
  );
  assert.equal(rIntern.tracked, false);
  assert.equal(rIntern.reason, 'sensitive_route');

  assert.equal(h.injectedScripts.length, 0);
});

// 14. Scanner entry from an already tracked page
test('14. Entering scanner route from an already tracked page revokes and triggers clean document reload', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const granted = acceptAllConsent({ storage });

  const home = syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(home.tracked, true);
  assert.equal(h.reloadCount, 0);

  const scannerEnter = syncAndTrackMetaPageView(
    { hostname: 'techdefends.com', pathname: '/security-check' },
    granted
  );
  assert.equal(scannerEnter.tracked, false);
  assert.equal(scannerEnter.reloadedForIsolation, true);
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
  assert.deepEqual(h.fbqCalls, [
    ['set', 'autoConfig', false, '1624096726151919'],
    ['consent', 'grant'],
    ['init', '1624096726151919'],
    ['trackSingle', '1624096726151919', 'PageView'],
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
  // Zero non-PageView events ever dispatched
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
test('21. Existing GA4/GTM trackEvent respects Analytics consent independently and excludes scanner & sensitive URLs', () => {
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

  // Blocked on scanner routes even with Analytics consent
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'php2shell.techdefends.com', pathname: '/' }),
    false
  );
  assert.equal(
    isAnalyticsTrackingAllowed(analyticsOnly, { hostname: 'techdefends.com', pathname: '/security-check' }),
    false
  );

  // Blocked on sensitive routes, query params, hash fragments, and scanner referrers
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
  // index.html CSP: minimal Meta Pixel additions, no wildcards/unsafe-eval/frame-ancestors in meta
  assert.ok(indexHtml.includes('https://connect.facebook.net'));
  assert.ok(indexHtml.includes('https://www.facebook.com'));
  assert.equal(indexHtml.includes('unsafe-eval'), false);
  assert.equal(indexHtml.includes('frame-ancestors'), false);
  assert.ok(indexHtml.includes("object-src 'none'"));
  assert.ok(indexHtml.includes("base-uri 'self'"));

  // CookieConsentBanner: clear of WhatsApp (bottom-6 left-6) & ChatWidget (bottom-6 right-6)
  assert.ok(bannerSrc.includes('bottom-24'));
  assert.ok(bannerSrc.includes('md:left-24'));
  assert.ok(bannerSrc.includes('md:right-24'));
  assert.ok(bannerSrc.includes('Accept All'));
  assert.ok(bannerSrc.includes('Reject All'));
  assert.ok(bannerSrc.includes('Customize Preferences'));
  assert.ok(bannerSrc.includes('Save Preferences'));
  assert.ok(bannerSrc.includes('/privacy-policy'));
  assert.ok(bannerSrc.includes('useState<boolean>(false)'));

  // App.tsx: pre-interactive scanner guard, useLayoutEffect, pageshow/popstate history restoration guards
  assert.ok(appSrc.includes('IsolatedScannerGuard'));
  assert.ok(appSrc.includes('useLayoutEffect'));
  assert.ok(appSrc.includes("'pageshow'"));
  assert.ok(appSrc.includes("'popstate'"));
  assert.ok(appSrc.includes('isSensitiveTrackingContext'));

  // utils/analytics.ts: Google Consent Mode v2 default denied + arguments-based gtag
  assert.ok(analyticsSrc.includes("win.gtag('consent', 'default'"));
  assert.ok(analyticsSrc.includes('win.dataLayer?.push(arguments)'));
  assert.ok(analyticsSrc.includes('td_consent_update'));

  // Footer: Cookie Preferences trigger + full-document scanner link with rel="noreferrer"
  assert.ok(footerSrc.includes('Cookie Preferences'));
  assert.ok(footerSrc.includes('href="/security-check" rel="noreferrer"'));

  // SecurityCheck: outbound links strip referrer
  assert.ok(scannerSrc.includes('rel="noreferrer"'));

  // PrivacyPolicy: accurate disclosure without false blanket claims
  assert.ok(privacySrc.includes('Meta Pixel'));
  assert.ok(privacySrc.includes('td_cookie_consent_v1'));
  assert.ok(privacySrc.includes('Manage Cookie Preferences'));
});

// 23. Pre-consent routes are never replayed when consent is granted later
test('23. Pre-consent visited routes are never replayed when Marketing consent is later granted', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', true);
  const undecided = getConsentPreferences({ storage, navigator: { globalPrivacyControl: false } });

  // User browses 3 routes before consenting
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, undecided);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, undecided);
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/services/vapt' }, undecided);
  assert.equal(h.fbqCalls.length, 0);

  // User grants consent while on /services/vapt
  const granted = acceptAllConsent({ storage });
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/services/vapt' }, granted);

  // Only 1 PageView for the current route, NOT 3
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);

  // Verify eligibility helper also reports correct reason cleanly
  const elig = evaluateMetaPixelEligibility({ hostname: 'techdefends.com', pathname: '/contact' }, granted);
  assert.equal(elig.eligible, true);
  assert.equal(elig.pixelId, '2175467999811760');
});

// 24. Documented disablePushState flag is set BEFORE fbevents.js loads to prevent automatic SPA duplicate PageViews
test('24. fbq.disablePushState is set true before fbevents.js loads and undocumented allowDuplicatePageViews is not set', () => {
  const storage = new MemoryStorage();
  const h = createMockHarness('techdefends.com', false);
  const granted = acceptAllConsent({ storage });

  // Trigger script load (before onload fires)
  syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted);
  assert.equal(h.injectedScripts.length, 1);
  // Critical: disablePushState MUST be true BEFORE fbevents.js executes so Meta skips hooking history.pushState
  assert.equal(h.win.fbq?.disablePushState, true);
  assert.equal((h.win.fbq as unknown as Record<string, unknown>)?.allowDuplicatePageViews, undefined);

  // Complete script load -> exactly 1 init and 1 initial PageView
  h.completeNextScriptLoad();
  assert.equal(h.win.fbq?.disablePushState, true);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'init').length, 1);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 1);

  // Subsequent SPA navigation -> still exactly 1 PageView per route change, 0 duplicate on unchanged route
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, true);
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/about' }, granted).tracked, false);
  assert.equal(syncAndTrackMetaPageView({ hostname: 'techdefends.com', pathname: '/' }, granted).tracked, true);
  assert.equal(h.fbqCalls.filter((c) => c[0] === 'trackSingle').length, 3);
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
