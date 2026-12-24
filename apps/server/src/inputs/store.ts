// Secure inputs D1 store (adapted 1:1 from handlemotion/dorks apps/cloud/src/runtime/inputs.ts
// for Eevee's single-user accounts).
//
// Values are sealed per-user with HKDF(SECRETS_KEK, userId) + AES-GCM using
// `input|<userId>|<scopeId>|<name>` as AAD. Raw values NEVER appear in GET responses,
// chat history, or model context. They are only decrypted server-side for the user's
// own isolated task sandboxes (or for redaction in TaskCoordinator).

import { ensureD1Columns } from '../db-schema.js';
import {
  buildAllowedPaymentHosts,
  INPUT_NAME,
  isHttpsUrl,
  isPaymentHostAllowed,
  plainChatInputReason,
  MAX_INPUT_DESCRIPTION,
  MAX_INPUT_TITLE,
  MAX_INPUT_VALUE,
  resolvePaymentStatus,
  validateInputFields,
  validateInputLink,
  type InputField,
  type InputLink,
  type InputRequestStatus,
  type InputRequestView,
  type PaymentApprovalMeta,
  type PaymentLifecycleStatus,
  type PaymentLineItem,
} from '@eevee/shared';
import type { Env } from '../env.js';
import { openUserData, sealUserData, SecretsUnavailable } from '../secrets.js';
import { createVaultItem, listVaultCardSummaries, openVaultCardForPayment, VaultError } from '../vault/store.js';
import { vaultFromInput } from '../vault/types.js';

export const REQUEST_TTL_MS = 30 * 60_000;
export const PAYMENT_GRANT_TTL_MS = 10 * 60_000;
export const PAYMENT_BANK_HOLD_MAX_MS = 6 * 60_000;
export const MAX_PAYMENT_GRANT_SUBSTITUTIONS = 24;
export const CHAT_INPUT_VALUE_TTL_MS = 24 * 60 * 60_000;
export const TASK_INPUT_VALUE_TTL_MS = 7 * 24 * 60 * 60_000;
export const CHAT_SCOPE = 'chat';
export const taskScope = (taskId: string): string => `task:${taskId}`;

export class InputError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  constructor(
    readonly code: 'invalid' | 'forbidden' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.status = ({ invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const)[code];
  }
}

interface RequestRow {
  id: string;
  user_id: string;
  task_id: string | null;
  session_id: string | null;
  title: string;
  description: string | null;
  fields_json: string;
  link_json: string | null;
  payment_json?: string | null;
  status: InputRequestStatus;
  provided_names_json: string;
  saved_vault_name: string | null;
  expires_at: number;
  created_at: number;
  decided_at: number | null;
}

interface ValueRow {
  name: string;
  scope_id: string;
  request_id: string;
  value_enc: string;
  expires_at: number;
  updated_at: number;
}

const COLUMNS =
  'id, user_id, task_id, session_id, title, description, fields_json, link_json, payment_json, status, ' +
  'provided_names_json, saved_vault_name, expires_at, created_at, decided_at';

const purposeOf = (userId: string, scopeId: string, name: string): string =>
  `input|${userId}|${scopeId}|${name}`;

const ensuredDbs = new WeakSet<D1Database>();

export async function ensureInputTables(db: D1Database): Promise<void> {
  if (ensuredDbs.has(db)) return;
  await db
    .prepare(
      `create table if not exists input_requests (
        id text primary key,
        user_id text not null,
        task_id text,
        session_id text,
        title text not null,
        description text,
        fields_json text not null,
        link_json text,
        payment_json text,
        status text not null default 'pending',
        provided_names_json text not null default '[]',
        saved_vault_name text,
        expires_at integer not null,
        created_at integer not null,
        decided_at integer
      )`,
    )
    .run();
  await ensureD1Columns(db, 'input_requests', [['payment_json', 'text']]);
  await db
    .prepare(
      `create table if not exists input_values (
        user_id text not null,
        scope_id text not null,
        name text not null,
        request_id text not null,
        value_enc text not null,
        expires_at integer not null,
        updated_at integer not null,
        primary key (user_id, scope_id, name)
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists input_requests_user_idx on input_requests (user_id, created_at desc)')
    .run();
  await db
    .prepare('create index if not exists input_requests_task_idx on input_requests (task_id, created_at desc)')
    .run();
  await db
    .prepare(
      `create table if not exists payment_audit_log (
        id text primary key,
        user_id text not null,
        task_id text,
        request_id text,
        grant_id text,
        event text not null,
        tool_name text,
        ref_names_json text,
        target_host text,
        detail text,
        created_at integer not null
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists payment_audit_log_user_idx on payment_audit_log (user_id, created_at desc)')
    .run();
  await db
    .prepare('create index if not exists payment_audit_log_task_idx on payment_audit_log (task_id, created_at desc)')
    .run();
  ensuredDbs.add(db);
}

export type PaymentAuditEventType =
  | 'grant_created'
  | 'grant_approved'
  | 'grant_retried'
  | 'grant_dismissed'
  | 'awaiting_bank'
  | 'substitution'
  | 'substitution_denied'
  | 'payment_confirmed'
  | 'payment_failed'
  | 'secrets_revoked';

export interface PaymentAuditEntry {
  userId: string;
  taskId?: string | null;
  requestId?: string | null;
  grantId?: string | null;
  event: PaymentAuditEventType;
  toolName?: string | null;
  refNames?: string[];
  targetHost?: string | null;
  detail?: string | null;
}

export interface PaymentAuditRecord {
  id: string;
  userId: string;
  taskId: string | null;
  requestId: string | null;
  grantId: string | null;
  event: PaymentAuditEventType;
  toolName: string | null;
  refNames: string[];
  targetHost: string | null;
  detail: string | null;
  createdAt: number;
}

/** Logs a payment grant or substitution event (ref names & tool name only, NEVER raw values). */
export async function recordPaymentAuditEvent(env: Env, entry: PaymentAuditEntry): Promise<void> {
  await ensureInputTables(env.DB);
  const safeRefs = (entry.refNames ?? [])
    .filter((r): r is string => typeof r === 'string' && INPUT_NAME.test(r))
    .slice(0, 16);
  await env.DB.prepare(
    `insert into payment_audit_log
      (id, user_id, task_id, request_id, grant_id, event, tool_name, ref_names_json, target_host, detail, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      entry.userId,
      entry.taskId ?? null,
      entry.requestId ?? null,
      entry.grantId ?? null,
      entry.event,
      entry.toolName ? entry.toolName.slice(0, 80) : null,
      safeRefs.length > 0 ? JSON.stringify(safeRefs) : null,
      entry.targetHost ? entry.targetHost.slice(0, 160) : null,
      entry.detail ? entry.detail.slice(0, 240) : null,
      Date.now(),
    )
    .run()
    .catch(() => {});
}

export async function listPaymentAuditLogs(
  env: Env,
  userId: string,
  opts?: { taskId?: string; grantId?: string; limit?: number },
): Promise<PaymentAuditRecord[]> {
  await ensureInputTables(env.DB);
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const clauses = ['user_id = ?'];
  const binds: unknown[] = [userId];
  if (opts?.taskId) {
    clauses.push('task_id = ?');
    binds.push(opts.taskId);
  }
  if (opts?.grantId) {
    clauses.push('grant_id = ?');
    binds.push(opts.grantId);
  }
  binds.push(limit);

  const { results } = await env.DB.prepare(
    `select id, user_id, task_id, request_id, grant_id, event, tool_name, ref_names_json, target_host, detail, created_at
     from payment_audit_log where ${clauses.join(' and ')} order by created_at desc limit ?`,
  )
    .bind(...binds)
    .all<{
      id: string;
      user_id: string;
      task_id: string | null;
      request_id: string | null;
      grant_id: string | null;
      event: PaymentAuditEventType;
      tool_name: string | null;
      ref_names_json: string | null;
      target_host: string | null;
      detail: string | null;
      created_at: number;
    }>();

  return (results ?? []).map((r) => {
    let refNames: string[] = [];
    if (r.ref_names_json) {
      try {
        const parsed = JSON.parse(r.ref_names_json);
        if (Array.isArray(parsed)) refNames = parsed.filter((x): x is string => typeof x === 'string');
      } catch {}
    }
    return {
      id: r.id,
      userId: r.user_id,
      taskId: r.task_id,
      requestId: r.request_id,
      grantId: r.grant_id,
      event: r.event,
      toolName: r.tool_name,
      refNames,
      targetHost: r.target_host,
      detail: r.detail,
      createdAt: r.created_at,
    };
  });
}

function fieldsOf(r: Pick<RequestRow, 'fields_json'>): InputField[] {
  try {
    const parsed = JSON.parse(r.fields_json);
    return Array.isArray(parsed) ? (parsed as InputField[]) : [];
  } catch {
    return [];
  }
}

function linkOf(r: Pick<RequestRow, 'link_json'>): InputLink | null {
  if (!r.link_json) return null;
  try {
    return JSON.parse(r.link_json) as InputLink;
  } catch {
    return null;
  }
}

function paymentOf(r: Pick<RequestRow, 'payment_json'>): PaymentApprovalMeta | null {
  if (!r.payment_json) return null;
  try {
    const parsed = JSON.parse(r.payment_json) as Partial<PaymentApprovalMeta>;
    if (typeof parsed.merchant === 'string' && typeof parsed.amount === 'string') {
      return parsed as PaymentApprovalMeta;
    }
    return null;
  } catch {
    return null;
  }
}

function providedNamesOf(r: Pick<RequestRow, 'provided_names_json'>): string[] {
  try {
    const parsed = JSON.parse(r.provided_names_json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function toView(r: RequestRow): InputRequestView {
  const payment = paymentOf(r);
  return {
    id: r.id,
    taskId: r.task_id,
    sessionId: r.session_id,
    title: r.title,
    description: r.description,
    fields: fieldsOf(r),
    link: linkOf(r),
    ...(payment ? { payment } : {}),
    status: r.status,
    providedNames: providedNamesOf(r),
    savedVaultName: r.saved_vault_name,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
  };
}

async function expireStale(env: Env, userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "update input_requests set status = 'expired', decided_at = ? where user_id = ? and status = 'pending' and expires_at <= ?",
  )
    .bind(now, userId, now)
    .run();
}

function checkValues(fields: InputField[], raw: unknown): Map<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InputError('invalid', 'values must be an object of field name to value.');
  }
  const given = raw as Record<string, unknown>;
  for (const k of Object.keys(given)) {
    if (!fields.some((f) => f.name === k)) {
      throw new InputError('invalid', `"${k}" is not a field of this request.`);
    }
  }
  const out = new Map<string, string>();
  for (const f of fields) {
    const v = given[f.name];
    if (v !== undefined && typeof v !== 'string') {
      throw new InputError('invalid', `${f.label} must be text.`);
    }
    // Keep secret values verbatim (passwords may have leading/trailing spaces); trim non-secrets.
    const value = typeof v === 'string' ? (f.kind === 'secret' ? v : v.trim()) : '';
    if (value.length > MAX_INPUT_VALUE) {
      throw new InputError('invalid', `${f.label} is too long.`);
    }
    if (value) out.set(f.name, value);
    else if (!f.optional) throw new InputError('invalid', `${f.label} is required.`);
  }
  if (out.size === 0) {
    throw new InputError('invalid', 'Enter at least one value.');
  }
  return out;
}

export interface CreateInputRequestParams {
  title: string;
  description?: string | null;
  fields: unknown;
  link?: unknown;
  taskId?: string | null;
  sessionId?: string | null;
  ttlMs?: number;
}

export async function createInputRequest(
  env: Env,
  userId: string,
  params: CreateInputRequestParams,
): Promise<InputRequestView> {
  await ensureInputTables(env.DB);
  await expireStale(env, userId);

  const title = typeof params.title === 'string' ? params.title.trim() : '';
  if (!title || title.length > MAX_INPUT_TITLE) {
    throw new InputError('invalid', `title must be 1 to ${MAX_INPUT_TITLE} characters.`);
  }

  let description: string | null = null;
  if (params.description !== undefined && params.description !== null && params.description !== '') {
    if (typeof params.description !== 'string' || params.description.length > MAX_INPUT_DESCRIPTION) {
      throw new InputError('invalid', `description must be at most ${MAX_INPUT_DESCRIPTION} characters.`);
    }
    description = params.description.trim();
  }

  const fieldsCheck = validateInputFields(params.fields);
  if (!fieldsCheck.ok) throw new InputError('invalid', fieldsCheck.error);
  const askInChat = plainChatInputReason(title, fieldsCheck.fields);
  if (askInChat) throw new InputError('invalid', askInChat);

  const linkCheck = validateInputLink(params.link);
  if (!linkCheck.ok) throw new InputError('invalid', linkCheck.error);

  const now = Date.now();
  const id = crypto.randomUUID();
  const ttlMs = Math.min(Math.max(params.ttlMs ?? REQUEST_TTL_MS, 60_000), 24 * 60 * 60_000);
  const expiresAt = now + ttlMs;
  const taskId = typeof params.taskId === 'string' && params.taskId.trim() ? params.taskId.trim() : null;
  const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : null;

  const row: RequestRow = {
    id,
    user_id: userId,
    task_id: taskId,
    session_id: sessionId,
    title,
    description,
    fields_json: JSON.stringify(fieldsCheck.fields),
    link_json: linkCheck.link ? JSON.stringify(linkCheck.link) : null,
    status: 'pending',
    provided_names_json: '[]',
    saved_vault_name: null,
    expires_at: expiresAt,
    created_at: now,
    decided_at: null,
  };

  await env.DB.prepare(
    `insert into input_requests
      (id, user_id, task_id, session_id, title, description, fields_json, link_json, status, provided_names_json, saved_vault_name, expires_at, created_at, decided_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', null, ?, ?, null)`,
  )
    .bind(
      row.id,
      row.user_id,
      row.task_id,
      row.session_id,
      row.title,
      row.description,
      row.fields_json,
      row.link_json,
      row.expires_at,
      row.created_at,
    )
    .run();

  return toView(row);
}

export interface CreatePaymentApprovalParams {
  merchant: string;
  merchantUrl?: string | null;
  checkoutUrl?: string | null;
  amount: string;
  description?: string | null;
  metaLabel?: string | null;
  metaSublabel?: string | null;
  items?: unknown;
  ctaVerb?: string | null;
  cardName?: string | null;
  paymentGrantId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  ttlMs?: number;
}

function normalizePaymentLineItems(raw: unknown): PaymentLineItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PaymentLineItem[] = [];
  for (const entry of raw.slice(0, 8)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 80) : '';
    const value = typeof obj.value === 'string' ? obj.value.trim().slice(0, 60) : '';
    if (!label || !value) continue;
    out.push({
      label,
      value,
      ...(obj.muted === true ? { muted: true } : {}),
    });
  }
  return out;
}

const FALLBACK_CARD_FIELDS: InputField[] = [
  { name: 'payment_card_holder', label: 'Name on card', kind: 'text', optional: true },
  { name: 'payment_card_number', label: 'Card number', kind: 'secret' },
  { name: 'payment_card_expiry', label: 'Expiry (MM/YY)', kind: 'text' },
  { name: 'payment_card_cvc', label: 'Security code', kind: 'secret' },
];

/**
 * Creates an inline Payment Approval request (Hark-style).
 * When the owner has saved Vault card(s), the card renders a 1-click Approve & Pay prompt
 * with card selection (showing only title + last4); when no card is saved yet, it falls back
 * to inline sealed card entry with "Save to Vault" enabled.
 */
export async function createPaymentApprovalRequest(
  env: Env,
  userId: string,
  params: CreatePaymentApprovalParams,
): Promise<InputRequestView> {
  await ensureInputTables(env.DB);
  await expireStale(env, userId);

  const merchant = typeof params.merchant === 'string' ? params.merchant.trim() : '';
  const amount = typeof params.amount === 'string' ? params.amount.trim() : '';
  if (!merchant || merchant.length > MAX_INPUT_TITLE) {
    throw new InputError('invalid', `merchant must be 1 to ${MAX_INPUT_TITLE} characters.`);
  }
  if (!amount || amount.length > 40) {
    throw new InputError('invalid', 'amount must be 1 to 40 characters.');
  }

  let description: string | null = null;
  if (params.description !== undefined && params.description !== null && params.description !== '') {
    if (typeof params.description !== 'string' || params.description.length > MAX_INPUT_DESCRIPTION) {
      throw new InputError('invalid', `description must be at most ${MAX_INPUT_DESCRIPTION} characters.`);
    }
    description = params.description.trim();
  }

  const availableCards = await listVaultCardSummaries(env, userId).catch(() => []);
  const requestedCard = typeof params.cardName === 'string' ? params.cardName.trim() : '';
  const selectedCard =
    (requestedCard
      ? availableCards.find((c) => c.name === requestedCard || c.id === requestedCard)
      : undefined) ?? availableCards[0];

  const merchantUrl =
    typeof params.merchantUrl === 'string' && isHttpsUrl(params.merchantUrl.trim())
      ? params.merchantUrl.trim()
      : null;
  const metaLabel =
    typeof params.metaLabel === 'string' && params.metaLabel.trim()
      ? params.metaLabel.trim().slice(0, 40)
      : null;
  const metaSublabel =
    typeof params.metaSublabel === 'string' && params.metaSublabel.trim()
      ? params.metaSublabel.trim().slice(0, 40)
      : null;
  const ctaVerb =
    typeof params.ctaVerb === 'string' && params.ctaVerb.trim()
      ? params.ctaVerb.trim().slice(0, 16)
      : null;
  const items = normalizePaymentLineItems(params.items);
  const now = Date.now();
  const id = crypto.randomUUID();
  const paymentGrantId =
    typeof params.paymentGrantId === 'string' && params.paymentGrantId.trim()
      ? params.paymentGrantId.trim().slice(0, 64)
      : id;
  const allowedHosts = buildAllowedPaymentHosts([merchantUrl, params.checkoutUrl]);

  const payment: PaymentApprovalMeta = {
    merchant,
    ...(merchantUrl ? { merchantUrl } : {}),
    amount,
    ...(description ? { description } : {}),
    ...(metaLabel ? { metaLabel } : {}),
    ...(metaSublabel ? { metaSublabel } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(ctaVerb ? { ctaVerb } : {}),
    cardName: selectedCard?.name ?? null,
    availableCards,
    paymentStatus: 'pending',
    paymentGrantId,
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
  };

  const fields: InputField[] = availableCards.length > 0 ? [] : FALLBACK_CARD_FIELDS;
  const ttlMs = Math.min(Math.max(params.ttlMs ?? REQUEST_TTL_MS, 60_000), 24 * 60 * 60_000);
  const expiresAt = now + ttlMs;
  const taskId = typeof params.taskId === 'string' && params.taskId.trim() ? params.taskId.trim() : null;
  const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : null;

  const row: RequestRow = {
    id,
    user_id: userId,
    task_id: taskId,
    session_id: sessionId,
    title: merchant,
    description,
    fields_json: JSON.stringify(fields),
    link_json: null,
    payment_json: JSON.stringify(payment),
    status: 'pending',
    provided_names_json: '[]',
    saved_vault_name: null,
    expires_at: expiresAt,
    created_at: now,
    decided_at: null,
  };

  await env.DB.prepare(
    `insert into input_requests
      (id, user_id, task_id, session_id, title, description, fields_json, link_json, payment_json, status, provided_names_json, saved_vault_name, expires_at, created_at, decided_at)
     values (?, ?, ?, ?, ?, ?, ?, null, ?, 'pending', '[]', null, ?, ?, null)`,
  )
    .bind(
      row.id,
      row.user_id,
      row.task_id,
      row.session_id,
      row.title,
      row.description,
      row.fields_json,
      row.payment_json,
      row.expires_at,
      row.created_at,
    )
    .run();

  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: id,
    grantId: paymentGrantId,
    event: 'grant_created',
    targetHost: allowedHosts[0] ?? null,
    detail: `${merchant} · ${amount}`,
  });

  return toView(row);
}

export async function getInputRequest(
  env: Env,
  userId: string,
  requestId: string,
): Promise<InputRequestView | null> {
  await ensureInputTables(env.DB);
  await expireStale(env, userId);
  const row = await env.DB.prepare(`select ${COLUMNS} from input_requests where id = ? and user_id = ?`)
    .bind(requestId, userId)
    .first<RequestRow>();
  return row ? toView(row) : null;
}

export async function listInputRequests(
  env: Env,
  userId: string,
  opts?: { taskId?: string; pendingOnly?: boolean; limit?: number },
): Promise<InputRequestView[]> {
  await ensureInputTables(env.DB);
  await expireStale(env, userId);
  const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 100);
  const clauses = ['user_id = ?'];
  const binds: unknown[] = [userId];
  if (opts?.taskId) {
    clauses.push('task_id = ?');
    binds.push(opts.taskId);
  }
  if (opts?.pendingOnly) {
    clauses.push("status = 'pending'");
  }
  binds.push(limit);

  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from input_requests where ${clauses.join(' and ')} order by created_at desc limit ?`,
  )
    .bind(...binds)
    .all<RequestRow>();
  return (results ?? []).map(toView);
}

export interface AnswerInputBody {
  values?: unknown;
  dismiss?: unknown;
  saveToVault?: unknown;
  saveTitle?: unknown;
  /** Approve a payment approval request using a saved Vault card (never exposes raw card values). */
  approvePayment?: unknown;
  /** Selected Vault card name or id when `approvePayment: true`. */
  cardName?: unknown;
}

export interface AnswerInputResult {
  request: InputRequestView;
  status: 'provided' | 'dismissed';
  names: string[];
  saved?: string;
  saveError?: string;
  approvedCard?: { name: string; title: string; last4: string | null };
}

export async function answerInputRequest(
  env: Env,
  userId: string,
  requestId: string,
  body: AnswerInputBody,
): Promise<AnswerInputResult> {
  await ensureInputTables(env.DB);
  await expireStale(env, userId);

  const r = await env.DB.prepare(`select ${COLUMNS} from input_requests where id = ? and user_id = ?`)
    .bind(requestId, userId)
    .first<RequestRow>();
  if (!r) throw new InputError('not_found', 'No such secure input request.');

  const payment = paymentOf(r);
  const currentPaymentStatus = payment ? resolvePaymentStatus(r.status, payment) : null;
  const isRetryFailedPayment =
    Boolean(payment) &&
    body.approvePayment === true &&
    r.status === 'provided' &&
    currentPaymentStatus === 'failed';

  if (r.status !== 'pending' && !isRetryFailedPayment) {
    throw new InputError('conflict', 'This request was already answered or expired.');
  }

  const now = Date.now();
  if (body.dismiss === true) {
    const { meta } = await env.DB.prepare(
      "update input_requests set status = 'dismissed', decided_at = ? where id = ? and user_id = ? and status = 'pending'",
    )
      .bind(now, requestId, userId)
      .run();
    if (meta.changes !== 1) {
      throw new InputError('conflict', 'This request was already answered or expired.');
    }
    if (payment) {
      await recordPaymentAuditEvent(env, {
        userId,
        taskId: r.task_id,
        requestId,
        grantId: payment.paymentGrantId ?? requestId,
        event: 'grant_dismissed',
        detail: `${payment.merchant} · ${payment.amount}`,
      });
    }
    return {
      request: toView({ ...r, status: 'dismissed', decided_at: now }),
      status: 'dismissed',
      names: [],
    };
  }

  if (body.approvePayment === true) {
    if (!payment) {
      throw new InputError('invalid', 'This request is not a payment approval.');
    }
    const chosenCardName =
      (typeof body.cardName === 'string' && body.cardName.trim()) ||
      payment.cardName ||
      payment.availableCards?.[0]?.name ||
      '';
    if (!chosenCardName) {
      throw new InputError('invalid', 'Select a payment card to approve this payment.');
    }

    let card: Awaited<ReturnType<typeof openVaultCardForPayment>>;
    try {
      card = await openVaultCardForPayment(env, userId, chosenCardName);
    } catch (err) {
      if (err instanceof VaultError) {
        throw new InputError(err.code, err.message);
      }
      throw err;
    }

    const scopeId = r.task_id ? taskScope(r.task_id) : CHAT_SCOPE;
    const grantExpiresAt = now + PAYMENT_GRANT_TTL_MS;
    const grantId = isRetryFailedPayment
      ? crypto.randomUUID()
      : (payment.paymentGrantId?.trim() || requestId);

    // Seal both card-specific refs (`<card>_number`, etc.) AND generic aliases (`payment_card_number`, etc.)
    // strictly into this task's sealed `input_values` scope with a short 10-min single-checkout grant.
    const toSeal = new Map<string, string>();
    for (const [k, v] of Object.entries(card.values)) {
      if (typeof v === 'string' && v.length > 0) {
        toSeal.set(`${card.name}_${k}`, v);
        toSeal.set(`payment_card_${k}`, v);
      }
    }
    if (toSeal.size === 0) {
      throw new InputError('invalid', 'Selected Vault card has no usable fields.');
    }

    const sealed = await Promise.all(
      [...toSeal.entries()].map(async ([name, value]) => ({
        name,
        enc: await sealUserData(env, userId, purposeOf(userId, scopeId, name), value),
      })),
    );
    const names = sealed.map((s) => s.name).sort();
    const namesJson = JSON.stringify(names);
    const nextPayment: PaymentApprovalMeta = {
      ...payment,
      cardName: card.name,
      approvedCardName: card.name,
      approvedCardTitle: card.title,
      approvedCardLast4: card.last4,
      paymentStatus: 'approved',
      paymentGrantId: grantId,
      grantExpiresAt,
      bankName: null,
      failureReason: null,
      unconfirmed: false,
    };
    const nextPaymentJson = JSON.stringify(nextPayment);

    const updateStmt = isRetryFailedPayment
      ? env.DB.prepare(
          "update input_requests set status = 'provided', payment_json = ?, provided_names_json = ?, decided_at = ? where id = ? and user_id = ? and status = 'provided'",
        ).bind(nextPaymentJson, namesJson, now, requestId, userId)
      : env.DB.prepare(
          "update input_requests set status = 'provided', payment_json = ?, provided_names_json = ?, decided_at = ? where id = ? and user_id = ? and status = 'pending' and expires_at > ?",
        ).bind(nextPaymentJson, namesJson, now, requestId, userId, now);

    const [first] = await env.DB.batch([
      updateStmt,
      ...sealed.map((v) =>
        env.DB.prepare(
          `insert into input_values (user_id, scope_id, name, request_id, value_enc, expires_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?)
           on conflict (user_id, scope_id, name) do update set
             request_id = excluded.request_id,
             value_enc = excluded.value_enc,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        ).bind(userId, scopeId, v.name, requestId, v.enc, grantExpiresAt, now),
      ),
    ]);

    if ((first?.meta?.changes ?? 0) !== 1) {
      throw new InputError('conflict', 'This request was already answered or expired.');
    }

    await recordPaymentAuditEvent(env, {
      userId,
      taskId: r.task_id,
      requestId,
      grantId,
      event: isRetryFailedPayment ? 'grant_retried' : 'grant_approved',
      refNames: names,
      targetHost: payment.allowedHosts?.[0] ?? null,
      detail: `${payment.merchant} · ${payment.amount} (${card.title}${card.last4 ? ` ${card.last4}` : ''})`,
    });

    return {
      request: toView({
        ...r,
        payment_json: nextPaymentJson,
        status: 'provided',
        provided_names_json: namesJson,
        decided_at: now,
      }),
      status: 'provided',
      names,
      approvedCard: { name: card.name, title: card.title, last4: card.last4 },
    };
  }

  const fields = fieldsOf(r);
  const values = checkValues(fields, body.values);
  const scopeId = r.task_id ? taskScope(r.task_id) : CHAT_SCOPE;
  const valueExpiresAt = payment
    ? now + PAYMENT_GRANT_TTL_MS
    : now + (r.task_id ? TASK_INPUT_VALUE_TTL_MS : CHAT_INPUT_VALUE_TTL_MS);

  const sealed = await Promise.all(
    [...values.entries()].map(async ([name, value]) => ({
      name,
      enc: await sealUserData(env, userId, purposeOf(userId, scopeId, name), value),
    })),
  );
  const names = sealed.map((s) => s.name).sort();
  const namesJson = JSON.stringify(names);

  const nextPaymentJson = payment
    ? JSON.stringify({
        ...payment,
        paymentStatus: 'approved',
        paymentGrantId: payment.paymentGrantId || requestId,
        grantExpiresAt: valueExpiresAt,
      } satisfies PaymentApprovalMeta)
    : r.payment_json ?? null;

  const [first] = await env.DB.batch([
    env.DB.prepare(
      "update input_requests set status = 'provided', payment_json = ?, provided_names_json = ?, decided_at = ? where id = ? and user_id = ? and status = 'pending' and expires_at > ?",
    ).bind(nextPaymentJson, namesJson, now, requestId, userId, now),
    ...sealed.map((v) =>
      env.DB.prepare(
        `insert into input_values (user_id, scope_id, name, request_id, value_enc, expires_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (user_id, scope_id, name) do update set
           request_id = excluded.request_id,
           value_enc = excluded.value_enc,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      ).bind(userId, scopeId, v.name, requestId, v.enc, valueExpiresAt, now),
    ),
  ]);

  if ((first?.meta?.changes ?? 0) !== 1) {
    throw new InputError('conflict', 'This request was already answered or expired.');
  }

  if (payment) {
    await recordPaymentAuditEvent(env, {
      userId,
      taskId: r.task_id,
      requestId,
      grantId: payment.paymentGrantId ?? requestId,
      event: 'grant_approved',
      refNames: names,
      targetHost: payment.allowedHosts?.[0] ?? null,
      detail: `${payment.merchant} · ${payment.amount} (inline card)`,
    });
  }

  let saved: string | undefined;
  let saveError: string | undefined;
  if (body.saveToVault === true) {
    const item = vaultFromInput(fields, new Set(values.keys()));
    if (item) {
      const saveTitle =
        typeof body.saveTitle === 'string' && body.saveTitle.trim() ? body.saveTitle.trim() : r.title;
      try {
        const created = await createVaultItem(env, userId, {
          title: saveTitle,
          kind: item.kind,
          fields: item.fields.map(({ from: _from, ...f }) => f),
          values: Object.fromEntries(item.fields.map((f) => [f.key, values.get(f.from)!])),
        });
        saved = created.name;
        await env.DB.prepare('update input_requests set saved_vault_name = ? where id = ? and user_id = ?')
          .bind(saved, requestId, userId)
          .run()
          .catch(() => {});
      } catch (e) {
        saveError =
          e instanceof Error
            ? `Provided, but could not save to Vault: ${e.message}`
            : 'Provided, but could not save to Vault.';
      }
    }
  }

  return {
    request: toView({
      ...r,
      payment_json: nextPaymentJson,
      status: 'provided',
      provided_names_json: namesJson,
      saved_vault_name: saved ?? null,
      decided_at: now,
    }),
    status: 'provided',
    names,
    ...(saved ? { saved } : {}),
    ...(saveError ? { saveError } : {}),
  };
}

function isPaymentCardSecretName(name: string, approvedCardName?: string | null): boolean {
  if (/^payment_card_/.test(name)) return true;
  if (approvedCardName && name.startsWith(`${approvedCardName}_`)) return true;
  return false;
}

async function findTaskPaymentRequestRow(
  env: Env,
  userId: string,
  taskId: string,
  requestId?: string | null,
): Promise<RequestRow | null> {
  await ensureInputTables(env.DB);
  if (requestId?.trim()) {
    const row = await env.DB.prepare(
      `select ${COLUMNS} from input_requests where id = ? and user_id = ? and task_id = ? and payment_json is not null`,
    )
      .bind(requestId.trim(), userId, taskId)
      .first<RequestRow>();
    if (row) return row;
  }
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from input_requests where user_id = ? and task_id = ? and payment_json is not null order by created_at desc limit 5`,
  )
    .bind(userId, taskId)
    .all<RequestRow>();
  return (results ?? [])[0] ?? null;
}

/** Immediately deletes all task-scoped payment card secret values from `input_values`. */
export async function revokeTaskPaymentCardValues(
  env: Env,
  userId: string,
  taskId: string,
  cardName?: string | null,
): Promise<number> {
  await ensureInputTables(env.DB);
  const scopeId = taskScope(taskId);
  let deleted = 0;
  const res1 = await env.DB.prepare(
    "delete from input_values where user_id = ? and scope_id = ? and name like 'payment_card_%'",
  )
    .bind(userId, scopeId)
    .run();
  deleted += Number(res1.meta?.changes ?? 0);

  if (cardName && INPUT_NAME.test(cardName)) {
    const res2 = await env.DB.prepare(
      'delete from input_values where user_id = ? and scope_id = ? and name like ?',
    )
      .bind(userId, scopeId, `${cardName}_%`)
      .run();
    deleted += Number(res2.meta?.changes ?? 0);
  }
  return deleted;
}

export interface TaskPaymentGrantState {
  requestId: string;
  grantId: string;
  paymentStatus: PaymentLifecycleStatus;
  allowedHosts: string[];
  grantExpiresAt: number | null;
  approvedCardName: string | null;
  substitutionCount: number;
  maxSubstitutions: number;
  active: boolean;
  expired: boolean;
}

/** Returns the active/latest payment grant state for a task (metadata only, never values). */
export async function getTaskPaymentGrantState(
  env: Env,
  userId: string,
  taskId: string,
  now = Date.now(),
): Promise<TaskPaymentGrantState | null> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId);
  if (!row) return null;
  const payment = paymentOf(row);
  if (!payment) return null;
  const paymentStatus = resolvePaymentStatus(row.status, payment);
  const grantId = payment.paymentGrantId || row.id;
  const grantExpiresAt = typeof payment.grantExpiresAt === 'number' ? payment.grantExpiresAt : null;
  const expired = Boolean(grantExpiresAt !== null && grantExpiresAt <= now);

  const countRow = await env.DB.prepare(
    "select count(*) as n from payment_audit_log where user_id = ? and grant_id = ? and event = 'substitution'",
  )
    .bind(userId, grantId)
    .first<{ n: number }>()
    .catch(() => null);
  const substitutionCount = Number(countRow?.n ?? 0);

  const active =
    (paymentStatus === 'approved' || paymentStatus === 'awaiting_bank') &&
    !expired &&
    substitutionCount < MAX_PAYMENT_GRANT_SUBSTITUTIONS;

  return {
    requestId: row.id,
    grantId,
    paymentStatus,
    allowedHosts: payment.allowedHosts ?? [],
    grantExpiresAt,
    approvedCardName: payment.approvedCardName ?? payment.cardName ?? null,
    substitutionCount,
    maxSubstitutions: MAX_PAYMENT_GRANT_SUBSTITUTIONS,
    active,
    expired,
  };
}

/** Transitions an approved payment into `awaiting_bank` (3DS / bank-app push approval) and extends its grant lease. */
export async function markPaymentAwaitingBank(
  env: Env,
  userId: string,
  taskId: string,
  opts: { requestId?: string; bankName?: string; message?: string; timeoutSeconds?: number } = {},
): Promise<{ request: InputRequestView; holdAliveUntil: number }> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId, opts.requestId);
  if (!row) throw new InputError('not_found', 'No payment approval request found for this task.');
  const payment = paymentOf(row);
  if (!payment) throw new InputError('invalid', 'Request is not a payment approval.');

  const now = Date.now();
  const holdDurationMs = Math.min(Math.max((opts.timeoutSeconds ?? 300) * 1000, 60_000), PAYMENT_BANK_HOLD_MAX_MS);
  const holdAliveUntil = now + holdDurationMs;
  const nextGrantExpiresAt = Math.max(payment.grantExpiresAt ?? 0, holdAliveUntil);
  const bankName = opts.bankName?.trim().slice(0, 40) || payment.bankName || null;

  const nextPayment: PaymentApprovalMeta = {
    ...payment,
    paymentStatus: 'awaiting_bank',
    ...(bankName ? { bankName } : {}),
    grantExpiresAt: nextGrantExpiresAt,
  };
  const nextPaymentJson = JSON.stringify(nextPayment);
  const scopeId = taskScope(taskId);

  await env.DB.batch([
    env.DB.prepare('update input_requests set payment_json = ? where id = ? and user_id = ?').bind(
      nextPaymentJson,
      row.id,
      userId,
    ),
    env.DB.prepare(
      "update input_values set expires_at = ? where user_id = ? and scope_id = ? and expires_at < ?",
    ).bind(nextGrantExpiresAt, userId, scopeId, nextGrantExpiresAt),
  ]);

  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: row.id,
    grantId: payment.paymentGrantId ?? row.id,
    event: 'awaiting_bank',
    detail: bankName ? `${bankName}: ${opts.message || '3DS approval'}` : (opts.message || '3DS approval'),
  });

  return {
    request: toView({ ...row, payment_json: nextPaymentJson }),
    holdAliveUntil,
  };
}

/** Marks a payment `paid` and immediately revokes/deletes all task-scoped card values from `input_values`. */
export async function confirmTaskPayment(
  env: Env,
  userId: string,
  taskId: string,
  opts: { requestId?: string; receipt?: string; amount?: string } = {},
): Promise<{ request: InputRequestView; revokedCount: number }> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId, opts.requestId);
  if (!row) throw new InputError('not_found', 'No payment approval request found for this task.');
  const payment = paymentOf(row);
  if (!payment) throw new InputError('invalid', 'Request is not a payment approval.');

  const now = Date.now();
  const receiptNumber = opts.receipt?.trim().slice(0, 120) || payment.receiptNumber || null;
  const finalAmount = opts.amount?.trim().slice(0, 40) || payment.finalAmount || null;

  const nextPayment: PaymentApprovalMeta = {
    ...payment,
    paymentStatus: 'paid',
    grantExpiresAt: now,
    bankName: null,
    failureReason: null,
    unconfirmed: false,
    ...(receiptNumber ? { receiptNumber } : {}),
    ...(finalAmount ? { finalAmount } : {}),
    paidAt: now,
  };
  const nextPaymentJson = JSON.stringify(nextPayment);

  await env.DB.prepare('update input_requests set payment_json = ?, decided_at = coalesce(decided_at, ?) where id = ? and user_id = ?')
    .bind(nextPaymentJson, now, row.id, userId)
    .run();

  const revokedCount = await revokeTaskPaymentCardValues(
    env,
    userId,
    taskId,
    payment.approvedCardName ?? payment.cardName ?? null,
  );

  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: row.id,
    grantId: payment.paymentGrantId ?? row.id,
    event: 'payment_confirmed',
    detail: [receiptNumber ? `receipt=${receiptNumber}` : null, finalAmount || payment.amount].filter(Boolean).join(' · '),
  });
  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: row.id,
    grantId: payment.paymentGrantId ?? row.id,
    event: 'secrets_revoked',
    detail: `Revoked ${revokedCount} card secret(s) on payment confirmation`,
  });

  return {
    request: toView({ ...row, payment_json: nextPaymentJson }),
    revokedCount,
  };
}

/** Marks a payment `failed` and immediately revokes/deletes all task-scoped card values from `input_values`. */
export async function failTaskPayment(
  env: Env,
  userId: string,
  taskId: string,
  opts: { requestId?: string; reason?: string } = {},
): Promise<{ request: InputRequestView; revokedCount: number }> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId, opts.requestId);
  if (!row) throw new InputError('not_found', 'No payment approval request found for this task.');
  const payment = paymentOf(row);
  if (!payment) throw new InputError('invalid', 'Request is not a payment approval.');

  const now = Date.now();
  const failureReason = opts.reason?.trim().slice(0, 200) || 'Payment failed';

  const nextPayment: PaymentApprovalMeta = {
    ...payment,
    paymentStatus: 'failed',
    grantExpiresAt: now,
    bankName: null,
    failureReason,
  };
  const nextPaymentJson = JSON.stringify(nextPayment);

  await env.DB.prepare('update input_requests set payment_json = ? where id = ? and user_id = ?')
    .bind(nextPaymentJson, row.id, userId)
    .run();

  const revokedCount = await revokeTaskPaymentCardValues(
    env,
    userId,
    taskId,
    payment.approvedCardName ?? payment.cardName ?? null,
  );

  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: row.id,
    grantId: payment.paymentGrantId ?? row.id,
    event: 'payment_failed',
    detail: failureReason,
  });
  await recordPaymentAuditEvent(env, {
    userId,
    taskId,
    requestId: row.id,
    grantId: payment.paymentGrantId ?? row.id,
    event: 'secrets_revoked',
    detail: `Revoked ${revokedCount} card secret(s) on payment failure`,
  });

  return {
    request: toView({ ...row, payment_json: nextPaymentJson }),
    revokedCount,
  };
}

/** The task's approved charge that nobody has reported as paid or failed yet, if there is one. */
export async function getUnsettledPayment(
  env: Env,
  userId: string,
  taskId: string,
): Promise<{ requestId: string; merchant: string; amount: string } | null> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId);
  const payment = row ? paymentOf(row) : null;
  if (!row || !payment) return null;
  const status = resolvePaymentStatus(row.status, payment);
  if (row.status !== 'provided' || (status !== 'approved' && status !== 'awaiting_bank')) return null;
  return { requestId: row.id, merchant: payment.merchant, amount: payment.amount };
}

/** The work ended without saying how the charge went: stop showing it as in progress, and claim nothing. */
export async function markPaymentUnconfirmed(
  env: Env,
  userId: string,
  taskId: string,
  requestId: string,
): Promise<InputRequestView | null> {
  const row = await findTaskPaymentRequestRow(env, userId, taskId, requestId);
  const payment = row ? paymentOf(row) : null;
  if (!row || !payment) return null;
  const nextPaymentJson = JSON.stringify({ ...payment, unconfirmed: true } satisfies PaymentApprovalMeta);
  await env.DB.prepare('update input_requests set payment_json = ? where id = ? and user_id = ?')
    .bind(nextPaymentJson, row.id, userId)
    .run();
  return toView({ ...row, payment_json: nextPaymentJson });
}

/** Checks whether a payment card substitution targeting `targetHost` is permitted under the task's grant. */
export function validatePaymentGrantHost(
  grant: TaskPaymentGrantState | null,
  targetHost: string | null | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (!grant) {
    return { ok: false, reason: 'No approved payment grant exists for this task.' };
  }
  if (!grant.active) {
    if (grant.paymentStatus === 'paid') {
      return { ok: false, reason: 'Payment is already confirmed paid; card secrets were revoked.' };
    }
    if (grant.paymentStatus === 'failed') {
      return { ok: false, reason: 'Payment failed and card secrets were revoked.' };
    }
    if (grant.expired) {
      return { ok: false, reason: 'Payment grant expired (10-minute window); request fresh approval.' };
    }
    if (grant.substitutionCount >= grant.maxSubstitutions) {
      return { ok: false, reason: 'Payment grant substitution limit reached.' };
    }
    return { ok: false, reason: `Payment grant is not active (status: ${grant.paymentStatus}).` };
  }
  if (targetHost && grant.allowedHosts.length > 0 && !isPaymentHostAllowed(targetHost, grant.allowedHosts)) {
    return {
      ok: false,
      reason: `Host "${targetHost}" is not bound to this payment grant (allowed: ${grant.allowedHosts.join(', ')}).`,
    };
  }
  return { ok: true };
}

/** Lists available secure input names (metadata only, never values) for Eevee chat or a task. */
export async function listAvailableInputNames(
  env: Env,
  userId: string,
  taskId?: string | null,
): Promise<Array<{ name: string; scope: 'chat' | 'task'; updatedAt: number }>> {
  await ensureInputTables(env.DB);
  const now = Date.now();
  const scopes = taskId ? [CHAT_SCOPE, taskScope(taskId)] : [CHAT_SCOPE];
  const placeholders = scopes.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `select name, scope_id, updated_at from input_values where user_id = ? and scope_id in (${placeholders}) and expires_at > ? order by updated_at desc`,
  )
    .bind(userId, ...scopes, now)
    .all<{ name: string; scope_id: string; updated_at: number }>();

  const byName = new Map<string, { name: string; scope: 'chat' | 'task'; updatedAt: number }>();
  for (const row of results ?? []) {
    const scope = row.scope_id === CHAT_SCOPE ? 'chat' : 'task';
    const existing = byName.get(row.name);
    // Task-scoped values override chat-scoped values of the same name.
    if (!existing || (scope === 'task' && existing.scope === 'chat')) {
      byName.set(row.name, { name: row.name, scope, updatedAt: row.updated_at });
    }
  }
  return Array.from(byName.values());
}

/**
 * Copies active chat-scoped secure input values into a task's own scope (`task:<taskId>`)
 * so the task owns a durable sealed snapshot across sandbox sleep/wake cycles.
 * If `allowedNames` is omitted or empty, copies all active unexpired chat-scoped values.
 */
export async function attachChatInputsToTask(
  env: Env,
  userId: string,
  taskId: string,
  allowedNames?: string[],
): Promise<string[]> {
  await ensureInputTables(env.DB);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    'select name, scope_id, request_id, value_enc, expires_at, updated_at from input_values where user_id = ? and scope_id = ? and expires_at > ?',
  )
    .bind(userId, CHAT_SCOPE, now)
    .all<ValueRow>();

  const filter =
    allowedNames && allowedNames.length > 0
      ? new Set(allowedNames.filter((n) => typeof n === 'string' && INPUT_NAME.test(n)))
      : null;

  const targetScope = taskScope(taskId);
  const targetExpires = now + TASK_INPUT_VALUE_TTL_MS;
  const attached: string[] = [];

  for (const row of results ?? []) {
    if (filter && !filter.has(row.name)) continue;
    try {
      const plain = await openUserData(env, userId, purposeOf(userId, CHAT_SCOPE, row.name), row.value_enc);
      const reSealed = await sealUserData(env, userId, purposeOf(userId, targetScope, row.name), plain);
      await env.DB.prepare(
        `insert into input_values (user_id, scope_id, name, request_id, value_enc, expires_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (user_id, scope_id, name) do update set
           request_id = excluded.request_id,
           value_enc = excluded.value_enc,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
        .bind(userId, targetScope, row.name, row.request_id, reSealed, targetExpires, now)
        .run();
      attached.push(row.name);
    } catch (e) {
      if (e instanceof SecretsUnavailable) throw e;
      // Skip undecryptable legacy row rather than failing the task launch.
    }
  }

  return attached.sort();
}

/**
 * Decrypts all active secure input values available to a specific task (task-scoped + fallback chat-scoped).
 * Strictly server-side / authenticated task runtime only; never returned to chat models or UI.
 */
export async function openSecureInputsForTask(
  env: Env,
  userId: string,
  taskId: string,
  opts?: { targetHost?: string | null },
): Promise<Map<string, string>> {
  await ensureInputTables(env.DB);
  const now = Date.now();
  const targetScope = taskScope(taskId);
  const [{ results }, grant] = await Promise.all([
    env.DB.prepare(
      'select name, scope_id, request_id, value_enc, expires_at, updated_at from input_values where user_id = ? and scope_id in (?, ?) and expires_at > ?',
    )
      .bind(userId, CHAT_SCOPE, targetScope, now)
      .all<ValueRow>(),
    getTaskPaymentGrantState(env, userId, taskId, now).catch(() => null),
  ]);

  const cardAccessAllowed = grant
    ? validatePaymentGrantHost(grant, opts?.targetHost).ok
    : true;

  const out = new Map<string, string>();
  // Apply chat-scoped first, then task-scoped so task-specific values win on collision.
  const ordered = [...(results ?? [])].sort((a, b) =>
    a.scope_id === b.scope_id ? 0 : a.scope_id === CHAT_SCOPE ? -1 : 1,
  );
  for (const row of ordered) {
    if (!cardAccessAllowed && isPaymentCardSecretName(row.name, grant?.approvedCardName)) {
      continue;
    }
    try {
      const plain = await openUserData(env, userId, purposeOf(userId, row.scope_id, row.name), row.value_enc);
      out.set(row.name, plain);
    } catch (e) {
      if (e instanceof SecretsUnavailable) throw e;
    }
  }
  return out;
}

/** Deletes task-scoped sealed values once a task finishes or is cancelled. */
export async function deleteTaskInputValues(env: Env, userId: string, taskId: string): Promise<void> {
  await ensureInputTables(env.DB);
  await env.DB.prepare('delete from input_values where user_id = ? and scope_id = ?')
    .bind(userId, taskScope(taskId))
    .run()
    .catch(() => {});
}
