// Eevee Vault D1 store.
// Adapted 1:1 from handlemotion/dorks apps/cloud/src/runtime/vault.ts for single-user accounts.
// Values are sealed per-user with HKDF(SECRETS_KEK, userId) + AES-GCM using
// `vault|<userId>|<itemId>` as AAD. Listing never decrypts values.
import type { PaymentCardSummary } from '@eevee/shared';
import type { Env } from '../env.js';
import { openUserData, sealUserData, SecretsUnavailable } from '../secrets.js';
import {
  freeVaultName,
  isVaultKind,
  MAX_VAULT_FIELDS,
  MAX_VAULT_ITEMS,
  MAX_VAULT_TITLE,
  MAX_VAULT_URL,
  MAX_VAULT_VALUE,
  VAULT_FIELD_KEY,
  VAULT_NAME,
  VAULT_TEMPLATES,
  vaultNameFrom,
  vaultRef,
  vaultRefs,
  type TaskVaultEntry,
  type TaskVaultMetadataEntry,
  type VaultField,
  type VaultFieldKind,
  type VaultItemView,
  type VaultKind,
} from './types.js';

export class VaultError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  constructor(
    readonly code: 'invalid' | 'forbidden' | 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.status = ({ invalid: 400, forbidden: 403, not_found: 404, conflict: 409 } as const)[code];
  }
}

type ItemRow = {
  id: string;
  user_id: string;
  name: string;
  title: string;
  kind: VaultKind;
  url: string | null;
  fields: string;
  value_enc: string;
  updated_at: number;
  last_used_at: number | null;
};

type Values = Record<string, string>;

const COLUMNS = 'id, user_id, name, title, kind, url, fields, value_enc, updated_at, last_used_at';
const fieldsOf = (r: Pick<ItemRow, 'fields'>): VaultField[] => JSON.parse(r.fields) as VaultField[];
const purposeOf = (userId: string, id: string): string => `vault|${userId}|${id}`;

function view(r: ItemRow): VaultItemView {
  const fields = fieldsOf(r);
  return {
    id: r.id,
    name: r.name,
    title: r.title,
    kind: r.kind,
    url: r.url,
    fields,
    refs: vaultRefs({ name: r.name, kind: r.kind, fields }),
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
  };
}

const seal = (env: Env, userId: string, id: string, values: Values) =>
  sealUserData(env, userId, purposeOf(userId, id), JSON.stringify(values));

async function open(env: Env, r: ItemRow): Promise<Values> {
  try {
    return JSON.parse(await openUserData(env, r.user_id, purposeOf(r.user_id, r.id), r.value_enc)) as Values;
  } catch (e) {
    if (e instanceof SecretsUnavailable) throw e;
    throw new VaultError('conflict', `${r.title} could not be decrypted.`);
  }
}

const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim()) throw new VaultError('invalid', `${what} is required.`);
  if (v.length > max) throw new VaultError('invalid', `${what} is longer than ${max} characters.`);
  return v.trim();
};

function checkUrl(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > MAX_VAULT_URL) {
    throw new VaultError('invalid', 'url must be a web address.');
  }
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
    return u.toString();
  } catch {
    throw new VaultError('invalid', 'url must be an http or https address.');
  }
}

function checkKind(v: unknown): VaultKind {
  if (!isVaultKind(v)) throw new VaultError('invalid', 'kind must be login, card, secret, or note.');
  return v;
}

const VALID_FIELD_KINDS = new Set<VaultFieldKind>(['text', 'email', 'secret']);

function checkFields(kind: VaultKind, raw: unknown): VaultField[] {
  if (raw === undefined) return VAULT_TEMPLATES[kind];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VAULT_FIELDS) {
    throw new VaultError('invalid', `fields must list 1 to ${MAX_VAULT_FIELDS} fields.`);
  }
  const fields: VaultField[] = raw.map((f, i) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw new VaultError('invalid', `fields[${i}] must be an object.`);
    }
    const obj = f as Record<string, unknown>;
    if (
      typeof obj.key !== 'string' ||
      !VAULT_FIELD_KEY.test(obj.key) ||
      typeof obj.label !== 'string' ||
      !obj.label.trim() ||
      obj.label.length > 80 ||
      typeof obj.kind !== 'string' ||
      !VALID_FIELD_KINDS.has(obj.kind as VaultFieldKind)
    ) {
      throw new VaultError(
        'invalid',
        `fields[${i}] needs a key (a letter, then letters, digits or _), a label and a kind (text, email or secret).`,
      );
    }
    return {
      key: obj.key,
      label: obj.label.trim(),
      kind: obj.kind as VaultFieldKind,
      ...(obj.optional === true ? { optional: true } : {}),
    };
  });
  if (new Set(fields.map((f) => f.key)).size !== fields.length) {
    throw new VaultError('invalid', 'Field keys must be unique.');
  }
  return fields;
}

function checkValues(fields: VaultField[], raw: unknown, partial: boolean): Values {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultError('invalid', 'values must be an object of field key to value.');
  }
  const given = raw as Record<string, unknown>;
  for (const k of Object.keys(given)) {
    if (!fields.some((f) => f.key === k)) {
      throw new VaultError('invalid', `${k} is not a field of this item.`);
    }
  }
  const out: Values = {};
  for (const f of fields) {
    const v = given[f.key];
    if (v !== undefined && typeof v !== 'string') {
      throw new VaultError('invalid', `${f.label} must be text.`);
    }
    // Keep secrets verbatim (passwords may have leading/trailing spaces); trim non-secrets.
    const value = typeof v === 'string' ? (f.kind === 'secret' ? v : v.trim()) : '';
    if (value.length > MAX_VAULT_VALUE) {
      throw new VaultError('invalid', `${f.label} is too long.`);
    }
    if (value) out[f.key] = value;
    else if (!partial && !f.optional) throw new VaultError('invalid', `${f.label} is required.`);
  }
  return out;
}

export async function listVault(env: Env, userId: string): Promise<VaultItemView[]> {
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? order by title collate nocase, name`,
  )
    .bind(userId)
    .all<ItemRow>();
  return results.map(view);
}

export async function createVaultItem(
  env: Env,
  userId: string,
  body: Record<string, unknown>,
): Promise<VaultItemView> {
  const kind = checkKind(body.kind);
  const title = text(body.title, 'title', MAX_VAULT_TITLE);
  const url = checkUrl(body.url);
  const fields = checkFields(kind, body.fields);
  const values = checkValues(fields, body.values, false);

  const count = await env.DB.prepare('select count(*) as n from vault_items where user_id = ?')
    .bind(userId)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_VAULT_ITEMS) {
    throw new VaultError(
      'conflict',
      `Your vault is full (${MAX_VAULT_ITEMS} items). Delete ones you no longer need first.`,
    );
  }

  let name: string;
  if (body.name !== undefined && body.name !== null && body.name !== '') {
    if (typeof body.name !== 'string' || !VAULT_NAME.test(body.name)) {
      throw new VaultError(
        'invalid',
        'name must be a lowercase letter, then lowercase letters, digits or _ (at most 32).',
      );
    }
    name = body.name;
  } else {
    const base = vaultNameFrom(title);
    const { results } = await env.DB.prepare(
      'select name from vault_items where user_id = ? and name like ?',
    )
      .bind(userId, `${base.slice(0, 24)}%`)
      .all<{ name: string }>();
    name = freeVaultName(base, new Set(results.map((r) => r.name)));
  }

  const now = Date.now();
  const id = crypto.randomUUID();
  const valueEnc = await seal(env, userId, id, values);
  const row: ItemRow = {
    id,
    user_id: userId,
    name,
    title,
    kind,
    url,
    fields: JSON.stringify(fields),
    value_enc: valueEnc,
    updated_at: now,
    last_used_at: null,
  };

  try {
    await env.DB.prepare(
      'insert into vault_items (id, user_id, name, title, kind, url, fields, value_enc, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(id, userId, name, title, kind, url, row.fields, valueEnc, now, now)
      .run();
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) {
      throw new VaultError('conflict', `There is already an item named ${name} in your vault.`);
    }
    throw e;
  }
  return view(row);
}

export async function updateVaultItem(
  env: Env,
  userId: string,
  id: string,
  body: Record<string, unknown>,
): Promise<VaultItemView> {
  const r = await env.DB.prepare(`select ${COLUMNS} from vault_items where id = ? and user_id = ?`)
    .bind(id, userId)
    .first<ItemRow>();
  if (!r) throw new VaultError('not_found', 'No such vault item.');

  const title = body.title === undefined ? r.title : text(body.title, 'title', MAX_VAULT_TITLE);
  const url = body.url === undefined ? r.url : checkUrl(body.url);
  let enc = r.value_enc;
  if (body.values !== undefined) {
    const saved = await open(env, r).catch((e) => {
      if (e instanceof VaultError) return null;
      throw e;
    });
    // Nothing to merge with when the saved values cannot be read: the new ones must be complete.
    const next = { ...saved, ...checkValues(fieldsOf(r), body.values, saved !== null) };
    enc = await seal(env, userId, r.id, next);
  }

  const now = Date.now();
  const { meta } = await env.DB.prepare(
    'update vault_items set title = ?, url = ?, value_enc = ?, updated_at = ? where id = ? and user_id = ? and value_enc = ? and updated_at = ?',
  )
    .bind(title, url, enc, now, r.id, userId, r.value_enc, r.updated_at)
    .run();
  if (meta.changes !== 1) {
    throw new VaultError('conflict', 'This item was modified concurrently. Try again.');
  }

  return view({ ...r, title, url, value_enc: enc, updated_at: now });
}

export async function deleteVaultItem(env: Env, userId: string, id: string): Promise<void> {
  const { meta } = await env.DB.prepare('delete from vault_items where id = ? and user_id = ?')
    .bind(id, userId)
    .run();
  if ((meta.changes ?? 0) === 0) throw new VaultError('not_found', 'No such vault item.');
}

function extractCardLast4(values: Values): string | null {
  const raw = values.number || values.card_number || values.pan || '';
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/**
 * Returns metadata-only summaries of the user's saved Vault payment cards (including safe last4).
 * Never exposes full card numbers or CVCs.
 */
export async function listVaultCardSummaries(
  env: Env,
  userId: string,
): Promise<PaymentCardSummary[]> {
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? and kind = 'card' order by coalesce(last_used_at, 0) desc, title collate nocase, name`,
  )
    .bind(userId)
    .all<ItemRow>();
  const out: PaymentCardSummary[] = [];
  for (const r of results ?? []) {
    let last4: string | null = null;
    try {
      const values = await open(env, r);
      last4 = extractCardLast4(values);
    } catch {
      // Leave last4 null if item cannot be decrypted.
    }
    out.push({ id: r.id, name: r.name, title: r.title, last4 });
  }
  return out;
}

/**
 * Returns metadata-only Vault descriptors safe to pass into a cloud task worker.
 * NEVER includes raw passwords, card numbers, CVCs, or secret values.
 */
export async function listVaultMetadataForTask(
  env: Env,
  userId: string,
): Promise<TaskVaultMetadataEntry[]> {
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? order by title collate nocase, name`,
  )
    .bind(userId)
    .all<ItemRow>();
  if (!results || results.length === 0) return [];

  const entries: TaskVaultMetadataEntry[] = [];
  for (const r of results) {
    const fields = fieldsOf(r);
    const refs = vaultRefs({ name: r.name, kind: r.kind, fields });
    let last4: string | null;
    try {
      last4 = extractCardLast4(await open(env, r));
    } catch (e) {
      if (e instanceof SecretsUnavailable) throw e;
      continue; // Nothing a task could use until the user saves it again.
    }
    entries.push({
      id: r.id,
      name: r.name,
      title: r.title,
      kind: r.kind,
      url: r.url,
      fields: fields.map((f) => f.key),
      refs,
      ...(r.kind === 'card' ? { last4 } : {}),
    });
  }
  return entries;
}

/**
 * Decrypts non-card Vault items (`login`, `secret`, `note`) into a blind `ref -> value` map
 * strictly for server-side hook substitution (`/v1/task-runtime/:taskId/inputs/values`).
 * Payment cards (`kind === 'card'`) are NEVER included here — they require explicit per-task
 * payment approval before being sealed into `task:<taskId>` input values.
 */
export async function openNonCardVaultSecretsForTask(
  env: Env,
  userId: string,
): Promise<{ values: Map<string, string>; lockedCardRefs: string[] }> {
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? order by title collate nocase, name`,
  )
    .bind(userId)
    .all<ItemRow>();
  const values = new Map<string, string>();
  const lockedCardRefs: string[] = [];

  for (const r of results ?? []) {
    const fields = fieldsOf(r);
    if (r.kind === 'card') {
      for (const f of fields) {
        lockedCardRefs.push(vaultRef(r.name, f.key, r.kind));
      }
      continue;
    }
    try {
      const opened = await open(env, r);
      for (const f of fields) {
        const val = opened[f.key];
        if (typeof val === 'string' && val.length > 0) {
          values.set(vaultRef(r.name, f.key, r.kind), val);
        }
      }
    } catch {
      // Skip undecryptable item.
    }
  }
  return { values, lockedCardRefs };
}

/**
 * Decrypts a single saved Vault payment card (`kind === 'card'`) strictly server-side
 * after the owner explicitly clicks Approve on a Payment Approval card, and bumps `last_used_at`.
 */
export async function openVaultCardForPayment(
  env: Env,
  userId: string,
  cardNameOrId: string,
): Promise<{
  id: string;
  name: string;
  title: string;
  last4: string | null;
  values: Record<string, string>;
}> {
  const lookup = cardNameOrId.trim();
  const r = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? and kind = 'card' and (name = ? or id = ?) limit 1`,
  )
    .bind(userId, lookup, lookup)
    .first<ItemRow>();
  if (!r) {
    throw new VaultError('not_found', 'Selected payment card was not found in your Vault.');
  }
  const values = await open(env, r);
  const now = Date.now();
  await env.DB.prepare('update vault_items set last_used_at = ? where id = ? and user_id = ?')
    .bind(now, r.id, userId)
    .run()
    .catch(() => {});
  return {
    id: r.id,
    name: r.name,
    title: r.title,
    last4: extractCardLast4(values),
    values,
  };
}

/**
 * Legacy helper kept for server-side redaction/compatibility. Never pass raw values to task workers.
 */
export async function openVaultForTask(env: Env, userId: string): Promise<TaskVaultEntry[]> {
  const { results } = await env.DB.prepare(
    `select ${COLUMNS} from vault_items where user_id = ? order by title collate nocase, name`,
  )
    .bind(userId)
    .all<ItemRow>();
  if (results.length === 0) return [];

  const entries: TaskVaultEntry[] = [];
  for (const r of results) {
    try {
      const values = await open(env, r);
      entries.push({
        name: r.name,
        title: r.title,
        kind: r.kind,
        url: r.url,
        values,
      });
    } catch {
      // Skip any undecryptable item rather than blocking the entire task.
    }
  }
  return entries;
}
