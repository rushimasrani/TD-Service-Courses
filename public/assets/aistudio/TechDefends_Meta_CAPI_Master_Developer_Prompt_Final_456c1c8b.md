**MASTER IMPLEMENTATION — Internship PageView + PHP2Shell PageView + Meta Conversions API + Existing .env Configuration**

**Project Background**

**Our production environment uses a shared React + Vite frontend and a shared Node.js / Express backend.**

**Both TechDefends Services and TechDefends Academy use the same codebase, but each business has its own Meta Dataset and Pixel ID.**

**We need to implement three related tasks together.**

**IMPORTANT: First inspect the complete existing codebase, tracking architecture, route configuration, forms, backend APIs, consent system and deployment structure. Do not assume file locations or rewrite existing tracking utilities.**

**TASK 1 — ACADEMY INTERNSHIP PAGEVIEW**

**Website:**\
[**https://academy.techdefends.com**](https://academy.techdefends.com)

**Internship page:**\
[**https://academy.techdefends.com/trainings/internship**](https://academy.techdefends.com/trainings/internship)

**Academy Pixel ID:**\
**1624096726151919**

**Requirements:**

1. **Enable Browser Meta PageView tracking on the exact Internship Application route.**
2. **Send PageView through Academy Pixel only.**
3. **Enable server-side CAPI PageView for the same eligible page visit.**
4. **Require explicit Marketing Cookies consent before sending either Browser or Server events.**
5. **Keep the existing Academy hostname-to-Pixel mapping.**
6. **Do not initialize Services Pixel on Academy.**
7. **Send SubmitApplication through Browser Pixel and CAPI only after the backend confirms that an internship application has been successfully accepted.**
8. **Do not trigger SubmitApplication merely on button click, form validation, or request initiation.**
9. **Preserve existing application form functionality.**

**The existing sensitive-route exclusion for `/trainings/internship` must be changed only to the minimum extent necessary for approved PageView and SubmitApplication events.**

**NEVER transmit:**

- **Applicant full name**
- **Email**
- **Phone number**
- **College name**
- **Resume or uploaded documents**
- **Application answers**
- **Personal form field values**

**Sanitize event_source_url and do not include sensitive query parameters, hash fragments or referrer details.**

**Do not automatically track form-field interactions.**

**TASK 2 — PHP2SHELL SCANNER PAGEVIEW FOR SERVICES**

**Services Pixel ID:**\
**2175467999811760**

**Intended public scanner entry points:**

1. [**https://techdefends.com/security-check**](https://techdefends.com/security-check)
2. [**https://php2shell.techdefends.com/**](https://php2shell.techdefends.com/)

**First inspect the existing routing and live application structure. Confirm which of these are actual public visitor-facing scanner landing pages.**

**Enable Services Browser PageView and corresponding Services CAPI PageView only on the approved public scanner entry page or pages.**

**Requirements:**

1. **Use Services Pixel ID 2175467999811760 only.**
2. **Never initialize Academy Pixel on these scanner pages.**
3. **Restrict tracking to the approved scanner landing-page entry points.**
4. **Do not remove all existing PHP2Shell scanner security exclusions.**
5. **Do not enable tracking on scan execution APIs, internal endpoints, result processing, or sensitive scanner subroutes.**
6. **Do not send scan targets, submitted URLs, vulnerability findings, scan results, session identifiers, form field values or personal data to Meta.**
7. **Use a sanitized canonical event_source_url without query strings, fragments or scan-specific values.**
8. **Do not use the automatic History API tracker.**
9. **Track one PageView when an eligible visitor opens the approved scanner landing page after Marketing consent.**
10. **Preserve the scanner's UI, scanning logic and security behavior.**

**The purpose is only to measure visits to the public PHP2Shell scanner landing page, not to track what visitors scan.**

**Keep all PHP2Shell scanner routes excluded except the explicitly approved PageView entry route(s).**

**TASK 3 — META CONVERSIONS API FOR BOTH DATASETS**

**Implement direct server-side Meta Conversions API integration using the existing shared Express backend.**

**Dataset configuration:**

**SERVICES:**

- **Pixel/Dataset ID: 2175467999811760**

**ACADEMY:**

- **Pixel/Dataset ID: 1624096726151919**

**TOKEN ARCHITECTURE — ONE SHARED SYSTEM USER TOKEN**

- **Use one existing Meta Conversions API System User token for both Datasets.**
- **Environment variable name: `META_CAPI_TOKEN`.**
- **The same System User is assigned both Datasets with the current `Use events dataset` permission.**
- **Do not create separate `META_SERVICES_CAPI_TOKEN` and `META_ACADEMY_CAPI_TOKEN` variables unless Meta later requires separate tokens and the owner explicitly approves that change.**
- **Dataset selection must remain separate and server-controlled using the Services and Academy Dataset IDs above.**

**IMPORTANT STORAGE DECISION — USE THE EXISTING APPLICATION `.env` FILE**

- **Store the single shared `META_CAPI_TOKEN` in the existing backend/application `.env` file that is already used by this project.**
- **Do not create a separate `meta-capi.env`, `meta-cpi.env`, or any other additional secret file.**
- **Do not introduce AWS Secrets Manager, SSM Parameter Store, Docker Secrets, Kubernetes Secrets, or another secrets-storage service as part of this task.**
- **Do not create a second `.env` file for Meta.**
- **Inspect the existing project structure and determine the exact `.env` path loaded by the Node.js/Express backend. Do not assume the working directory or file location.**
- **Preserve every existing `.env` variable and value. Append only the required Meta configuration keys; never replace, truncate, regenerate, or overwrite the existing `.env` file.**
- **The actual token value must be entered directly into the existing `.env` on the server through a secure administrative session. Do not ask the owner to paste the token into chat, tickets, source code, or a developer prompt.**
- **Never print, echo, display, screenshot, log, or include the token value in the completion report. Do not run `cat .env`, `printenv`, `pm2 env`, or any command that dumps secret values.**

**Required configuration keys in the existing `.env` (preserve all other existing keys):**

```env
META_CAPI_TOKEN=SET_DIRECTLY_ON_SERVER
META_SERVICES_DATASET_ID=2175467999811760
META_ACADEMY_DATASET_ID=1624096726151919
META_SERVICES_TEST_EVENT_CODE=TEST31967
META_ACADEMY_TEST_EVENT_CODE=TEST46926
META_CAPI_TEST_MODE=false
# Add only if no suitable existing server-side signing secret can be reused:
META_CAPI_CONSENT_SIGNING_SECRET=GENERATE_SECURELY_ON_SERVER_IF_REQUIRED
```

- **`SET_DIRECTLY_ON_SERVER` is a placeholder only. Do not leave the placeholder in place when running the CAPI permission preflight. The owner must enter the real token directly on the server.**
- **Test Event Codes are for controlled Meta Test Events verification only. Never include a `test_event_code` in normal production event requests.**
- **`META_CAPI_TEST_MODE` must default to `false`. Test codes may be attached only during an explicitly authorized test run when the server-side test-mode flag is deliberately enabled. Disable test mode immediately after verification. Do not leave test mode enabled on the live production service.**
- **If test codes are retained in the existing `.env`, treat them as inactive configuration unless test mode is explicitly enabled. Prefer removing the test-code variables from the live production `.env` after preflight testing and keeping them only in a protected test environment/configuration.**
- **`META_CAPI_CONSENT_SIGNING_SECRET` is only required if the existing application does not already have an appropriate secure server-side signing/session secret. Reuse a suitable existing secret where possible. If a new secret is needed, generate a cryptographically random secret directly on the server and store it only in the same existing `.env`; never use the Meta access token as a signing secret. Do not print its value.**
- **Do not add `META_CAPI_TOKEN` to any `VITE_` variable, frontend configuration, React code, HTML, browser bundle, or client-side API response.**
- **Load the existing `.env` in the Node.js backend before initializing CAPI services/routes. Reuse the project's existing dotenv/environment-loading mechanism if one exists; do not add redundant loaders or duplicate configuration systems.**
- **Confirm that the backend process actually receives these variables. If PM2 is used, inspect the existing PM2 ecosystem/startup configuration and ensure the backend process loads the existing `.env` reliably. Do not expose values while checking this.**
- **The `.env` file must remain outside the public/static directory and must never be copied into Vite's `dist` output or served by Nginx/Express as a public asset. Inspect the production build/output to confirm the token string is absent.**
- **Ensure `.env` is excluded from Git and deployment artifacts. Verify with Git metadata commands without displaying file contents. If `.env` is already tracked by Git, stop and report that condition before changing Git tracking/history or pushing anything; do not commit or push the file. If a real token was previously committed or exposed, report the exposure and recommend revoking/replacing it through Meta before proceeding.**
- **The current screenshot showed the existing `.env` as `root:root` with mode `644`. Inspect the actual backend runtime user and current ownership before changing permissions. Restrict the file to its required backend/deployment owner and set permissions to `600` (or an equivalently restrictive configuration that still allows the backend process to read it). Do not blindly set `root:root 600` if the backend runs as a different user. Do not print the file contents while doing this.**
- **For future code deployments, preserve the server-side `.env` file. Deployment scripts must not overwrite, replace, delete, commit, package, or copy over it. If deployment recreates the application directory, explicitly preserve the existing `.env` file and its ownership/permissions.**
- **For future migration to another Linux server or hosting provider, securely transfer/recreate the same existing `.env` configuration on the new server, set correct ownership and restrictive permissions, and configure the backend to load it. Do not regenerate the Meta token solely because the application is deployed or the server/hosting provider changes. The token may still be revoked or its permissions may change independently by Meta.**

**Never:**

- **Expose tokens in frontend code.**
- **Use VITE\_ prefixed variables for tokens.**
- **Hardcode tokens in source files.**
- **Log access tokens.**
- **Accept arbitrary Pixel IDs or access tokens from the frontend.**
- **Create an unauthenticated open CAPI relay.**

**Use strict hostname and server-side Dataset routing.**

**The backend must read the shared token only from `process.env.META_CAPI_TOKEN`. Read the two Dataset IDs from `process.env.META_SERVICES_DATASET_ID` and `process.env.META_ACADEMY_DATASET_ID`. Select the correct Dataset exclusively through validated server-side hostname/route mapping. Never accept the token or Dataset ID supplied by the browser.**

**Event Mapping**

**Services**

**Pixel ID: 2175467999811760**

| Action                                            | Browser event | Server CAPI event |
| ------------------------------------------------- | ------------- | ----------------- |
| **Eligible Services page view**                   | **PageView**  | **PageView**      |
| **Approved PHP2Shell scanner landing-page visit** | **PageView**  | **PageView**      |
| **Intentional Services phone/email/WhatsApp contact click** | **Contact** | **Contact** |
| **Successful Services Contact Form**              | **Lead**      | **Lead**          |

**Academy**

**Pixel ID: 1624096726151919**

| Action                                   | Browser event         | Server CAPI event     |
| ---------------------------------------- | --------------------- | --------------------- |
| **Eligible Academy page view**           | **PageView**          | **PageView**          |
| **Internship landing-page visit**        | **PageView**          | **PageView**          |
| **Intentional Academy phone/email/WhatsApp contact click** | **Contact** | **Contact** |
| **Successful Course/Counseling Enquiry** | **Lead**              | **Lead**              |
| **Successful Academy Contact Form**      | **Lead**              | **Lead**              |
| **Successful Internship Application**    | **SubmitApplication** | **SubmitApplication** |

**CONTACT EVENT — PHONE, EMAIL AND WHATSAPP CONTACT ACTIONS**

**Implement the standard Meta `Contact` event for both Services and Academy when a visitor intentionally initiates a direct contact channel by clicking a supported contact link or button. The event measures the contact action being initiated; it does not claim that a call, email conversation or WhatsApp conversation was successfully completed.**

**Eligible intentional contact actions include:**

- **Phone links using `tel:` (for example, click-to-call buttons).**
- **Email links using `mailto:` (for example, email-us buttons).**
- **WhatsApp links/buttons that open a WhatsApp conversation (for example, supported `wa.me` or WhatsApp deep links).**
- **Other clearly identified direct-contact controls only when they actually initiate a direct phone, email or messaging action.**

**Do not fire `Contact` for:**

- **A contact button merely being displayed or viewed.**
- **A generic navigation link that only opens a Contact page or contact form.**
- **A form being opened, focused, validated, submitted or accepted. Successful Services/Academy enquiry forms must continue to use `Lead` only.**
- **A click on unrelated social-media links or other external links that do not initiate a direct contact with TechDefends.**

**For every eligible contact action:**

1. **Validate the current hostname and select the matching Dataset server-side: Services `2175467999811760`; Academy `1624096726151919`.**
2. **Require the user's explicit Marketing consent. Analytics consent alone is not sufficient.**
3. **Generate one unique event ID for that actual click/action.**
4. **Send Browser `Contact` through the correct Pixel using `fbq('trackSingle', PIXEL_ID, 'Contact', {}, { eventID: EVENT_ID })`.**
5. **Send the matching server-side CAPI `Contact` event with `event_name = Contact`, the same `event_id`, and `action_source = website`.**
6. **Preserve the same event ID for retries of this single action. A separate intentional click must receive a new event ID.**
7. **Do not block or noticeably delay the user's intended phone, email or WhatsApp action while dispatching the event. Use a reliable non-blocking request strategy compatible with the existing application/backend architecture, and handle failures safely.**
8. **Do not automatically fire `Contact` from page load, route changes, link impressions, or form submission.**

**Privacy requirements for Contact:**

- **Never send the destination phone number, email address, WhatsApp number, prefilled WhatsApp message, message content, contact form values or other personal data to Meta.**
- **Do not include `href` values, phone/email destinations, WhatsApp URL query parameters, click text containing personal data, or message contents in event parameters or logs.**
- **Use only the sanitized current page URL as `event_source_url`; remove query strings and fragments.**
- **Use minimum necessary event data. Do not enable Advanced Matching as part of this task.**
- **The existing strict Services/Academy Pixel and Dataset isolation must apply to Contact events too.**
- **If Marketing consent is absent or withdrawn, send neither Browser nor Server Contact events, but do not interfere with the visitor's requested contact action.**

**Keep `Contact`, `Lead`, and `SubmitApplication` distinct:**

- **`Contact` = visitor intentionally clicks a direct phone, email or WhatsApp contact action.**
- **`Lead` = the backend successfully accepts a Services Contact form, Academy Contact form, or Academy Counseling enquiry.**
- **`SubmitApplication` = the backend successfully accepts an Academy Internship application.**

**Do not implement CompleteRegistration or Purchase because the actual completed registration/payment workflows have not yet been finalized.**

**PAGEVIEW CAPI IMPLEMENTATION**

**The current React Router controller must remain the single authoritative route-tracking controller.**

**For each genuine eligible page visit/navigation:**

1. **Validate hostname.**
2. **Validate exact route eligibility.**
3. **Validate Marketing consent.**
4. **Validate that the route is not a scanner API, sensitive route or excluded URL.**
5. **Generate one unique event ID.**
6. **Send the same event name and event ID to Browser Pixel and server CAPI.**
7. **Preserve that event ID for retries of the same page visit.**
8. **Generate a new event ID for a genuinely new page visit/navigation.**

**Browser Pixel format:**

```
fbq(
  'trackSingle',
  PIXEL_ID,
  'PageView',
  {},
  { eventID: EVENT_ID }
);
```

**Server event must use:**

```
event_name = PageView
event_id = same EVENT_ID
action_source = website
```

**Ensure event_source_url is a sanitized canonical URL.**

**CRITICAL — EXISTING DUPLICATE PAGEVIEW ISSUE**

**Production testing previously detected duplicate Browser PageView requests on both Services and Academy.**

**An attempted fix using the documented `fbq.disablePushState = true` flag has already been developed and deployed. However, later production checks still appeared to show duplicate Browser PageView requests. Treat the duplicate issue as unresolved until it is re-tested on the current production build; do not assume the earlier fix resolved it.**

**Before implementing CAPI PageViews, verify that the production browser implementation is currently sending exactly one Browser PageView per genuine navigation.**

**Do not assume that CAPI deduplication will fix two duplicate Browser-only PageViews.**

**Browser and Server events must have matching event names and matching event IDs for Meta deduplication.**

**Keep centralized canonical route-key deduplication and React StrictMode protections.**

**If duplicate Browser PageViews are still observed, report them separately and correct the Browser-only tracking issue before enabling mirrored CAPI PageView dispatch.**

**CAPI EVENT DEDUPLICATION**

**For every event sent by both Browser Pixel and CAPI:**

- **Browser uses `eventID`.**
- **Server uses `event_id`.**
- **Event names must match exactly.**
- **IDs must match for the same event occurrence.**
- **Each separate route visit or form submission must have a unique ID.**
- **Retries must reuse the original event ID.**
- **Implement backend idempotency to prevent duplicate server events.**

**Test Meta's actual deduplication behavior in Events Manager.**

**Do not confuse browser/server deduplication with duplicate requests originating from the browser itself.**

**CAPI EVENT PARAMETERS AND PRIVACY**

**Follow the current supported Meta Conversions API documentation and API version.**

**For website events, include valid:**

- **event_name**
- **event_time**
- **event_id**
- **action_source: website**
- **event_source_url**
- **user_data.client_user_agent**

**Use fbp/fbc and client IP only when the existing consent and privacy implementation permits them and their collection/disclosure has been reviewed.**

**Never send raw applicant names, emails, phone numbers, message content, resumes, form field values, scan targets or vulnerability results.**

**Use only minimum necessary event data.**

**Do not silently enable Advanced Matching or transmit customer PII.**

**Use sanitized URLs, and never send query strings or fragments containing scan targets, session IDs, email addresses, phone numbers, tokens or application identifiers.**

**If a required Meta parameter conflicts with these privacy requirements, stop and explain the requirement instead of sending prohibited data.**

**MANDATORY SERVER-SIDE EVENT DELIVERY, CONSENT PROOF AND RELIABILITY RULES**

**A. Server-verifiable Marketing consent**

- **Inspect the existing consent implementation first. The current browser-side consent state/localStorage value alone is not proof the backend can independently verify. Do not trust an arbitrary `marketing: true` Boolean sent by the frontend.**
- **Implement the smallest compatible server-verifiable consent receipt mechanism. Prefer an existing secure server-side session/cookie signing mechanism if it is suitable. If none exists, use a server-signed, host-only, Secure, HttpOnly, SameSite cookie/receipt issued by a same-origin consent-preferences endpoint after the visitor explicitly saves Marketing consent.**
- **The receipt must bind to the exact hostname/site, consent policy/version, Marketing choice and issue/expiry time. It must be signed/validated server-side and must not be editable by the browser. Keep Services and Academy consent isolated; do not use a parent-domain cookie shared across both sites.**
- **When Marketing consent is withdrawn, revoke/clear the receipt immediately and block all future Browser and Server Meta events. Do not send pending, unsent events after consent has been withdrawn.**
- **Integrate with the existing consent UI and storage without changing the user's choices or silently granting consent. If the server cannot verify Marketing consent, fail closed: do not send CAPI events and report the blocker. Do not fire Meta Browser events before the existing client consent state and the required server-side consent synchronization are both satisfied.**
- **Preserve and respect the existing Global Privacy Control (GPC) detection. If GPC is active, Marketing tracking must remain disabled; a server receipt must not override GPC. Add a GPC test.**
- **Use exact same-origin/host validation, secure cookie attributes, and appropriate CSRF/origin checks for consent updates. Do not expose a public endpoint that lets arbitrary third-party origins grant Marketing consent.**

**B. Narrow event-ingestion endpoint for browser-originated PageView and Contact**

- **PageView and direct Contact click events originate in the browser, so the backend needs a controlled same-origin event-ingestion path to send the matching CAPI event. Do not create a generic CAPI relay.**
- **The endpoint may accept only the explicitly allowlisted event names `PageView` and `Contact`, a validated opaque event ID, an approved route/page key, and only the minimal non-sensitive metadata required. It must reject arbitrary event names, Dataset IDs, Pixel IDs, access tokens, URLs, user-data fields, custom payloads and unknown properties.**
- **The backend must derive the Dataset solely from the validated request hostname plus exact approved route/action mapping. Validate the exact `Origin`/host against the Services and Academy allowlists; do not rely on an untrusted client-supplied hostname or forwarded-host header. Configure trusted proxies correctly before deriving any client IP.**
- **Require the valid server-verifiable Marketing consent receipt on every event-ingestion request. Apply same-origin/CSRF protections, strict schema validation, payload-size limits, per-IP and per-event rate limits, and replay/idempotency protection. Do not log raw IP, cookies, event payloads or personal information.**
- **For PageView, validate the exact canonical route allowlist. For Contact, accept only a constrained action category such as `phone`, `email` or `whatsapp`; do not accept or transmit the actual destination, href, number, email address, WhatsApp message or query parameters.**
- **Use a non-blocking same-origin delivery approach for Contact clicks so the phone/email/WhatsApp action is never delayed or prevented. Use a keepalive request or sendBeacon-compatible fallback where appropriate. Do not depend on an external navigation waiting for the API response. The Browser Pixel event and backend CAPI request must use the same event ID.**

**C. Lead and SubmitApplication must originate from confirmed backend success**

- **For Lead and SubmitApplication, do not rely on a separate untrusted browser call to a generic event endpoint. Dispatch the server CAPI event from the existing backend form/application success path only after the relevant submission has been accepted by the backend's actual persistence/business logic.**
- **Generate one opaque event ID on the server for each accepted submission. Store/reuse that ID with the accepted submission record or the existing idempotency mechanism. Return only the event ID and non-sensitive tracking status to the browser so the Browser Pixel can fire the matching event. Never return the CAPI token or applicant data for tracking.**
- **Repeated POSTs/retries of the same accepted form/application must not generate multiple Lead or SubmitApplication conversions. Use the existing submission ID/idempotency key or durable record to ensure one conversion per actual accepted submission. A genuinely new accepted submission gets a new event ID.**
- **If the backend form/application does not currently have a durable accepted record or idempotency mechanism, inspect and report the existing behavior before proposing changes. Do not invent success based on an HTTP request starting or a frontend success screen.**

**D. Delivery retries, failures and event timestamps**

- **Set `event_time` as a Unix timestamp in seconds representing when the actual action occurred/was accepted. Keep the original event ID and original event time for retries of the same event. Do not send events older than Meta's accepted time window; reject/expire stale queued events rather than changing their original occurrence time.**
- **Handle Meta API timeouts, transient network failures, rate limiting and server errors with bounded exponential-backoff retries. Do not retry permanent authentication, permission, malformed-payload or other non-retryable 4xx errors automatically.**
- **Use an existing durable queue/outbox if the application already has one. If no queue/outbox exists, first report the current reliability trade-off and propose the smallest compatible solution using existing infrastructure; do not introduce Redis, Kafka, another database or paid infrastructure without explicit approval.**
- **A Meta API failure must not cause an otherwise successfully accepted contact/application form to be reported as failed to the visitor. Record a sanitized delivery status and retry only while valid Marketing consent remains available. Never log the token, full request URL if it contains credentials, raw Meta payloads containing personal data, or unredacted Meta error bodies.**
- **For each Meta response, inspect the HTTP status and response body, including `events_received`, validation messages and `fbtrace_id` where returned. Distinguish API acceptance from actual event visibility/processing in Events Manager. Do not claim deduplication or successful delivery based on a local HTTP 200 alone.**
- **Pin a currently supported Graph API version after checking the official Meta documentation at implementation time. Keep the version in one central configuration, not scattered through the code. Ensure outbound request logging/redaction never exposes the access token, including if Meta's supported authentication method places it in a URL parameter.**

**E. Matching and privacy limits**

- **Website CAPI events must include `user_data.client_user_agent`, `action_source = website`, `event_source_url`, `event_name` and `event_time`; include `event_id` for every paired Browser/Server event. Populate `client_user_agent` from the actual originating browser request, not a fabricated value.**
- **Use `fbp`, `fbc` and `client_ip_address` only when consent, policy and the existing privacy implementation permit them. Capture IP only from correctly configured trusted-proxy headers; never trust arbitrary client-supplied IP values.**
- **Do not add hashed applicant/customer names, emails or phone numbers merely to improve Event Match Quality. The no-PII restrictions in this prompt take priority. Explain in the completion report that match quality/attribution may be more limited when matching identifiers are intentionally excluded.**

**CONSENT MANAGEMENT**

**Preserve the existing consent architecture.**

**Strictly Necessary:**

- **Always active.**

**Analytics:**

- **Controls GA4/GTM independently.**

**Marketing:**

- **Required for all Meta Browser Pixel and CAPI events.**

**Requirements:**

- **No Meta script before Marketing consent.**
- **No Browser events before consent.**
- **No CAPI events before consent.**
- **Analytics consent alone must never authorize Meta.**
- **Marketing consent withdrawal must block future Browser and Server events.**
- **Services and Academy consent must remain independently scoped.**
- **Use a server-verifiable consent mechanism appropriate to the existing architecture; do not trust an arbitrary frontend Boolean without validating the request context.**
- **Preserve Reject All, Accept All, Customize Preferences and Save Preferences behavior.**

**PIXEL ISOLATION**

**Services:**

- **techdefends.com**
- [**www.techdefends.com**](http://www.techdefends.com)
- **Approved PHP2Shell Services landing-page route(s)**

**Pixel ID:**\
**2175467999811760**

**Academy:**

- **academy.techdefends.com**
- **academy.techdefends.com/trainings/internship**

**Pixel ID:**\
**1624096726151919**

**Never allow one site's Pixel or CAPI token to be selected by the other site's hostname.**

**Meta domain allowlists already exist. Do not change Meta Business Manager settings as part of this code task.**

**TESTING REQUIREMENTS**

**Services**

- **Initial homepage PageView.**
- **Internal SPA PageViews.**
- **Back and Forward navigation.**
- **Contact form successful Lead.**
- **Intentional phone/email/WhatsApp contact clicks send one Contact event only after Marketing consent.**
- **A generic Contact-page navigation or form interaction does not send Contact.**
- **PHP2Shell approved landing page PageView.**
- **No Meta tracking on scan target execution or result processing.**
- **No Academy Pixel requests.**

**Academy**

- **Initial homepage PageView.**
- **Course pages.**
- **Counseling/contact Lead.**
- **Intentional phone/email/WhatsApp contact clicks send one Contact event only after Marketing consent.**
- **A generic Contact-page navigation or form interaction does not send Contact.**
- **Internship PageView.**
- **Successful internship SubmitApplication.**
- **Back and Forward navigation.**
- **No Services Pixel requests.**

**CAPI**

- **Browser PageView and Server PageView share the same event ID.**
- **Browser Lead and Server Lead share the same event ID.**
- **Browser Contact and Server Contact share the same event ID for each eligible contact action.**
- **Browser SubmitApplication and Server SubmitApplication share the same event ID.**
- **Retry and repeated request tests.**
- **Correct Dataset routing.**
- **Meta Test Events verification for both Datasets, with test mode disabled after the test.**
- **Event Deduplication verification.**
- **Consent receipt validation, revocation, GPC and wrong-host rejection.**
- **Event-ingestion endpoint schema validation, origin checks, rate limits and replay protection.**
- **Meta API retry behavior for transient failures and no automatic retry for permanent permission/authentication failures.**
- **No tracking event is emitted twice when the same accepted form/application request is retried.**

**Consent**

- **Pre-consent: zero Meta Browser and Server events.**
- **Reject All: zero Meta events.**
- **Marketing-only: eligible events allowed.**
- **Analytics-only: no Meta events.**
- **Marketing withdrawal: future Meta events blocked; consent receipt revoked and any unsent queued events suppressed.**
- **GPC enabled: no Marketing consent receipt and no Meta Browser or Server events.**
- **Invalid, expired, wrong-host or missing server consent receipt: no CAPI event is sent.**

**Scanner Security**

- **Only approved public landing-page PageView is tracked.**
- **No scan inputs, targets, results or API activity are tracked.**
- **PHP2Shell scanner security functionality remains untouched.**
- **All other scanner exclusions remain in place.**

**SECURITY AND DEPLOYMENT**

- **Inspect existing source before modifying.**
- **Keep secrets server-side.**
- **Validate hostnames and event types server-side.**
- **Rate-limit public event endpoints.**
- **Use backend idempotency.**
- **Avoid exposing sensitive data in logs or error messages.**
- **Run TypeScript checks, all existing automated tests, security scanner tests and production build.**
- **Do not make unrelated source changes.**
- **Do not change DNS, Nginx, SSL, or Meta Business Manager settings.**

**Do not deploy to production or push to Git without explicit written approval.**

**EXISTING `.env` FILE — REQUIRED VERIFICATION**

**Before marking the storage task complete, report these checks without revealing any secret values:**

1. **Exact existing `.env` path used by the backend.**
2. **Confirmation that the existing file was preserved and only the required Meta keys were added.**
3. **Confirmation that one shared `META_CAPI_TOKEN` is used for both Datasets.**
4. **Confirmation that Services and Academy Dataset IDs are loaded from their respective environment variables.**
5. **Confirmation that the backend process loads the environment variables successfully.**
6. **Runtime user, file owner/group and final restrictive permissions (target mode `600`, compatible with the backend runtime user).**
7. **Confirmation that `.env` is not tracked by Git and is excluded from deployment artifacts. If it was already tracked, stop and report; do not push.**
8. **Confirmation that the token is absent from frontend source, browser bundles, public/static directories, logs and API responses.**
9. **Confirmation that deployment scripts preserve the existing `.env` file.**
10. **Confirmation that a future server migration can reuse the same token by securely transferring the `.env` configuration, subject to Meta token validity and permissions.**

**FINAL COMPLETION REPORT**

**Provide:**

1. **Exact files modified.**
2. **Root cause and changes for each task.**
3. **Internship PageView result.**
4. **PHP2Shell PageView result and exact approved routes.**
5. **Services and Academy CAPI integration status, including Contact, Lead and SubmitApplication events.**
6. **Browser/server event ID deduplication evidence for PageView, Contact, Lead and SubmitApplication.**
7. **Consent test results.**
8. **Data privacy and security checks.**
9. **Cross-Dataset isolation results.**
10. **PHP2Shell scanner isolation results.**
11. **TypeScript, automated tests and production build results.**
12. **Remaining issues and limitations.**

**Clearly separate local testing from actual Meta Events Manager Test Events results.**

**STOP BEFORE PRODUCTION DEPLOYMENT and wait for my explicit approval.**





**IMPLEMENTATION AUTHORIZATION AND DEFERRED CAPI PREFLIGHT TESTING**

**The developer is authorized to begin the code inspection, implementation, local testing and production-build validation described in this master prompt now. The owner is intentionally deferring the live Meta CAPI Test Events permission checks to a later step. Do not block implementation while waiting for those live test events.**

**Current Meta System User token information (previously checked by the owner):**

- **Type: System User**
- **Expires: Never**
- **Data Access Expires: Never**
- **Valid: True**
- **Displayed scope: read_ads_dataset_quality**

**The same Conversions API System User has been assigned both Datasets with the "Use events dataset" permission.**

**Dataset IDs:**

- **Services: 2175467999811760**
- **Academy: 1624096726151919**

**IMPORTANT PERMISSION CAVEAT:**

**Do not assume that the current token's Dataset Quality API scope automatically proves permission to send Conversions API events. Actual CAPI send permission for both Datasets remains UNVERIFIED until the owner authorizes and completes the deferred test.**

### **Phase 1 — Proceed with implementation now; no live Meta Test Events yet**

1. **Inspect the existing project, identify the active backend and the exact existing `.env` file. Preserve all existing values and add/use the required Meta environment variable names as specified earlier in this prompt.**
2. **Do not create a separate Meta environment file. Keep the single shared token in `META_CAPI_TOKEN` in the existing server-side `.env`.**
3. **The owner may enter the actual token directly on the server in a secure administrative session. Never ask the owner to paste it into chat, source control, tickets or the developer prompt. Never display or log it.**
4. **Implement the CAPI integration and all requested event mappings, consent validation, server-side routing, event-ID deduplication, idempotency, retries, privacy controls and security checks.**
5. **Run local/unit/integration tests using mocks or a controlled test harness that does not send events to Meta. Do not send real production conversion events during development.**
6. **Keep `META_CAPI_TEST_MODE=false` by default. Do not set or enable test mode or use either Test Event Code during this phase.**
7. **Verify the backend can read the configuration without exposing secret values. If the token is not yet present, continue code implementation with a safe mock/configuration placeholder and report that live CAPI verification is pending. Do not fabricate a successful token test.**

### **Phase 2 — Deferred live CAPI permission preflight (only when the owner asks)**

**Before enabling live CAPI delivery or production deployment, the owner and developer must perform a controlled Test Event request against BOTH Dataset IDs. Do not initiate this test until the owner explicitly authorizes it.**

**Use the separate Test Event Codes generated from each Dataset's Events Manager → Test Events tab:**

- **Services: `TEST68779`**
- **Academy: `TEST35236`**

**Verify:**

1. **Services Dataset accepts its test event.**
2. **Academy Dataset accepts its test event.**
3. **Each API response confirms successful event receipt.**
4. **The matching Server event is visible in the correct Dataset's Events Manager → Test Events.**
5. **The shared token is authorized to send events to both Dataset IDs.**
6. **Test events are not confused with production conversions.**

**For the deferred test, use a synthetic custom permission-test event, not a real Lead, Contact, PageView or SubmitApplication event. Use a unique event ID and the correct Dataset-specific test code. Remove/disable test mode immediately after verification; never include `test_event_code` in normal production requests.**

**If either request fails because of token scope, missing permissions or asset authorization:**

- **Do not bypass the permission error.**
- **Do not generate or revoke tokens automatically.**
- **Do not modify Meta Business Settings.**
- **Report the exact sanitized API error and the additional permission or token setup required.**
- **Do not enable live CAPI delivery for the affected Dataset until the issue is resolved and the owner approves.**

### **Deployment boundary**

**The developer may implement, run local/mock tests and prepare the build now. Do not deploy to production, restart the live backend for this implementation, enable live Meta CAPI dispatch, or push/merge to the production branch without the owner's separate explicit written approval.**

**Keep the shared token only in the existing server-side application `.env` file. Never commit it to Git, include it in deployment artifacts or expose it to frontend code. Preserve the `.env` file through deployments and migrate it securely when the server changes.**