/**
 * Automated Verification Suite — TechDefends Meta Conversions API (CAPI),
 * Signed Consent Receipt, Narrow /api/meta/events, Backend-Confirmed Lead & SubmitApplication,
 * Idempotency, Retry/Error Handling, and Privacy Controls
 *
 * Strictly local & mocked: uses mocked Meta Graph API fetch transport and mocked mail senders.
 * Makes ZERO live network calls to graph.facebook.com, Microsoft Graph, or external services.
 */

import assert from 'node:assert/strict';
import http from 'node:http';

import {
  DEFAULT_META_GRAPH_API_VERSION,
  MetaCapiRuntimeConfig,
  buildSanitizedEventSourceUrl,
  isApprovedRouteForServerEvent,
  normalizeServerPathname,
  resolveServerSiteForHost,
} from './server/metaCapiConfig';
import {
  CONSENT_RECEIPT_COOKIE_NAME,
  __resetConsentRevocationsForTests,
  createSignedConsentReceipt,
  revokeConsentReceiptId,
  verifySignedConsentReceiptToken,
} from './server/consentReceipt';
import {
  META_MAX_EVENT_AGE_SECONDS,
  MetaCapiEventInput,
  MetaCapiService,
  MetaFetchLike,
  redactSensitiveText,
} from './server/metaCapiService';
import { createExpressApp } from './server';

process.env.TD_DISABLE_AUTO_LISTEN = 'true';

const TEST_SIGNING_SECRET = 'test_only_consent_receipt_signing_secret_32bytes_min_001';
const TEST_META_TOKEN = 'TEST_ONLY_MOCK_META_SYSTEM_USER_TOKEN_NEVER_LIVE_0001';
const SERVICES_DATASET_ID = '2175467999811760';
const ACADEMY_DATASET_ID = '1624096726151919';

function createTestConfig(overrides: Partial<MetaCapiRuntimeConfig> = {}): MetaCapiRuntimeConfig {
  const accessToken = overrides.accessToken !== undefined ? overrides.accessToken : TEST_META_TOKEN;
  return {
    accessToken,
    tokenConfigured: overrides.tokenConfigured !== undefined ? overrides.tokenConfigured : Boolean(accessToken),
    servicesDatasetId: SERVICES_DATASET_ID,
    academyDatasetId: ACADEMY_DATASET_ID,
    servicesTestEventCode: 'TEST31967',
    academyTestEventCode: 'TEST45249',
    testMode: false, // Default false during Phase 1
    graphApiVersion: DEFAULT_META_GRAPH_API_VERSION,
    trustProxyHops: 1,
    ...overrides,
  };
}

interface CapturedMetaRequest {
  url: string;
  headers: Record<string, string>;
  bodyRaw: string;
  bodyJson: Record<string, unknown>;
}

interface TestServerHandle {
  baseUrl: string;
  capturedMetaRequests: CapturedMetaRequest[];
  inquiryMailCalls: Array<{ subject: string; htmlContent: string }>;
  internshipMailCalls: Array<{ subject: string; htmlContent: string }>;
  metaCapiService: MetaCapiService;
  setInquiryMailFailure: (shouldFail: boolean) => void;
  setInternshipMailFailure: (shouldFail: boolean) => void;
  close: () => Promise<void>;
}

async function startTestServer(options?: {
  configOverrides?: Partial<MetaCapiRuntimeConfig>;
  metaFetchImpl?: MetaFetchLike;
  rateLimits?: {
    pageViewPerMinute?: number;
    contactPerMinute?: number;
    consentPer10Minutes?: number;
  };
}): Promise<TestServerHandle> {
  __resetConsentRevocationsForTests();

  const capturedMetaRequests: CapturedMetaRequest[] = [];
  const inquiryMailCalls: Array<{ subject: string; htmlContent: string }> = [];
  const internshipMailCalls: Array<{ subject: string; htmlContent: string }> = [];
  let failInquiryMail = false;
  let failInternshipMail = false;

  const config = createTestConfig(options?.configOverrides);

  const defaultFetch: MetaFetchLike = async (url, init) => {
    capturedMetaRequests.push({
      url,
      headers: init.headers,
      bodyRaw: init.body,
      bodyJson: JSON.parse(init.body) as Record<string, unknown>,
    });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          events_received: 1,
          messages: [],
          fbtrace_id: 'MockFbTrace12345',
        }),
    };
  };

  const metaCapiService = new MetaCapiService({
    config,
    fetchImpl: options?.metaFetchImpl || defaultFetch,
    maxRetries: 2,
    baseRetryDelayMs: 25,
    requestTimeoutMs: 2000,
    logger: { warn: () => {}, error: () => {} },
  });

  const { app } = createExpressApp({
    metaCapiConfig: config,
    metaCapiService,
    consentSecretOverride: TEST_SIGNING_SECRET,
    sendInquiryMail: async (subject, htmlContent) => {
      if (failInquiryMail) throw new Error('Simulated mail failure');
      inquiryMailCalls.push({ subject, htmlContent });
    },
    sendInternshipMail: async (subject, htmlContent) => {
      if (failInternshipMail) throw new Error('Simulated internship mail failure');
      internshipMailCalls.push({ subject, htmlContent });
    },
    rateLimits: options?.rateLimits,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    capturedMetaRequests,
    inquiryMailCalls,
    internshipMailCalls,
    metaCapiService,
    setInquiryMailFailure: (v: boolean) => {
      failInquiryMail = v;
    },
    setInternshipMailFailure: (v: boolean) => {
      failInternshipMail = v;
    },
    close: async () => {
      metaCapiService.dispose();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    },
  };
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  json: () => Record<string, unknown>;
}

async function rawRequest(
  baseUrl: string,
  method: 'GET' | 'POST',
  reqPath: string,
  options?: {
    host?: string;
    origin?: string;
    referer?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: string | Record<string, unknown>;
  }
): Promise<HttpResponse> {
  const url = new URL(reqPath, baseUrl);
  const bodyStr =
    typeof options?.body === 'string'
      ? options.body
      : options?.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;

  const headers: Record<string, string> = {
    'User-Agent': 'TechDefends-Verification-Agent/1.0',
    ...(options?.host ? { Host: options.host } : {}),
    ...(options?.origin ? { Origin: options.origin } : {}),
    ...(options?.referer ? { Referer: options.referer } : {}),
    ...(options?.cookie ? { Cookie: options.cookie } : {}),
    ...(bodyStr !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
    ...(options?.headers || {}),
  };

  return new Promise<HttpResponse>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            bodyText,
            json: () => JSON.parse(bodyText) as Record<string, unknown>,
          });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr !== undefined) {
      req.write(bodyStr);
    }
    req.end();
  });
}

function extractReceiptCookiePair(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const found = list.find((c) => c.startsWith(`${CONSENT_RECEIPT_COOKIE_NAME}=`));
  assert.ok(found, `Expected Set-Cookie for ${CONSENT_RECEIPT_COOKIE_NAME}`);
  return found.split(';')[0];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const tests: Array<{ name: string; fn: () => Promise<void> | void }> = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

// 1. Server host & route allowlist mapping
test('1. Server host & route mapping enforces Services/Academy separation and approved landing rules', () => {
  const cfg = createTestConfig();

  const servicesHost = resolveServerSiteForHost('techdefends.com', cfg);
  assert.equal(servicesHost?.site, 'services');
  assert.equal(servicesHost?.datasetId, SERVICES_DATASET_ID);

  const wwwHost = resolveServerSiteForHost('www.techdefends.com', cfg);
  assert.equal(wwwHost?.site, 'services');
  assert.equal(wwwHost?.datasetId, SERVICES_DATASET_ID);

  const academyHost = resolveServerSiteForHost('academy.techdefends.com', cfg);
  assert.equal(academyHost?.site, 'academy');
  assert.equal(academyHost?.datasetId, ACADEMY_DATASET_ID);

  const scannerHost = resolveServerSiteForHost('php2shell.techdefends.com', cfg);
  assert.equal(scannerHost?.site, 'services');
  assert.equal(scannerHost?.datasetId, SERVICES_DATASET_ID);
  assert.equal(scannerHost?.isScannerLandingHost, true);

  // Disallowed hosts fail closed
  for (const h of ['localhost:3000', '127.0.0.1', 'staging.techdefends.com', 'evil.com', 'ais-dev-abc.run.app']) {
    assert.equal(resolveServerSiteForHost(h, cfg), null, `Expected null for ${h}`);
  }

  // Task 1: Internship PageView & SubmitApplication on Academy ONLY
  assert.equal(isApprovedRouteForServerEvent(academyHost!, '/trainings/internship', 'PageView'), true);
  assert.equal(isApprovedRouteForServerEvent(academyHost!, '/trainings/internship', 'SubmitApplication'), true);
  assert.equal(isApprovedRouteForServerEvent(academyHost!, '/trainings/internship', 'Contact'), false);
  assert.equal(isApprovedRouteForServerEvent(servicesHost!, '/trainings/internship', 'PageView'), false);
  assert.equal(isApprovedRouteForServerEvent(servicesHost!, '/trainings/internship', 'SubmitApplication'), false);

  // Task 2: PHP2Shell landing PageView ONLY (never Contact/Lead/SubmitApplication, never subroutes)
  assert.equal(isApprovedRouteForServerEvent(servicesHost!, '/security-check', 'PageView'), true);
  assert.equal(isApprovedRouteForServerEvent(servicesHost!, '/security-check', 'Contact'), false);
  assert.equal(isApprovedRouteForServerEvent(servicesHost!, '/security-check/report', 'PageView'), false);
  assert.equal(isApprovedRouteForServerEvent(scannerHost!, '/', 'PageView'), true);
  assert.equal(isApprovedRouteForServerEvent(scannerHost!, '/', 'Contact'), false);
  assert.equal(isApprovedRouteForServerEvent(scannerHost!, '/scan', 'PageView'), false);
  assert.equal(isApprovedRouteForServerEvent(academyHost!, '/security-check', 'PageView'), false);

  // Pathname sanitizer rejects query/hash/traversal; canonical event_source_url builds clean HTTPS URLs
  assert.equal(normalizeServerPathname('/security-check?target=https://victim.example'), null);
  assert.equal(normalizeServerPathname('/security-check#secret'), null);
  assert.equal(normalizeServerPathname('/../etc/passwd'), null);
  assert.equal(normalizeServerPathname('/Security-Check/'), '/security-check');
  assert.equal(
    buildSanitizedEventSourceUrl(servicesHost!.canonicalHost, '/security-check'),
    'https://techdefends.com/security-check'
  );
  assert.equal(
    buildSanitizedEventSourceUrl(scannerHost!.canonicalHost, '/'),
    'https://php2shell.techdefends.com/'
  );
});

// 2. Signed consent receipt unit tests: host binding, tampering, expiry, revocation
test('2. Signed consent receipt validates HMAC, exact host binding, expiry, tampering, and revocation', () => {
  __resetConsentRevocationsForTests();

  const created = createSignedConsentReceipt('techdefends.com', {
    nowSec: 1_700_000_000,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.ok(created, 'Expected signed consent receipt');

  const valid = verifySignedConsentReceiptToken(created.token, 'techdefends.com', {
    nowSec: 1_700_000_005,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.payload?.h, 'techdefends.com');
  assert.equal(valid.payload?.m, true);

  // Wrong host rejected (techdefends.com receipt MUST NOT work on academy or php2shell)
  const wrongHostAcademy = verifySignedConsentReceiptToken(created.token, 'academy.techdefends.com', {
    nowSec: 1_700_000_005,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(wrongHostAcademy.valid, false);
  assert.equal(wrongHostAcademy.reason, 'wrong_host');

  const wrongHostScanner = verifySignedConsentReceiptToken(created.token, 'php2shell.techdefends.com', {
    nowSec: 1_700_000_005,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(wrongHostScanner.valid, false);
  assert.equal(wrongHostScanner.reason, 'wrong_host');

  // Tampered signature rejected
  const [bodyPart, sigPart] = created.token.split('.');
  const tamperedSig = `${sigPart.slice(0, -2)}AA`;
  const tampered = verifySignedConsentReceiptToken(`${bodyPart}.${tamperedSig}`, 'techdefends.com', {
    nowSec: 1_700_000_005,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, 'invalid_signature');

  // Expired receipt rejected
  const expired = verifySignedConsentReceiptToken(created.token, 'techdefends.com', {
    nowSec: created.payload.exp + 10,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'expired');

  // Revoked receipt rejected immediately
  revokeConsentReceiptId(created.payload.jti, created.payload.exp);
  const revoked = verifySignedConsentReceiptToken(created.token, 'techdefends.com', {
    nowSec: 1_700_000_005,
    secretOverride: TEST_SIGNING_SECRET,
  });
  assert.equal(revoked.valid, false);
  assert.equal(revoked.reason, 'revoked');
});

// 3. HTTP Consent lifecycle: host-only HttpOnly SameSite=Lax Secure cookie, GPC, revocation
test('3. /api/consent/preferences issues host-only HttpOnly SameSite=Lax Secure cookie, enforces GPC, and revokes cleanly', async () => {
  const srv = await startTestServer();
  try {
    // Grant marketing consent on techdefends.com (HTTPS via X-Forwarded-Proto)
    const grantRes = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      headers: { 'X-Forwarded-Proto': 'https' },
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    assert.equal(grantRes.status, 200);
    assert.equal(grantRes.json().serverConsentVerified, true);

    const setCookieRaw = Array.isArray(grantRes.headers['set-cookie'])
      ? grantRes.headers['set-cookie'][0]
      : grantRes.headers['set-cookie'] || '';
    assert.ok(setCookieRaw.includes(`${CONSENT_RECEIPT_COOKIE_NAME}=`));
    assert.ok(setCookieRaw.includes('HttpOnly'));
    assert.ok(setCookieRaw.includes('SameSite=Lax'));
    assert.ok(setCookieRaw.includes('Secure'));
    // MUST be host-only (no Domain= attribute!)
    assert.equal(/;\s*Domain=/i.test(setCookieRaw), false, 'Consent receipt cookie must be host-only (no Domain=)');

    const cookiePair = extractReceiptCookiePair(grantRes.headers['set-cookie']);

    // GET /api/consent/status verifies on matching host
    const statusOk = await rawRequest(srv.baseUrl, 'GET', '/api/consent/status', {
      host: 'techdefends.com',
      cookie: cookiePair,
    });
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.json().serverConsentVerified, true);

    // Same cookie on academy.techdefends.com MUST fail verification (host-bound!)
    const statusWrongHost = await rawRequest(srv.baseUrl, 'GET', '/api/consent/status', {
      host: 'academy.techdefends.com',
      cookie: cookiePair,
    });
    assert.equal(statusWrongHost.status, 200);
    assert.equal(statusWrongHost.json().serverConsentVerified, false);

    // Sec-GPC: 1 blocks consent grant and invalidates status
    const gpcGrant = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      headers: { 'Sec-GPC': '1' },
      body: { marketing: true, analytics: true, source: 'banner' },
    });
    assert.equal(gpcGrant.status, 200);
    assert.equal(gpcGrant.json().serverConsentVerified, false);
    assert.equal(gpcGrant.json().reason, 'gpc_active');

    // Withdraw consent -> clears cookie and revokes receipt JTI
    const revokeRes = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { marketing: false, analytics: false, source: 'preferences' },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json().serverConsentVerified, false);

    // Replaying old cookie after revocation MUST fail
    const replayStatus = await rawRequest(srv.baseUrl, 'GET', '/api/consent/status', {
      host: 'techdefends.com',
      cookie: cookiePair,
    });
    assert.equal(replayStatus.json().serverConsentVerified, false);
  } finally {
    await srv.close();
  }
});

// 4. Narrow /api/meta/events endpoint: PageView & Contact only, strict schema, origin, PII rejection, rate limit, replay dedup
test('4. Narrow POST /api/meta/events accepts PageView/Contact with valid receipt & rejects conversions, PII, unknown fields, cross-origin, oversized payloads', async () => {
  const srv = await startTestServer({
    rateLimits: { pageViewPerMinute: 20, contactPerMinute: 4, consentPer10Minutes: 30 },
  });
  try {
    // Obtain valid receipt on techdefends.com
    const grantRes = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const cookiePair = extractReceiptCookiePair(grantRes.headers['set-cookie']);

    // Valid Services PageView
    const pvRes = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: `${cookiePair}; _fbp=fb.1.1700000000000.987654321`,
      headers: { 'X-Forwarded-For': '203.0.113.42' },
      body: { eventName: 'PageView', eventId: 'td_pv_services_valid_0001', pathname: '/services/vapt' },
    });
    assert.equal(pvRes.status, 202);
    assert.equal(pvRes.json().accepted, true);
    assert.equal(srv.capturedMetaRequests.length, 1);

    // Verify Graph API URL version, Dataset ID, Authorization Bearer header (never in URL), NO test_event_code, ZERO PII
    const req1 = srv.capturedMetaRequests[0];
    assert.equal(
      req1.url,
      `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/${SERVICES_DATASET_ID}/events`
    );
    assert.equal(req1.url.includes(TEST_META_TOKEN), false, 'Token must NEVER appear in request URL');
    assert.equal(req1.headers.Authorization, `Bearer ${TEST_META_TOKEN}`);
    assert.equal(req1.bodyJson.test_event_code, undefined, 'test_event_code must NOT be sent when META_CAPI_TEST_MODE=false');
    const data1 = (req1.bodyJson.data as Array<Record<string, unknown>>)[0];
    assert.equal(data1.event_name, 'PageView');
    assert.equal(data1.event_id, 'td_pv_services_valid_0001');
    assert.equal(data1.action_source, 'website');
    assert.equal(data1.event_source_url, 'https://techdefends.com/services/vapt');
    const ud1 = data1.user_data as Record<string, unknown>;
    assert.equal(ud1.client_user_agent, 'TechDefends-Verification-Agent/1.0');
    assert.equal(ud1.fbp, 'fb.1.1700000000000.987654321');
    assert.equal(ud1.client_ip_address, '203.0.113.42');
    assert.equal(ud1.em, undefined);
    assert.equal(ud1.ph, undefined);
    assert.equal(ud1.fn, undefined);
    assert.equal(data1.custom_data, undefined);

    // Replay same eventId -> deduplicated (no second Meta API call)
    const pvReplay = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_services_valid_0001', pathname: '/services/vapt' },
    });
    assert.equal(pvReplay.status, 202);
    assert.equal(pvReplay.json().deduplicated, true);
    assert.equal(pvReplay.json().deliveryStatus, 'deduplicated');
    assert.equal(srv.capturedMetaRequests.length, 1);

    // Valid PHP2Shell Landing PageView on techdefends.com/security-check
    const scannerPv = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_scanner_landing_001', pathname: '/security-check' },
    });
    assert.equal(scannerPv.status, 202);
    assert.equal(srv.capturedMetaRequests.length, 2);
    assert.equal(
      (srv.capturedMetaRequests[1].bodyJson.data as Array<Record<string, unknown>>)[0].event_source_url,
      'https://techdefends.com/security-check'
    );

    // Reject Contact on /security-check (Task 2: PageView ONLY)
    const scannerContact = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'Contact', eventId: 'td_ct_scanner_blocked_001', pathname: '/security-check', contactChannel: 'whatsapp' },
    });
    assert.equal(scannerContact.status, 403);

    // Reject scanner subroutes
    const scannerSub = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_scanner_sub_00001', pathname: '/security-check/report' },
    });
    assert.equal(scannerSub.status, 403);

    // Reject Lead, SubmitApplication, Purchase, CompleteRegistration, custom events on /api/meta/events
    for (const forbiddenEvent of ['Lead', 'SubmitApplication', 'Purchase', 'CompleteRegistration', 'CustomHack']) {
      const r = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: cookiePair,
        body: { eventName: forbiddenEvent, eventId: `td_bad_${forbiddenEvent}_0001`, pathname: '/contact' },
      });
      assert.equal(r.status, 400, `Expected 400 for forbidden eventName ${forbiddenEvent}`);
    }

    // Reject unknown / sensitive / client-controlled fields (datasetId, pixelId, token, url, email, phone, user_data, custom_data)
    const maliciousPayloads: Array<Record<string, unknown>> = [
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000001', pathname: '/', datasetId: ACADEMY_DATASET_ID },
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000002', pathname: '/', pixelId: ACADEMY_DATASET_ID },
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000003', pathname: '/', event_source_url: 'https://evil.com/' },
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000004', pathname: '/', email: 'user@example.com' },
      { eventName: 'Contact', eventId: 'td_ct_bad_field_0000005', pathname: '/contact', contactChannel: 'phone', phone: '+919876543210' },
      { eventName: 'Contact', eventId: 'td_ct_bad_field_0000006', pathname: '/contact', contactChannel: 'whatsapp', href: 'https://wa.me/919999999999' },
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000007', pathname: '/', user_data: { em: 'abc' } },
      { eventName: 'PageView', eventId: 'td_pv_bad_field_0000008', pathname: '/', custom_data: { value: 99 } },
    ];
    for (const payload of maliciousPayloads) {
      const r = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: cookiePair,
        body: payload,
      });
      assert.equal(r.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
    }

    // Reject missing consent receipt
    const noCookie = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      body: { eventName: 'PageView', eventId: 'td_pv_no_cookie_0000001', pathname: '/about' },
    });
    assert.equal(noCookie.status, 403);

    // Reject cross-origin request
    const crossOrigin = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://evil.example',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_cross_origin_0001', pathname: '/about' },
    });
    assert.equal(crossOrigin.status, 403);

    // Reject oversized >4KB payload
    const oversized = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: JSON.stringify({ eventName: 'PageView', eventId: 'td_pv_oversized_0000001', pathname: '/' + 'a'.repeat(5000) }),
    });
    assert.equal(oversized.status, 413);

    // Rate limit enforcement for Contact (configured to 3/min in this test server)
    for (let i = 1; i <= 3; i += 1) {
      const ok = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: cookiePair,
        body: { eventName: 'Contact', eventId: `td_ct_ratelimit_00000${i}`, pathname: '/contact', contactChannel: 'whatsapp' },
      });
      assert.equal(ok.status, 202);
    }
    const limited = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'Contact', eventId: 'td_ct_ratelimit_000004', pathname: '/contact', contactChannel: 'whatsapp' },
    });
    assert.equal(limited.status, 429);
  } finally {
    await srv.close();
  }
});

// 5. PHP2Shell subdomain landing page (php2shell.techdefends.com/) CAPI PageView -> Services Dataset
test('5. php2shell.techdefends.com/ sends CAPI PageView to Services Dataset 2175467999811760 and rejects subpaths/Contact', async () => {
  const srv = await startTestServer();
  try {
    const grantRes = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'php2shell.techdefends.com',
      origin: 'https://php2shell.techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    assert.equal(grantRes.status, 200);
    const cookiePair = extractReceiptCookiePair(grantRes.headers['set-cookie']);

    const pvRes = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'php2shell.techdefends.com',
      origin: 'https://php2shell.techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_php2shell_root_01', pathname: '/' },
    });
    assert.equal(pvRes.status, 202);
    assert.equal(srv.capturedMetaRequests.length, 1);
    assert.equal(
      srv.capturedMetaRequests[0].url,
      `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/${SERVICES_DATASET_ID}/events`
    );
    const data = (srv.capturedMetaRequests[0].bodyJson.data as Array<Record<string, unknown>>)[0];
    assert.equal(data.event_source_url, 'https://php2shell.techdefends.com/');
    assert.equal(data.event_name, 'PageView');

    // Scanner subpath rejected
    const badPath = await rawRequest(srv.baseUrl, 'POST', '/api/meta/events', {
      host: 'php2shell.techdefends.com',
      origin: 'https://php2shell.techdefends.com',
      cookie: cookiePair,
      body: { eventName: 'PageView', eventId: 'td_pv_php2shell_sub_002', pathname: '/results' },
    });
    assert.equal(badPath.status, 403);
    assert.equal(srv.capturedMetaRequests.length, 1);
  } finally {
    await srv.close();
  }
});

// 6. Backend-confirmed Lead (/api/inquiry) on Services & Academy + Idempotency-Key + zero PII + failure isolation
test('6. /api/inquiry fires Lead ONLY on confirmed backend acceptance, honors Idempotency-Key, sends zero PII, and isolates Meta failures', async () => {
  const srv = await startTestServer();
  try {
    // Grant consent on Services and Academy separately (host-only cookies!)
    const servicesGrant = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const servicesCookie = extractReceiptCookiePair(servicesGrant.headers['set-cookie']);

    const academyGrant = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const academyCookie = extractReceiptCookiePair(academyGrant.headers['set-cookie']);

    // 6a. Validation failure (400) -> ZERO CAPI events
    const badForm = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: servicesCookie,
      body: { name: 'Only Name' },
    });
    assert.equal(badForm.status, 400);
    assert.equal(srv.capturedMetaRequests.length, 0);

    // 6b. Backend mail failure (500) -> ZERO CAPI events
    srv.setInquiryMailFailure(true);
    const mailFail = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: servicesCookie,
      headers: { 'Idempotency-Key': 'td_lead_req_mail_fail_001' },
      body: { name: 'Alice', email: 'alice@example.com', phone: '+919999999999', message: 'Need VAPT', sourcePage: '/contact' },
    });
    assert.equal(mailFail.status, 500);
    assert.equal(srv.capturedMetaRequests.length, 0);
    srv.setInquiryMailFailure(false);

    // 6c. Confirmed Services inquiry -> 1 email, 1 Services CAPI Lead, matching eventId, ZERO PII in Meta payload
    const okServices = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: servicesCookie,
      headers: { 'Idempotency-Key': 'td_lead_req_services_001' },
      body: {
        name: 'Alice Sensitive',
        email: 'alice.secret@example.com',
        phone: '+919876543210',
        service: 'VAPT',
        message: 'Confidential enterprise security scope',
        sourcePage: '/contact',
      },
    });
    assert.equal(okServices.status, 200);
    const okServicesJson = okServices.json();
    assert.equal(okServicesJson.success, true);
    const servicesMetaTracking = okServicesJson.metaTracking as Record<string, unknown>;
    assert.equal(servicesMetaTracking.eligible, true);
    assert.equal(servicesMetaTracking.eventName, 'Lead');
    assert.equal(typeof servicesMetaTracking.eventId, 'string');
    assert.equal(srv.inquiryMailCalls.length, 1);
    assert.equal(srv.capturedMetaRequests.length, 1);
    assert.equal(
      srv.capturedMetaRequests[0].url,
      `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/${SERVICES_DATASET_ID}/events`
    );
    const rawMetaBody = srv.capturedMetaRequests[0].bodyRaw;
    assert.equal(rawMetaBody.includes('Alice'), false);
    assert.equal(rawMetaBody.includes('alice.secret@example.com'), false);
    assert.equal(rawMetaBody.includes('9876543210'), false);
    assert.equal(rawMetaBody.includes('Confidential'), false);

    // 6d. Duplicate POST with same Idempotency-Key -> NO second email, NO second CAPI, SAME eventId returned!
    const dupServices = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: servicesCookie,
      headers: { 'Idempotency-Key': 'td_lead_req_services_001' },
      body: {
        name: 'Alice Sensitive',
        email: 'alice.secret@example.com',
        phone: '+919876543210',
        service: 'VAPT',
        message: 'Confidential enterprise security scope',
        sourcePage: '/contact',
      },
    });
    assert.equal(dupServices.status, 200);
    assert.equal((dupServices.json().metaTracking as Record<string, unknown>).eventId, servicesMetaTracking.eventId);
    assert.equal(srv.inquiryMailCalls.length, 1);
    assert.equal(srv.capturedMetaRequests.length, 1);

    // 6e. Confirmed Academy course counseling inquiry -> Academy Dataset 1624096726151919
    const okAcademy = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      cookie: academyCookie,
      headers: { 'Idempotency-Key': 'td_lead_req_academy_001' },
      body: {
        name: 'Student One',
        email: 'student@example.com',
        phone: '+919811111111',
        course: 'DevOps Master Program',
        sourcePage: '/courses/devops-master-program',
      },
    });
    assert.equal(okAcademy.status, 200);
    assert.equal(srv.capturedMetaRequests.length, 2);
    assert.equal(
      srv.capturedMetaRequests[1].url,
      `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/${ACADEMY_DATASET_ID}/events`
    );
    const academyData = (srv.capturedMetaRequests[1].bodyJson.data as Array<Record<string, unknown>>)[0];
    assert.equal(academyData.event_name, 'Lead');
    assert.equal(academyData.event_source_url, 'https://academy.techdefends.com/courses/devops-master-program');

    // 6f. Inquiry WITHOUT Marketing consent still succeeds (200) for user, sends email, sends ZERO Meta CAPI events!
    const noConsentInquiry = await rawRequest(srv.baseUrl, 'POST', '/api/inquiry', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      headers: { 'Idempotency-Key': 'td_lead_req_noconsent_001' },
      body: {
        name: 'No Consent User',
        email: 'noconsent@example.com',
        phone: '+919800000000',
        message: 'Hello',
        sourcePage: '/contact',
      },
    });
    assert.equal(noConsentInquiry.status, 200);
    assert.equal((noConsentInquiry.json().metaTracking as Record<string, unknown>).eligible, false);
    assert.equal(srv.capturedMetaRequests.length, 2);
  } finally {
    await srv.close();
  }
});

// 7. Task 1 Backend-confirmed SubmitApplication (/api/internship-application) on Academy ONLY + zero applicant PII
test('7. /api/internship-application sends SubmitApplication ONLY on Academy host, with zero PII, idempotency, and Meta-outage resilience', async () => {
  // Simulate Meta API outage to verify form STILL returns 200!
  let metaFailOnce = false;
  const captured: CapturedMetaRequest[] = [];
  const srv = await startTestServer({
    metaFetchImpl: async (url, init) => {
      captured.push({ url, headers: init.headers, bodyRaw: init.body, bodyJson: JSON.parse(init.body) });
      if (metaFailOnce) {
        metaFailOnce = false;
        return { ok: false, status: 503, text: async () => JSON.stringify({ error: { message: 'Temporary Meta Outage', code: 2 } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ events_received: 1, messages: [], fbtrace_id: 'TraceApp1' }) };
    },
  });

  try {
    const academyGrant = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const academyCookie = extractReceiptCookiePair(academyGrant.headers['set-cookie']);

    const servicesGrant = await rawRequest(srv.baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const servicesCookie = extractReceiptCookiePair(servicesGrant.headers['set-cookie']);

    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const validAppBody = {
      fullName: 'Priya Applicant Secret',
      email: 'priya.applicant@college.edu',
      phone: '+919876500001',
      cityState: 'Pune, Maharashtra',
      collegeName: 'MIT World Peace University',
      degree: 'B.Tech CSE',
      branch: 'Computer Science',
      yearOfStudy: 'Final Year',
      domain: 'SOC Analyst Track',
      mode: 'Online',
      duration: '3 Months',
      startDate: futureDate,
      statementOfPurpose: 'Secret personal motivation statement',
    };

    // 7a. Academy Internship confirmed submission -> Academy Dataset SubmitApplication, ZERO PII
    const okApp = await rawRequest(srv.baseUrl, 'POST', '/api/internship-application', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      cookie: academyCookie,
      headers: { 'Idempotency-Key': 'td_app_req_academy_0001' },
      body: validAppBody,
    });
    assert.equal(okApp.status, 200);
    const appJson = okApp.json();
    assert.equal(appJson.success, true);
    const appMeta = appJson.metaTracking as Record<string, unknown>;
    assert.equal(appMeta.eligible, true);
    assert.equal(appMeta.eventName, 'SubmitApplication');
    assert.equal(typeof appMeta.eventId, 'string');
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0].url,
      `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/${ACADEMY_DATASET_ID}/events`
    );
    const payloadStr = captured[0].bodyRaw;
    for (const secret of ['Priya', 'priya.applicant@college.edu', '9876500001', 'MIT World Peace', 'B.Tech', 'motivation']) {
      assert.equal(payloadStr.includes(secret), false, `Applicant PII "${secret}" must NEVER be sent to Meta`);
    }
    const eventRow = (captured[0].bodyJson.data as Array<Record<string, unknown>>)[0];
    assert.equal(eventRow.event_name, 'SubmitApplication');
    assert.equal(eventRow.event_id, appMeta.eventId);
    assert.equal(eventRow.event_source_url, 'https://academy.techdefends.com/trainings/internship');

    // 7b. Repeat POST with same Idempotency-Key -> deduplicated (no 2nd mail, no 2nd CAPI)
    const dupApp = await rawRequest(srv.baseUrl, 'POST', '/api/internship-application', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      cookie: academyCookie,
      headers: { 'Idempotency-Key': 'td_app_req_academy_0001' },
      body: validAppBody,
    });
    assert.equal(dupApp.status, 200);
    assert.equal((dupApp.json().metaTracking as Record<string, unknown>).eventId, appMeta.eventId);
    assert.equal(srv.internshipMailCalls.length, 1);
    assert.equal(captured.length, 1);

    // 7c. Meta API outage MUST NOT fail applicant's form submission (still returns 200)
    metaFailOnce = true;
    const outageApp = await rawRequest(srv.baseUrl, 'POST', '/api/internship-application', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      cookie: academyCookie,
      headers: { 'Idempotency-Key': 'td_app_req_outage_0002' },
      body: { ...validAppBody, email: 'second.applicant@college.edu' },
    });
    assert.equal(outageApp.status, 200);
    assert.equal(outageApp.json().success, true);
    // Allow queued retry to succeed with exact same event_id & event_time
    await sleep(80);
    assert.ok(captured.length >= 3, 'Expected initial 503 attempt plus successful retry');
    const initialAttemptEvent = (captured[1].bodyJson.data as Array<Record<string, unknown>>)[0];
    const retryAttemptEvent = (captured[2].bodyJson.data as Array<Record<string, unknown>>)[0];
    assert.equal(initialAttemptEvent.event_id, retryAttemptEvent.event_id);
    assert.equal(initialAttemptEvent.event_time, retryAttemptEvent.event_time);

    // 7d. Services host MUST NEVER emit SubmitApplication
    const countBeforeServices = captured.length;
    const servicesApp = await rawRequest(srv.baseUrl, 'POST', '/api/internship-application', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      cookie: servicesCookie,
      headers: { 'Idempotency-Key': 'td_app_req_services_003' },
      body: { ...validAppBody, email: 'third.applicant@college.edu' },
    });
    assert.equal(servicesApp.status, 200);
    assert.equal((servicesApp.json().metaTracking as Record<string, unknown>).eligible, false);
    assert.equal(captured.length, countBeforeServices);
  } finally {
    await srv.close();
  }
});

// 8. Retry policy, permanent 4xx no-retry, 7-day stale expiry, consent withdrawal retry suppression, response inspection & redaction
test('8. CAPI retry policy handles transient backoff, permanent 4xx no-retry, 7-day stale expiry, consent revocation suppression, and redaction', async () => {
  __resetConsentRevocationsForTests();

  const makeEvent = (overrides: Partial<MetaCapiEventInput> = {}): MetaCapiEventInput => ({
    site: 'services',
    datasetId: SERVICES_DATASET_ID,
    eventName: 'PageView',
    eventId: 'td_pv_retry_test_000001',
    eventTime: Math.floor(Date.now() / 1000),
    eventSourceUrl: 'https://techdefends.com/',
    clientUserAgent: 'TestAgent/1.0',
    receiptJti: 'jti_test_retry_001',
    receiptExp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  });

  // 8a. Permanent 401/403/400 error MUST NOT auto-retry
  let permCalls = 0;
  const permService = new MetaCapiService({
    config: createTestConfig(),
    fetchImpl: async () => {
      permCalls += 1;
      return {
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: 'Invalid OAuth token', code: 190, fbtrace_id: 'TracePerm401' } }),
      };
    },
    maxRetries: 3,
    baseRetryDelayMs: 20,
    logger: { warn: () => {}, error: () => {} },
  });
  const permRes = await permService.dispatchEvent(makeEvent({ eventId: 'td_pv_perm_401_0000001' }));
  assert.equal(permRes.status, 'rejected_permanent');
  assert.equal(permRes.httpStatus, 401);
  assert.equal(permRes.errorCode, 190);
  assert.equal(permRes.fbtraceId, 'TracePerm401');
  await sleep(60);
  assert.equal(permCalls, 1, 'Permanent 4xx error must NEVER auto-retry');
  permService.dispose();

  // 8b. Stale event older than 7 days MUST expire without sending or mutating event_time
  let staleCalls = 0;
  const staleService = new MetaCapiService({
    config: createTestConfig(),
    fetchImpl: async () => {
      staleCalls += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ events_received: 1 }) };
    },
    logger: { warn: () => {}, error: () => {} },
  });
  const staleRes = await staleService.dispatchEvent(
    makeEvent({
      eventId: 'td_pv_stale_7days_00001',
      eventTime: Math.floor(Date.now() / 1000) - (META_MAX_EVENT_AGE_SECONDS + 600),
    })
  );
  assert.equal(staleRes.status, 'expired_stale_event');
  assert.equal(staleCalls, 0);

  // 8c. Consent withdrawal immediately suppresses queued unsent retries
  let suppressCalls = 0;
  const suppressService = new MetaCapiService({
    config: createTestConfig(),
    fetchImpl: async () => {
      suppressCalls += 1;
      return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    },
    maxRetries: 3,
    baseRetryDelayMs: 60,
    logger: { warn: () => {}, error: () => {} },
  });
  const queuedRes = await suppressService.dispatchEvent(
    makeEvent({ eventId: 'td_pv_suppress_retry_01', receiptJti: 'jti_revoke_me_001' })
  );
  assert.equal(queuedRes.status, 'queued_for_retry');
  assert.equal(suppressService.getPendingRetryCount(), 1);

  // User withdraws consent -> revoke JTI and suppress pending retries
  revokeConsentReceiptId('jti_revoke_me_001', Math.floor(Date.now() / 1000) + 3600);
  const cancelledCount = suppressService.suppressRetriesForReceipt('jti_revoke_me_001');
  assert.equal(cancelledCount, 1);
  assert.equal(suppressService.getPendingRetryCount(), 0);
  await sleep(120);
  assert.equal(suppressCalls, 1, 'Withdrawn consent must prevent any further queued retries');
  suppressService.dispose();

  // 8d. test_event_code attaches ONLY when testMode === true (Phase 2 readiness check — mocked locally)
  const testModeBodies: Array<Record<string, unknown>> = [];
  const testModeService = new MetaCapiService({
    config: createTestConfig({ testMode: true }),
    fetchImpl: async (_url, init) => {
      testModeBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ events_received: 1, messages: [], fbtrace_id: 'TraceTM' }) };
    },
    logger: { warn: () => {}, error: () => {} },
  });
  await testModeService.dispatchEvent(makeEvent({ site: 'services', datasetId: SERVICES_DATASET_ID, eventId: 'td_pv_testmode_srv_0001' }));
  await testModeService.dispatchEvent(makeEvent({ site: 'academy', datasetId: ACADEMY_DATASET_ID, eventId: 'td_pv_testmode_aca_0001' }));
  assert.equal(testModeBodies[0].test_event_code, 'TEST31967');
  assert.equal(testModeBodies[1].test_event_code, 'TEST45249');

  // 8e. Log redaction scrubs tokens, Bearer headers, emails, and IP addresses
  const rawLog = `Failed Bearer ${TEST_META_TOKEN} access_token=${TEST_META_TOKEN} user=alice@example.com ip=203.0.113.55`;
  const redacted = redactSensitiveText(rawLog, TEST_META_TOKEN);
  assert.equal(redacted.includes(TEST_META_TOKEN), false);
  assert.equal(redacted.includes('alice@example.com'), false);
  assert.equal(redacted.includes('203.0.113.55'), false);
});

// 9. Placeholder / unconfigured token skips Meta API safely without crashing
test('9. Unconfigured/placeholder META_CAPI_TOKEN skips live Meta API dispatch cleanly without error', async () => {
  let called = 0;
  const service = new MetaCapiService({
    config: createTestConfig({ accessToken: null, tokenConfigured: false }),
    fetchImpl: async () => {
      called += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    logger: { warn: () => {}, error: () => {} },
  });
  const res = await service.dispatchEvent({
    site: 'services',
    datasetId: SERVICES_DATASET_ID,
    eventName: 'PageView',
    eventId: 'td_pv_no_token_0000001',
    eventTime: Math.floor(Date.now() / 1000),
    eventSourceUrl: 'https://techdefends.com/',
    clientUserAgent: 'TestAgent/1.0',
    receiptJti: 'jti_no_token_001',
    receiptExp: Math.floor(Date.now() / 1000) + 3600,
  });
  assert.equal(res.status, 'skipped_unconfigured_token');
  assert.equal(called, 0);
});

// 10. Concurrent in-flight deduplication, host normalization, and fallback fingerprint idempotency
test('10. Concurrent in-flight duplicate POSTs coalesce cleanly across /api/meta/events, /api/inquiry, and /api/internship-application', async () => {
  const captured: CapturedMetaRequest[] = [];
  let inquiryMailCount = 0;
  let internshipMailCount = 0;

  const config = createTestConfig();
  const metaCapiService = new MetaCapiService({
    config,
    fetchImpl: async (url, init) => {
      await sleep(35);
      captured.push({ url, headers: init.headers, bodyRaw: init.body, bodyJson: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ events_received: 1, messages: [], fbtrace_id: 'TraceConc' }) };
    },
    logger: { warn: () => {}, error: () => {} },
  });

  const { app } = createExpressApp({
    metaCapiConfig: config,
    metaCapiService,
    consentSecretOverride: TEST_SIGNING_SECRET,
    sendInquiryMail: async () => {
      await sleep(40);
      inquiryMailCount += 1;
    },
    sendInternshipMail: async () => {
      await sleep(40);
      internshipMailCount += 1;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const servicesGrant = await rawRequest(baseUrl, 'POST', '/api/consent/preferences', {
      host: 'techdefends.com',
      origin: 'https://techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const servicesCookie = extractReceiptCookiePair(servicesGrant.headers['set-cookie']);

    const academyGrant = await rawRequest(baseUrl, 'POST', '/api/consent/preferences', {
      host: 'academy.techdefends.com',
      origin: 'https://academy.techdefends.com',
      body: { marketing: true, analytics: false, source: 'banner' },
    });
    const academyCookie = extractReceiptCookiePair(academyGrant.headers['set-cookie']);

    // 10a. Concurrent duplicate /api/meta/events with exact same eventId -> 1 Meta call, 1 deduplicated
    const [pv1, pv2] = await Promise.all([
      rawRequest(baseUrl, 'POST', '/api/meta/events', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        body: { eventName: 'PageView', eventId: 'td_pv_concurrent_000001', pathname: '/about' },
      }),
      rawRequest(baseUrl, 'POST', '/api/meta/events', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        body: { eventName: 'PageView', eventId: 'td_pv_concurrent_000001', pathname: '/about' },
      }),
    ]);
    assert.equal(pv1.status, 202);
    assert.equal(pv2.status, 202);
    assert.equal(captured.length, 1, 'Concurrent duplicate /api/meta/events must send exactly 1 CAPI request');
    assert.ok(pv1.json().deduplicated === true || pv2.json().deduplicated === true);

    // 10b. Concurrent duplicate /api/inquiry with same Idempotency-Key (even with mixed-case host + port) -> 1 mail, 1 CAPI, identical eventId
    const [inq1, inq2] = await Promise.all([
      rawRequest(baseUrl, 'POST', '/api/inquiry', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        headers: { 'Idempotency-Key': 'td_ct_concurrent_lead_01' },
        body: { name: 'Race Tester', email: 'race@example.com', phone: '+919999900001', message: 'Test', sourcePage: '/contact' },
      }),
      rawRequest(baseUrl, 'POST', '/api/inquiry', {
        host: 'TECHDEFENDS.COM:443',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        headers: { 'Idempotency-Key': 'td_ct_concurrent_lead_01' },
        body: { name: 'Race Tester', email: 'race@example.com', phone: '+919999900001', message: 'Test', sourcePage: '/contact' },
      }),
    ]);
    assert.equal(inq1.status, 200);
    assert.equal(inq2.status, 200);
    assert.equal(inquiryMailCount, 1, 'Concurrent duplicate /api/inquiry must send exactly 1 email');
    assert.equal(captured.length, 2, 'Concurrent duplicate /api/inquiry must dispatch exactly 1 Lead CAPI event');
    assert.equal(
      (inq1.json().metaTracking as Record<string, unknown>).eventId,
      (inq2.json().metaTracking as Record<string, unknown>).eventId
    );

    // 10c. Fallback SHA-256 fingerprint deduplication (no Idempotency-Key header)
    const fpBody = { name: 'No Key User', email: 'nokey@example.com', phone: '+919999900002', message: 'Same payload', sourcePage: '/contact' };
    const [fp1, fp2] = await Promise.all([
      rawRequest(baseUrl, 'POST', '/api/inquiry', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        body: fpBody,
      }),
      rawRequest(baseUrl, 'POST', '/api/inquiry', {
        host: 'techdefends.com',
        origin: 'https://techdefends.com',
        cookie: servicesCookie,
        body: fpBody,
      }),
    ]);
    assert.equal(fp1.status, 200);
    assert.equal(fp2.status, 200);
    assert.equal(inquiryMailCount, 2, 'Fallback fingerprint must deduplicate concurrent identical inquiries');
    assert.equal(captured.length, 3);
    assert.equal(
      (fp1.json().metaTracking as Record<string, unknown>).eventId,
      (fp2.json().metaTracking as Record<string, unknown>).eventId
    );

    // 10d. Concurrent duplicate /api/internship-application on Academy -> 1 mail, 1 SubmitApplication CAPI, identical eventId
    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const appBody = {
      fullName: 'Concurrent Student',
      email: 'conc.student@college.edu',
      phone: '+919999900003',
      collegeName: 'Test Institute',
      degree: 'B.Tech',
      branch: 'CS',
      yearOfStudy: 'Final Year',
      domain: 'VAPT Track',
      mode: 'Online',
      duration: '3 Months',
      startDate: futureDate,
      statementOfPurpose: 'Testing concurrent deduplication',
    };
    const [app1, app2] = await Promise.all([
      rawRequest(baseUrl, 'POST', '/api/internship-application', {
        host: 'academy.techdefends.com',
        origin: 'https://academy.techdefends.com',
        cookie: academyCookie,
        headers: { 'Idempotency-Key': 'td_ct_concurrent_app_001' },
        body: appBody,
      }),
      rawRequest(baseUrl, 'POST', '/api/internship-application', {
        host: 'ACADEMY.TECHDEFENDS.COM',
        origin: 'https://academy.techdefends.com',
        cookie: academyCookie,
        headers: { 'Idempotency-Key': 'td_ct_concurrent_app_001' },
        body: appBody,
      }),
    ]);
    assert.equal(app1.status, 200);
    assert.equal(app2.status, 200);
    assert.equal(internshipMailCount, 1, 'Concurrent duplicate /api/internship-application must send exactly 1 email');
    assert.equal(captured.length, 4, 'Concurrent duplicate /api/internship-application must dispatch exactly 1 SubmitApplication CAPI event');
    assert.equal(
      (app1.json().metaTracking as Record<string, unknown>).eventId,
      (app2.json().metaTracking as Record<string, unknown>).eventId
    );
  } finally {
    metaCapiService.dispose();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

// 11. End-to-end HTTP Test Event Code isolation across Services (including php2shell) & Academy datasets
test('11. Services & Academy test_event_code routing is strictly isolated across all 4 hosts and suppressed when META_CAPI_TEST_MODE=false', async () => {
  // 11a. Default testMode=false -> ZERO test_event_code on both Services and Academy
  const prodSrv = await startTestServer({ configOverrides: { testMode: false } });
  try {
    const hosts: Array<{ host: string; pathname: string; expectedDataset: string }> = [
      { host: 'techdefends.com', pathname: '/', expectedDataset: SERVICES_DATASET_ID },
      { host: 'www.techdefends.com', pathname: '/security-check', expectedDataset: SERVICES_DATASET_ID },
      { host: 'php2shell.techdefends.com', pathname: '/', expectedDataset: SERVICES_DATASET_ID },
      { host: 'academy.techdefends.com', pathname: '/trainings/internship', expectedDataset: ACADEMY_DATASET_ID },
    ];
    for (let i = 0; i < hosts.length; i += 1) {
      const h = hosts[i];
      const grant = await rawRequest(prodSrv.baseUrl, 'POST', '/api/consent/preferences', {
        host: h.host,
        origin: `https://${h.host}`,
        body: { marketing: true, analytics: false, source: 'banner' },
      });
      const cookie = extractReceiptCookiePair(grant.headers['set-cookie']);
      const ev = await rawRequest(prodSrv.baseUrl, 'POST', '/api/meta/events', {
        host: h.host,
        origin: `https://${h.host}`,
        cookie,
        body: { eventName: 'PageView', eventId: `td_pv_prod_notest_0000${i}`, pathname: h.pathname },
      });
      assert.equal(ev.status, 202);
      const sent = prodSrv.capturedMetaRequests[i];
      assert.ok(sent.url.includes(`/${h.expectedDataset}/events`));
      assert.equal(sent.bodyJson.test_event_code, undefined, `test_event_code must be absent on ${h.host} when testMode=false`);
    }
  } finally {
    await prodSrv.close();
  }

  // 11b. Explicitly enabled testMode=true -> Services hosts get TEST31967 ONLY; Academy host gets TEST45249 ONLY
  const testSrv = await startTestServer({ configOverrides: { testMode: true } });
  try {
    const hosts: Array<{ host: string; pathname: string; expectedDataset: string; expectedCode: string }> = [
      { host: 'techdefends.com', pathname: '/', expectedDataset: SERVICES_DATASET_ID, expectedCode: 'TEST31967' },
      { host: 'www.techdefends.com', pathname: '/security-check', expectedDataset: SERVICES_DATASET_ID, expectedCode: 'TEST31967' },
      { host: 'php2shell.techdefends.com', pathname: '/', expectedDataset: SERVICES_DATASET_ID, expectedCode: 'TEST31967' },
      { host: 'academy.techdefends.com', pathname: '/trainings/internship', expectedDataset: ACADEMY_DATASET_ID, expectedCode: 'TEST45249' },
    ];
    for (let i = 0; i < hosts.length; i += 1) {
      const h = hosts[i];
      const grant = await rawRequest(testSrv.baseUrl, 'POST', '/api/consent/preferences', {
        host: h.host,
        origin: `https://${h.host}`,
        body: { marketing: true, analytics: false, source: 'banner' },
      });
      const cookie = extractReceiptCookiePair(grant.headers['set-cookie']);
      const ev = await rawRequest(testSrv.baseUrl, 'POST', '/api/meta/events', {
        host: h.host,
        origin: `https://${h.host}`,
        cookie,
        body: { eventName: 'PageView', eventId: `td_pv_testmode_iso_000${i}`, pathname: h.pathname },
      });
      assert.equal(ev.status, 202);
      const sent = testSrv.capturedMetaRequests[i];
      assert.ok(sent.url.includes(`/${h.expectedDataset}/events`), `Expected dataset ${h.expectedDataset} for ${h.host}`);
      assert.equal(sent.bodyJson.test_event_code, h.expectedCode, `Expected test_event_code ${h.expectedCode} for ${h.host}`);
    }
  } finally {
    await testSrv.close();
  }
});

// Execute all async tests sequentially
(async () => {
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error(err);
      failed += 1;
    }
  }

  console.log(`\nMeta CAPI & Server Integration Suite: ${passed}/${tests.length} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
})();
