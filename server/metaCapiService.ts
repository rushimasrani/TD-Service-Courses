/**
 * TechDefends Meta Conversions API (CAPI) Service
 *
 * Implements:
 * - Privacy-minimal CAPI payload builder (ZERO PII, ZERO Advanced Matching, ZERO scan data)
 * - Strict server-side Dataset routing (Services vs. Academy) using one shared `META_CAPI_TOKEN`
 * - Pinned Meta Graph API version from central config
 * - Bearer-header authentication (avoids putting token in URLs) + comprehensive log redaction
 * - Idempotency & replay deduplication (per Dataset + event_name + event_id)
 * - Bounded exponential-backoff retry queue for transient network/timeout/429/5xx errors ONLY
 * - Zero auto-retry for permanent 4xx authentication/permission/payload errors
 * - 7-day stale-event expiration without mutating original `event_time`
 * - Immediate suppression of unsent retries when Marketing consent receipt is revoked/expired
 * - Full Meta response inspection (`events_received`, `messages`, `fbtrace_id`)
 *
 * RELIABILITY NOTE (No Redis/DB in current stack):
 * Retry and idempotency stores are bounded in-memory TTL caches inside the Node.js process.
 * A process restart clears pending in-memory retries and idempotency history.
 */

import crypto from 'node:crypto';
import type { Request } from 'express';
import {
  MetaApprovedEventName,
  MetaBusinessSite,
  MetaCapiRuntimeConfig,
  getTestEventCodeForSite,
  loadMetaCapiConfig,
} from './metaCapiConfig';
import { isConsentReceiptRevoked, parseCookieHeader } from './consentReceipt';

export const META_MAX_EVENT_AGE_SECONDS = 7 * 24 * 60 * 60 - 300; // Strictly within Meta's 7-day window
const MAX_IDEMPOTENCY_ENTRIES = 10_000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_QUEUE_SIZE = 500;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_RETRY_DELAY_MS = 1_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;

const FBP_FORMAT = /^fb\.\d+\.\d+\.\d{1,32}$/;
const FBC_FORMAT = /^fb\.\d+\.\d+\.[A-Za-z0-9_.-]{1,256}$/;
const IPV4_FORMAT = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_FORMAT = /^[0-9a-f:]{2,45}$/i;

export interface MetaCapiEventInput {
  site: MetaBusinessSite;
  datasetId: string;
  eventName: MetaApprovedEventName;
  eventId: string;
  eventTime: number; // Unix timestamp in seconds (preserved across retries)
  eventSourceUrl: string;
  clientUserAgent: string;
  clientIpAddress?: string | null;
  fbp?: string | null;
  fbc?: string | null;
  receiptJti: string;
  receiptExp: number;
}

export interface MetaCapiPayload {
  data: Array<{
    event_name: MetaApprovedEventName;
    event_time: number;
    event_id: string;
    action_source: 'website';
    event_source_url: string;
    user_data: {
      client_user_agent: string;
      client_ip_address?: string;
      fbp?: string;
      fbc?: string;
    };
  }>;
  test_event_code?: string;
}

export type MetaDeliveryStatus =
  | 'accepted_by_api'
  | 'deduplicated'
  | 'skipped_unconfigured_token'
  | 'suppressed_consent_revoked'
  | 'expired_stale_event'
  | 'rejected_permanent'
  | 'queued_for_retry'
  | 'failed_retries_exhausted';

export interface MetaDeliveryResult {
  status: MetaDeliveryStatus;
  eventId: string;
  datasetId: string;
  eventName: MetaApprovedEventName;
  attempts: number;
  httpStatus?: number;
  eventsReceived?: number;
  fbtraceId?: string;
  messagesCount?: number;
  errorCode?: number;
  errorSubcode?: number;
  retryScheduled?: boolean;
}

export type MetaFetchLike = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

export interface MetaCapiServiceOptions {
  config?: MetaCapiRuntimeConfig;
  fetchImpl?: MetaFetchLike;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  requestTimeoutMs?: number;
  nowMs?: () => number;
  logger?: {
    warn: (message: string) => void;
    error: (message: string) => void;
  };
}

interface QueuedRetryJob {
  event: MetaCapiEventInput;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface IdempotencyRecord {
  createdAtMs: number;
  lastResult: MetaDeliveryResult;
}

/**
 * Extracts strictly validated technical matching fields from an Express request
 * ONLY after server-verifiable Marketing consent has been confirmed.
 * Never trusts client-supplied JSON values for IP, _fbp, or _fbc.
 */
export function extractTechnicalUserDataFromRequest(
  req: Pick<Request, 'headers' | 'ip'>,
  options: { includeClientIp?: boolean; includeFbCookies?: boolean } = {}
): {
  clientUserAgent: string;
  clientIpAddress: string | null;
  fbp: string | null;
  fbc: string | null;
} {
  const rawUa = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].trim() : '';
  const clientUserAgent = rawUa.slice(0, 512);

  let clientIpAddress: string | null = null;
  if (options.includeClientIp !== false && typeof req.ip === 'string') {
    const cleanedIp = req.ip.trim().replace(/^::ffff:/i, '');
    if (IPV4_FORMAT.test(cleanedIp) || IPV6_FORMAT.test(cleanedIp)) {
      clientIpAddress = cleanedIp;
    }
  }

  let fbp: string | null = null;
  let fbc: string | null = null;
  if (options.includeFbCookies !== false) {
    const cookies = parseCookieHeader(req.headers.cookie);
    if (cookies._fbp && FBP_FORMAT.test(cookies._fbp)) {
      fbp = cookies._fbp;
    }
    if (cookies._fbc && FBC_FORMAT.test(cookies._fbc)) {
      fbc = cookies._fbc;
    }
  }

  return { clientUserAgent, clientIpAddress, fbp, fbc };
}

/**
 * Redacts access tokens, bearer headers, query secrets, emails, and raw IPs from any diagnostic text.
 */
export function redactSensitiveText(raw: string, tokenToScrub?: string | null): string {
  let out = String(raw || '');
  if (tokenToScrub && tokenToScrub.length >= 6) {
    out = out.split(tokenToScrub).join('[REDACTED_META_TOKEN]');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/access_token=[^&\s"']+/gi, 'access_token=[REDACTED]');
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]');
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]');
  return out;
}

/**
 * Generates an opaque, cryptographically random event ID matching Meta deduplication guidelines.
 */
export function generateServerMetaEventId(prefix: 'lead' | 'subapp' | 'pv' | 'ct'): string {
  return `td_${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

export class MetaCapiService {
  private readonly getConfig: () => MetaCapiRuntimeConfig;
  private readonly fetchImpl: MetaFetchLike;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly logger: { warn: (msg: string) => void; error: (msg: string) => void };

  private readonly seenEvents = new Map<string, IdempotencyRecord>();
  private readonly retryQueue = new Map<string, QueuedRetryJob>();
  private readonly deliveryHistory: MetaDeliveryResult[] = [];

  constructor(options: MetaCapiServiceOptions = {}) {
    this.getConfig = options.config ? () => options.config! : () => loadMetaCapiConfig();
    this.fetchImpl =
      options.fetchImpl ||
      ((url, init) => fetch(url, init));
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.nowMs = options.nowMs || (() => Date.now());
    this.logger = options.logger || {
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    };
  }

  private getEventKey(datasetId: string, eventName: MetaApprovedEventName, eventId: string): string {
    return `${datasetId}:${eventName}:${eventId}`;
  }

  private pruneSeenEvents(): void {
    const now = this.nowMs();
    for (const [k, rec] of this.seenEvents.entries()) {
      if (now - rec.createdAtMs > IDEMPOTENCY_TTL_MS) {
        this.seenEvents.delete(k);
      }
    }
    while (this.seenEvents.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.seenEvents.keys().next().value;
      if (!oldest) break;
      this.seenEvents.delete(oldest);
    }
  }

  /**
   * Builds a strictly privacy-minimal Meta Conversions API request body.
   * Never attaches test_event_code unless META_CAPI_TEST_MODE=true is explicitly enabled.
   */
  public buildPayload(event: MetaCapiEventInput, config: MetaCapiRuntimeConfig): MetaCapiPayload {
    const userData: MetaCapiPayload['data'][0]['user_data'] = {
      client_user_agent: event.clientUserAgent,
    };
    if (event.clientIpAddress) {
      userData.client_ip_address = event.clientIpAddress;
    }
    if (event.fbp) {
      userData.fbp = event.fbp;
    }
    if (event.fbc) {
      userData.fbc = event.fbc;
    }

    const payload: MetaCapiPayload = {
      data: [
        {
          event_name: event.eventName,
          event_time: Math.floor(event.eventTime),
          event_id: event.eventId,
          action_source: 'website',
          event_source_url: event.eventSourceUrl,
          user_data: userData,
        },
      ],
    };

    const testCode = getTestEventCodeForSite(event.site, config);
    if (testCode) {
      payload.test_event_code = testCode;
    }

    return payload;
  }

  /**
   * Cancels all pending retries tied to a revoked consent receipt ID immediately.
   */
  public suppressRetriesForReceipt(receiptJti: string): number {
    if (!receiptJti) return 0;
    let suppressed = 0;
    for (const [key, job] of this.retryQueue.entries()) {
      if (job.event.receiptJti === receiptJti) {
        if (job.timer) clearTimeout(job.timer);
        this.retryQueue.delete(key);
        suppressed += 1;
      }
    }
    return suppressed;
  }

  /**
   * Dispatches a single validated, consented CAPI event with idempotency protection
   * and bounded exponential-backoff retry for transient errors.
   */
  public async dispatchEvent(event: MetaCapiEventInput): Promise<MetaDeliveryResult> {
    this.pruneSeenEvents();
    const eventKey = this.getEventKey(event.datasetId, event.eventName, event.eventId);

    const existing = this.seenEvents.get(eventKey);
    if (existing) {
      return {
        ...existing.lastResult,
        status: 'deduplicated',
      };
    }

    // Reserve key immediately to block concurrent duplicate dispatches for the same event_id
    const placeholderResult: MetaDeliveryResult = {
      status: 'queued_for_retry',
      eventId: event.eventId,
      datasetId: event.datasetId,
      eventName: event.eventName,
      attempts: 0,
    };
    this.seenEvents.set(eventKey, {
      createdAtMs: this.nowMs(),
      lastResult: placeholderResult,
    });

    return this.attemptDelivery(event, eventKey, 1);
  }

  private async attemptDelivery(
    event: MetaCapiEventInput,
    eventKey: string,
    attempt: number
  ): Promise<MetaDeliveryResult> {
    const nowSec = Math.floor(this.nowMs() / 1000);

    // 1. Verify consent receipt is still active (never send after withdrawal or expiry)
    if (isConsentReceiptRevoked(event.receiptJti) || event.receiptExp <= nowSec) {
      this.clearRetryJob(eventKey);
      const result: MetaDeliveryResult = {
        status: 'suppressed_consent_revoked',
        eventId: event.eventId,
        datasetId: event.datasetId,
        eventName: event.eventName,
        attempts: attempt - 1,
      };
      this.recordResult(eventKey, result);
      return result;
    }

    // 2. Enforce Meta's 7-day freshness window without ever mutating original event_time
    if (nowSec - Math.floor(event.eventTime) > META_MAX_EVENT_AGE_SECONDS) {
      this.clearRetryJob(eventKey);
      const result: MetaDeliveryResult = {
        status: 'expired_stale_event',
        eventId: event.eventId,
        datasetId: event.datasetId,
        eventName: event.eventName,
        attempts: attempt - 1,
      };
      this.recordResult(eventKey, result);
      return result;
    }

    // 3. Check shared System User token configuration
    const config = this.getConfig();
    if (!config.tokenConfigured || !config.accessToken) {
      this.clearRetryJob(eventKey);
      const result: MetaDeliveryResult = {
        status: 'skipped_unconfigured_token',
        eventId: event.eventId,
        datasetId: event.datasetId,
        eventName: event.eventName,
        attempts: 0,
      };
      this.recordResult(eventKey, result);
      return result;
    }

    const endpointUrl = `https://graph.facebook.com/${config.graphApiVersion}/${event.datasetId}/events`;
    const payload = this.buildPayload(event, config);

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.accessToken}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsedBody: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBody = null;
      }

      const eventsReceived =
        typeof parsedBody?.events_received === 'number' ? parsedBody.events_received : undefined;
      const messagesCount = Array.isArray(parsedBody?.messages) ? parsedBody.messages.length : 0;
      const fbtraceId =
        typeof parsedBody?.fbtrace_id === 'string'
          ? parsedBody.fbtrace_id
          : typeof (parsedBody?.error as Record<string, unknown> | undefined)?.fbtrace_id === 'string'
            ? String((parsedBody?.error as Record<string, unknown>).fbtrace_id)
            : undefined;
      const errorObj = (parsedBody?.error as Record<string, unknown> | undefined) || undefined;
      const errorCode = typeof errorObj?.code === 'number' ? errorObj.code : undefined;
      const errorSubcode = typeof errorObj?.error_subcode === 'number' ? errorObj.error_subcode : undefined;

      // Success requires HTTP 2xx AND Meta confirming events_received >= 1
      if (response.ok && typeof eventsReceived === 'number' && eventsReceived >= 1) {
        this.clearRetryJob(eventKey);
        const result: MetaDeliveryResult = {
          status: 'accepted_by_api',
          eventId: event.eventId,
          datasetId: event.datasetId,
          eventName: event.eventName,
          attempts: attempt,
          httpStatus: response.status,
          eventsReceived,
          fbtraceId,
          messagesCount,
        };
        this.recordResult(eventKey, result);
        return result;
      }

      // Classify permanent vs. retryable HTTP error
      const isRetryableHttp = response.status === 408 || response.status === 429 || response.status >= 500;
      if (!isRetryableHttp) {
        // Permanent 4xx auth, permission, or payload error — NEVER auto-retry
        this.clearRetryJob(eventKey);
        this.logger.warn(
          redactSensitiveText(
            `[Meta CAPI] Permanent rejection for ${event.eventName} (dataset=${event.datasetId}, http=${response.status}, code=${errorCode ?? 'none'}, fbtrace=${fbtraceId ?? 'none'})`,
            config.accessToken
          )
        );
        const result: MetaDeliveryResult = {
          status: 'rejected_permanent',
          eventId: event.eventId,
          datasetId: event.datasetId,
          eventName: event.eventName,
          attempts: attempt,
          httpStatus: response.status,
          eventsReceived,
          fbtraceId,
          messagesCount,
          errorCode,
          errorSubcode,
        };
        this.recordResult(eventKey, result);
        return result;
      }

      return this.handleRetryableFailure(event, eventKey, attempt, {
        httpStatus: response.status,
        fbtraceId,
        errorCode,
        errorSubcode,
        tokenToScrub: config.accessToken,
      });
    } catch (err: unknown) {
      const errName = err instanceof Error ? err.name : 'NetworkError';
      return this.handleRetryableFailure(event, eventKey, attempt, {
        networkError: errName,
        tokenToScrub: config.accessToken,
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private handleRetryableFailure(
    event: MetaCapiEventInput,
    eventKey: string,
    attempt: number,
    meta: {
      httpStatus?: number;
      fbtraceId?: string;
      errorCode?: number;
      errorSubcode?: number;
      networkError?: string;
      tokenToScrub?: string | null;
    }
  ): MetaDeliveryResult {
    const canRetry =
      attempt <= this.maxRetries && this.retryQueue.size < MAX_RETRY_QUEUE_SIZE;

    if (!canRetry) {
      this.clearRetryJob(eventKey);
      this.logger.error(
        redactSensitiveText(
          `[Meta CAPI] Delivery exhausted retries for ${event.eventName} (dataset=${event.datasetId}, attempts=${attempt}, http=${meta.httpStatus ?? meta.networkError ?? 'unknown'}, fbtrace=${meta.fbtraceId ?? 'none'})`,
          meta.tokenToScrub
        )
      );
      const exhausted: MetaDeliveryResult = {
        status: 'failed_retries_exhausted',
        eventId: event.eventId,
        datasetId: event.datasetId,
        eventName: event.eventName,
        attempts: attempt,
        httpStatus: meta.httpStatus,
        fbtraceId: meta.fbtraceId,
        errorCode: meta.errorCode,
        errorSubcode: meta.errorSubcode,
        retryScheduled: false,
      };
      this.recordResult(eventKey, exhausted);
      return exhausted;
    }

    // Bounded exponential backoff: base * 2^(attempt - 1)
    const delayMs = this.baseRetryDelayMs * Math.pow(2, attempt - 1);
    const job: QueuedRetryJob = {
      event,
      attempt: attempt + 1,
      timer: null,
    };
    job.timer = setTimeout(() => {
      void this.attemptDelivery(event, eventKey, job.attempt);
    }, delayMs);
    if (typeof job.timer.unref === 'function') {
      job.timer.unref();
    }
    this.retryQueue.set(eventKey, job);

    const queuedResult: MetaDeliveryResult = {
      status: 'queued_for_retry',
      eventId: event.eventId,
      datasetId: event.datasetId,
      eventName: event.eventName,
      attempts: attempt,
      httpStatus: meta.httpStatus,
      fbtraceId: meta.fbtraceId,
      errorCode: meta.errorCode,
      errorSubcode: meta.errorSubcode,
      retryScheduled: true,
    };
    this.recordResult(eventKey, queuedResult);
    return queuedResult;
  }

  private clearRetryJob(eventKey: string): void {
    const job = this.retryQueue.get(eventKey);
    if (job?.timer) {
      clearTimeout(job.timer);
    }
    this.retryQueue.delete(eventKey);
  }

  private recordResult(eventKey: string, result: MetaDeliveryResult): void {
    this.seenEvents.set(eventKey, {
      createdAtMs: this.nowMs(),
      lastResult: result,
    });
    this.deliveryHistory.push(result);
    if (this.deliveryHistory.length > 500) {
      this.deliveryHistory.shift();
    }
  }

  public getPendingRetryCount(): number {
    return this.retryQueue.size;
  }

  public getDeliveryHistoryForTests(): readonly MetaDeliveryResult[] {
    return this.deliveryHistory;
  }

  public dispose(): void {
    for (const job of this.retryQueue.values()) {
      if (job.timer) clearTimeout(job.timer);
    }
    this.retryQueue.clear();
  }
}
