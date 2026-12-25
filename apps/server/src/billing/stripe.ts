/**
 * Zero-dependency Stripe Billing & Bulk Metering client for Cloudflare Workers.
 *
 * Uses standard Web Crypto (HMAC-SHA256) for webhook signature verification and
 * Fetch for Checkout, Customer Portal, Credit Grants, and Bulk Meter Events
 * (`/v1/billing/meter_events` aggregated batches or `/v2/billing/meter_event_stream`).
 */

import { EEVEE_PLAN } from '@eevee/shared';
import type { Env } from '../env.js';

const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com';
const WEBHOOK_TOLERANCE_SECONDS = 300;

export class BillingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 402 | 403 | 409 | 502 | 503 = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

export function stripeApiBase(env: Env): string {
  return (env.STRIPE_API_BASE_URL?.trim() || DEFAULT_STRIPE_API_BASE).replace(/\/+$/, '');
}

export function isStripeConfigured(env: Env): boolean {
  return Boolean(env.STRIPE_SECRET_KEY?.trim());
}

export function stripeMeterEventName(env: Env): string {
  return env.STRIPE_METER_EVENT_NAME?.trim() || EEVEE_PLAN.stripeMeterEventName;
}

export function stripeMeterMode(env: Env): 'aggregate' | 'stream' {
  return env.STRIPE_METER_MODE?.trim().toLowerCase() === 'stream' ? 'stream' : 'aggregate';
}

function encodeFormBody(entries: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    params.append(key, String(value));
  }
  return params.toString();
}

async function stripeRequest<T>(
  env: Env,
  path: string,
  opts: {
    method?: 'GET' | 'POST';
    form?: Record<string, string | number | boolean | undefined>;
    json?: Record<string, unknown>;
    idempotencyKey?: string;
    bearerToken?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<T> {
  const key = opts.bearerToken?.trim() || env.STRIPE_SECRET_KEY?.trim() || '';
  if (!key) {
    throw new BillingError('stripe_not_configured', 'Stripe billing is not configured on this server.', 503);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
  };
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey;
  }
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.json);
  } else if (opts.form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = encodeFormBody(opts.form);
  }

  const url = `${stripeApiBase(env)}${path}`;
  const res = await fetchImpl(url, {
    method: opts.method ?? 'POST',
    headers,
    ...(body !== undefined ? { body } : {}),
  });

  const text = await res.text().catch(() => '');
  let parsed: Record<string, unknown> = {};
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  if (!res.ok) {
    const errObj =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as { message?: string; code?: string })
        : null;
    const msg = errObj?.message || text.slice(0, 240) || `Stripe request failed (${res.status})`;
    throw new BillingError('stripe_upstream_error', msg, 502, {
      stripeStatus: res.status,
      ...(errObj?.code ? { stripeCode: errObj.code } : {}),
    });
  }

  return parsed as T;
}

export async function createStripeCustomer(
  env: Env,
  input: { userId: string; email: string; name?: string },
  fetchImpl?: typeof fetch,
): Promise<{ id: string }> {
  return stripeRequest<{ id: string }>(env, '/v1/customers', {
    method: 'POST',
    idempotencyKey: `eevee_customer_${input.userId}`,
    form: {
      email: input.email,
      ...(input.name?.trim() ? { name: input.name.trim().slice(0, 120) } : {}),
      'metadata[userId]': input.userId,
      'metadata[product]': 'eevee',
    },
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export async function createStripeCheckoutSession(
  env: Env,
  input: {
    customerId: string;
    userId: string;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
  },
  fetchImpl?: typeof fetch,
): Promise<{ id: string; url: string }> {
  const priceId = env.STRIPE_PRICE_ID?.trim();
  const form: Record<string, string | number | boolean | undefined> = {
    mode: 'subscription',
    customer: input.customerId,
    client_reference_id: input.userId,
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    allow_promotion_codes: 'true',
    'line_items[0][quantity]': 1,
    'metadata[userId]': input.userId,
    'metadata[planId]': EEVEE_PLAN.id,
    'subscription_data[metadata][userId]': input.userId,
    'subscription_data[metadata][planId]': EEVEE_PLAN.id,
  };

  if (priceId) {
    form['line_items[0][price]'] = priceId;
  } else {
    // Self-bootstrapping inline USD price when STRIPE_PRICE_ID is not pre-created.
    form['line_items[0][price_data][currency]'] = EEVEE_PLAN.currency;
    form['line_items[0][price_data][unit_amount]'] = EEVEE_PLAN.priceUsdCents;
    form['line_items[0][price_data][recurring][interval]'] = EEVEE_PLAN.interval;
    form['line_items[0][price_data][product_data][name]'] = EEVEE_PLAN.name;
    form['line_items[0][price_data][product_data][description]'] =
      'Hosted chat, live voice, dictation, and dedicated Eevee Cloud Machine.';
  }

  return stripeRequest<{ id: string; url: string }>(env, '/v1/checkout/sessions', {
    method: 'POST',
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    form,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export async function createStripePortalSession(
  env: Env,
  input: { customerId: string; returnUrl: string },
  fetchImpl?: typeof fetch,
): Promise<{ id: string; url: string }> {
  return stripeRequest<{ id: string; url: string }>(env, '/v1/billing_portal/sessions', {
    method: 'POST',
    form: {
      customer: input.customerId,
      return_url: input.returnUrl,
    },
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export interface BulkMeterEventItem {
  idempotencyKey: string;
  stripeCustomerId: string;
  credits: number;
  timestampSeconds: number;
}

export interface BulkMeterFlushRequest {
  batchId: string;
  eventName: string;
  stripeCustomerId: string;
  totalCredits: number;
  timestampSeconds: number;
  items: BulkMeterEventItem[];
}

export interface BulkMeterFlushResponse {
  mode: 'aggregate' | 'stream';
  identifier: string;
  eventCount: number;
  totalCredits: number;
  raw: Record<string, unknown>;
}

/**
 * Reports usage credits to Stripe Billing Meters in bulk with strict idempotency.
 *
 * - `aggregate` mode (default): aggregates a customer's pending events into one
 *   `POST /v1/billing/meter_events` call with `identifier = batchId` and HTTP
 *   `Idempotency-Key = batchId`.
 * - `stream` mode: acquires a short-lived meter event session and posts all individual
 *   items (up to 100 per call) to `POST /v2/billing/meter_event_stream`, each carrying
 *   its own deterministic `identifier = item.idempotencyKey`.
 */
export async function sendStripeBulkMeterEvents(
  env: Env,
  req: BulkMeterFlushRequest,
  fetchImpl?: typeof fetch,
): Promise<BulkMeterFlushResponse> {
  const mode = stripeMeterMode(env);

  if (mode === 'stream') {
    const session = await stripeRequest<{ authentication_token: string }>(
      env,
      '/v2/billing/meter_event_session',
      {
        method: 'POST',
        json: {},
        ...(fetchImpl ? { fetchImpl } : {}),
      },
    );
    if (!session.authentication_token) {
      throw new BillingError('stripe_meter_session_failed', 'Stripe meter event session returned no token.', 502);
    }

    const events = req.items.map((item) => ({
      event_name: req.eventName,
      identifier: item.idempotencyKey,
      timestamp: new Date(item.timestampSeconds * 1000).toISOString(),
      payload: {
        stripe_customer_id: item.stripeCustomerId,
        value: String(item.credits),
      },
    }));

    const raw = await stripeRequest<Record<string, unknown>>(env, '/v2/billing/meter_event_stream', {
      method: 'POST',
      bearerToken: session.authentication_token,
      idempotencyKey: req.batchId,
      json: { events },
      ...(fetchImpl ? { fetchImpl } : {}),
    });

    return {
      mode: 'stream',
      identifier: req.batchId,
      eventCount: req.items.length,
      totalCredits: req.totalCredits,
      raw,
    };
  }

  const raw = await stripeRequest<Record<string, unknown>>(env, '/v1/billing/meter_events', {
    method: 'POST',
    idempotencyKey: req.batchId,
    form: {
      event_name: req.eventName,
      identifier: req.batchId,
      timestamp: req.timestampSeconds,
      'payload[stripe_customer_id]': req.stripeCustomerId,
      'payload[value]': req.totalCredits,
    },
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  return {
    mode: 'aggregate',
    identifier: req.batchId,
    eventCount: req.items.length,
    totalCredits: req.totalCredits,
    raw,
  };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeStripeWebhookSignature(
  payload: string,
  secret: string,
  timestampSeconds: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestampSeconds}.${payload}`),
  );
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestampSeconds},v1=${hex}`;
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  webhookSecret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!signatureHeader || !webhookSecret.trim()) return false;
  let timestamp = 0;
  const v1Signatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') {
      const parsed = Number.parseInt(v, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (k === 'v1' && v) {
      v1Signatures.push(v);
    }
  }
  if (!timestamp || v1Signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) return false;

  const expectedHeader = await computeStripeWebhookSignature(rawBody, webhookSecret.trim(), timestamp);
  const expectedV1 = expectedHeader.split('v1=')[1] ?? '';
  return v1Signatures.some((sig) => timingSafeEqualHex(sig, expectedV1));
}
