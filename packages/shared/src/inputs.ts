// Secure inputs (adapted from handlemotion/dorks packages/shared/src/inputs.ts):
// Eevee or a running task asks the owner for values it must use without ever reading
// (a login, a password, a payment card, a one-time code, an API key).
// The owner types them into an inline card in the chat or task view; values are sealed
// per-user and never enter the chat transcript or model context. Agents only ever hold
// a reference, `{{secret:NAME}}`, which runtime helpers / hooks substitute right before
// use and scrub from all outputs.

export const INPUT_FIELD_KINDS = ['text', 'email', 'secret', 'otp'] as const;
export type InputFieldKind = (typeof INPUT_FIELD_KINDS)[number];

export const INPUT_REQUEST_STATUSES = ['pending', 'provided', 'dismissed', 'expired'] as const;
export type InputRequestStatus = (typeof INPUT_REQUEST_STATUSES)[number];

/** A value's name: what the agent writes in `{{secret:NAME}}`. */
export const INPUT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const MAX_INPUT_FIELDS = 8;
export const MAX_INPUT_VALUE = 8 * 1024;
export const MAX_INPUT_TITLE = 80;
export const MAX_INPUT_DESCRIPTION = 500;
export const MAX_INPUT_FIELD_LABEL = 80;
export const MAX_INPUT_FIELD_DESCRIPTION = 200;
export const MAX_INPUT_URL = 500;
export const MAX_INPUT_LINK_LABEL = 40;
export const MAX_INPUT_LINK_URL = 2000;

export interface InputField {
  name: string;
  label: string;
  kind: InputFieldKind;
  /** Short hint shown as the input's placeholder, e.g. "Dashboard > API tokens". */
  description?: string;
  /** Optional https URL where the owner gets the value, shown as a link by its host. */
  url?: string;
  optional?: boolean;
}

/** Optional https action link shown on the card (e.g. OAuth sign-in or provider page). */
export interface InputLink {
  label: string;
  url: string;
}

/** Safe Vault payment card metadata shown on an approval card (never carries PAN or CVC). */
export interface PaymentCardSummary {
  id: string;
  name: string;
  title: string;
  last4?: string | null;
}

/** One line item in a payment approval invoice breakdown. */
export interface PaymentLineItem {
  label: string;
  value: string;
  /** Render dimmed and separated (e.g. estimated tax or fee line). */
  muted?: boolean;
}

/** Explicit server-tracked payment lifecycle state machine. */
export const PAYMENT_LIFECYCLE_STATUSES = [
  'pending',
  'approved',
  'awaiting_bank',
  'paid',
  'failed',
] as const;
export type PaymentLifecycleStatus = (typeof PAYMENT_LIFECYCLE_STATUSES)[number];

/** Well-known payment-processor iframe/checkout domains always permitted alongside the merchant host. */
export const PAYMENT_PROCESSOR_HOSTS = [
  'stripe.com',
  'adyen.com',
  'mercadopago.com',
  'mercadopago.com.mx',
  'conekta.io',
  'openpay.mx',
  'cybersource.com',
  'paypal.com',
  'braintreegateway.com',
  'checkout.com',
  'cardinalcommerce.com',
] as const;

/** Payment approval metadata attached to an InputRequestView when approving a purchase. */
export interface PaymentApprovalMeta {
  merchant: string;
  /** Optional merchant https:// URL for displaying a crisp favicon and binding allowed hosts. */
  merchantUrl?: string | null;
  amount: string;
  description?: string | null;
  /** Optional right-aligned header meta (e.g. "Tonight" or "Thu Nov 12"). */
  metaLabel?: string | null;
  /** Optional secondary right-aligned header meta (e.g. "Premium" or "Nonstop"). */
  metaSublabel?: string | null;
  /** Structured invoice breakdown rows (label on left, value on right). */
  items?: PaymentLineItem[];
  /** Action verb for primary CTA button (defaults to "Pay", e.g. "Pay $363 MXN" or "Book $321.00"). */
  ctaVerb?: string | null;
  /** Pre-selected Vault card slug name, if any. */
  cardName?: string | null;
  /** Saved Vault cards available to authorize (metadata + last4 only). */
  availableCards?: PaymentCardSummary[];
  /** Approved card details once the owner authorizes payment. */
  approvedCardName?: string | null;
  approvedCardTitle?: string | null;
  approvedCardLast4?: string | null;
  /** Server-tracked payment lifecycle status (pending -> approved -> awaiting_bank -> paid | failed). */
  paymentStatus?: PaymentLifecycleStatus;
  /** Deterministic idempotency grant ID for this payment request. */
  paymentGrantId?: string | null;
  /** Merchant host(s) bound to this payment grant (normalized lowercase hostnames). */
  allowedHosts?: string[];
  /** Epoch ms when the short-lived card-use grant expires. */
  grantExpiresAt?: number | null;
  /** Bank name shown when waiting for 3DS / bank-app approval (e.g. "Nu", "Amex"). */
  bankName?: string | null;
  /** Confirmation / receipt number reported by `eevee-pay confirm`. */
  receiptNumber?: string | null;
  /** Final charged amount if confirmed differently from initial estimate. */
  finalAmount?: string | null;
  /** Failure reason reported by `eevee-pay fail`. */
  failureReason?: string | null;
  /** Epoch ms when payment was confirmed paid. */
  paidAt?: number | null;
  /** The work ended without learning whether the approved charge went through. */
  unconfirmed?: boolean;
}

/** Extracts a normalized lowercase hostname (without leading `www.`) from an http(s) URL. */
export function extractPaymentHost(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const match = /^https?:\/\/([^/\s:?#]+)/i.exec(rawUrl.trim());
  if (!match?.[1]) return null;
  const host = match[1].toLowerCase().replace(/^www\./, '').trim();
  return host || null;
}

/** Builds the deduplicated list of allowed merchant hostnames for a payment grant. */
export function buildAllowedPaymentHosts(urls: Array<string | null | undefined>): string[] {
  const hosts = new Set<string>();
  for (const raw of urls) {
    const host = extractPaymentHost(raw);
    if (host) hosts.add(host);
  }
  return [...hosts];
}

/** Returns true if `candidateHost` matches one of `allowedHosts` or a known payment processor domain (exact or subdomain). */
export function isPaymentHostAllowed(candidateHost: string, allowedHosts: readonly string[]): boolean {
  const normalized = candidateHost.trim().toLowerCase().replace(/^www\./, '');
  if (!normalized) return false;
  const allAllowed = [...allowedHosts, ...PAYMENT_PROCESSOR_HOSTS];
  for (const allowed of allAllowed) {
    const base = allowed.trim().toLowerCase().replace(/^www\./, '');
    if (!base) continue;
    if (normalized === base || normalized.endsWith(`.${base}`)) return true;
  }
  return false;
}

/** Resolves the effective payment lifecycle state, preserving backward compatibility for legacy rows. */
export function resolvePaymentStatus(
  requestStatus: InputRequestStatus,
  payment: PaymentApprovalMeta | null | undefined,
): PaymentLifecycleStatus {
  if (!payment) return 'pending';
  if (payment.paymentStatus && (PAYMENT_LIFECYCLE_STATUSES as readonly string[]).includes(payment.paymentStatus)) {
    return payment.paymentStatus;
  }
  return requestStatus === 'provided' ? 'paid' : 'pending';
}

const UNCONFIRMED_AFTER_MS = 60 * 60_000;

/** True once an approved charge can no longer be in progress but nobody reported how it ended. */
export function isPaymentUnconfirmed(payment: PaymentApprovalMeta | null | undefined, now = Date.now()): boolean {
  if (payment?.paymentStatus !== 'approved' && payment?.paymentStatus !== 'awaiting_bank') return false;
  return (
    payment.unconfirmed === true ||
    (typeof payment.grantExpiresAt === 'number' && payment.grantExpiresAt + UNCONFIRMED_AFTER_MS < now)
  );
}

export interface PaymentCardView {
  subtitle: string;
  /** What happened to the charge. Null while it still waits for the user. */
  status: { label: string; tone: 'neutral' | 'ok' | 'warn' | 'err' } | null;
  /** Line items, or one total row when the merchant gave none. */
  rows: PaymentLineItem[];
  mutedRows: PaymentLineItem[];
  /** The invoice stays open once approved, so the user can see what they paid for. */
  showInvoice: boolean;
  /** Saved card that was charged, e.g. "Amex Gold 4242". */
  chargedCard: string | null;
}

/** What a payment card says in each state, the same on every surface. */
export function describePaymentCard(
  requestStatus: InputRequestStatus,
  payment: PaymentApprovalMeta,
  now = Date.now(),
): PaymentCardView {
  const description = payment.description?.trim() || null;
  const amount = payment.finalAmount || payment.amount;
  const items = payment.items ?? [];
  const rows = items.filter((item) => !item.muted);
  const view: PaymentCardView = {
    subtitle: description ?? 'Approve payment',
    status: null,
    rows: rows.length > 0 ? rows : [{ label: 'Total', value: amount }],
    mutedRows: items.filter((item) => item.muted),
    showInvoice: requestStatus === 'pending' || requestStatus === 'provided',
    chargedCard: payment.approvedCardTitle
      ? [payment.approvedCardTitle, payment.approvedCardLast4].filter(Boolean).join(' ')
      : null,
  };
  if (requestStatus === 'pending') return view;
  if (requestStatus !== 'provided') {
    return {
      ...view,
      subtitle: payment.amount,
      status: { label: requestStatus === 'dismissed' ? 'Dismissed' : 'Expired', tone: 'neutral' },
    };
  }
  const settled = description ?? 'Payment';
  if (isPaymentUnconfirmed(payment, now)) {
    return { ...view, subtitle: 'Could not confirm the charge', status: { label: 'Unconfirmed', tone: 'neutral' } };
  }
  switch (resolvePaymentStatus(requestStatus, payment)) {
    case 'awaiting_bank':
      return {
        ...view,
        subtitle: settled,
        status: { label: payment.bankName ? `Approve in ${payment.bankName}` : 'Approve in bank app', tone: 'warn' },
      };
    case 'failed':
      return { ...view, subtitle: payment.failureReason || 'Payment declined', status: { label: 'Failed', tone: 'err' } };
    case 'paid':
      return { ...view, subtitle: settled, status: { label: `Paid ${amount}`, tone: 'ok' } };
    default:
      return { ...view, subtitle: settled, status: { label: 'Paying…', tone: 'neutral' } };
  }
}

/** Only passwords, keys and card numbers are worth keeping in Vault. Codes expire and contact details are not secret. */
export function canSaveInputToVault(fields: readonly InputField[]): boolean {
  return fields.some((f) => f.kind === 'secret');
}

/** Why a request must be asked as a normal chat message instead of a secure card, or null when a card is right. */
export function plainChatInputReason(title: string, fields: readonly InputField[]): string | null {
  const words = [title, ...fields.flatMap((f) => [f.name, f.label])].join(' ');
  if (/captcha/i.test(words) && !/key/i.test(words)) {
    return 'A CAPTCHA is not a secret, so it never goes in a secure card. Read it yourself first. If you really cannot, send its picture to the chat and ask for the letters in a normal message.';
  }
  if (!fields.some((f) => f.kind === 'secret' || f.kind === 'otp')) {
    return 'Nothing here is secret (emails, phone numbers, names and addresses are not), so no secure card. Ask for it in one short normal chat message instead. Inside a task: eevee-task pause --message "<your question>".';
  }
  for (const field of fields) {
    if (field.kind !== 'secret') continue;
    const text = `${field.label} ${field.description ?? ''}`.trim();
    if (/\b[A-Za-z0-9._-]+\s+(?:or|and|\/)\s+[A-Za-z0-9._-]+\s+(?:password|passcode|pin|secret|token|key|login|credential)\b/i.test(text)) {
      return `Field "${field.label}" asks for two services in one secret input ("${text}"). Ask for ONE specific service per card and one specific credential per field (for example title "Google", description "user@gmail.com", field name "google_password", label "Password", url "https://accounts.google.com").`;
    }
  }
  return null;
}

/** Public view of a secure input or payment approval request: never carries raw values. */
export interface InputRequestView {
  id: string;
  taskId: string | null;
  sessionId: string | null;
  title: string;
  description: string | null;
  fields: InputField[];
  link: InputLink | null;
  payment?: PaymentApprovalMeta | null;
  status: InputRequestStatus;
  providedNames: string[];
  savedVaultName: string | null;
  expiresAt: number;
  createdAt: number;
  decidedAt: number | null;
}

/** `{{secret:NAME}}` anywhere in a tool's input or command. */
export const SECRET_REF = /\{\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\}\}/g;
export const secretRef = (name: string): string => `{{secret:${name}}}`;

export function isInputFieldKind(v: unknown): v is InputFieldKind {
  return typeof v === 'string' && (INPUT_FIELD_KINDS as readonly string[]).includes(v);
}

export function isHttpsUrl(raw: string, maxLen = MAX_INPUT_URL): boolean {
  if (!raw || raw.length > maxLen) return false;
  return /^https:\/\/[^\s/$.?#][^\s]*$/i.test(raw);
}

export function validateInputFields(raw: unknown): { ok: true; fields: InputField[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_INPUT_FIELDS) {
    return { ok: false, error: `fields must list 1 to ${MAX_INPUT_FIELDS} fields.` };
  }
  const fields: InputField[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `fields[${i}] must be an object.` };
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const label = typeof obj.label === 'string' ? obj.label.trim() : '';
    const kind = obj.kind;

    if (!INPUT_NAME.test(name)) {
      return {
        ok: false,
        error: `fields[${i}].name must start with a letter and use only letters, digits, or _ (max 64).`,
      };
    }
    if (seen.has(name)) {
      return { ok: false, error: `Duplicate field name "${name}".` };
    }
    seen.add(name);

    if (!label || label.length > MAX_INPUT_FIELD_LABEL) {
      return { ok: false, error: `fields[${i}].label must be 1 to ${MAX_INPUT_FIELD_LABEL} characters.` };
    }
    if (!isInputFieldKind(kind)) {
      return { ok: false, error: `fields[${i}].kind must be text, email, secret, or otp.` };
    }

    let description: string | undefined;
    if (obj.description !== undefined && obj.description !== null && obj.description !== '') {
      if (typeof obj.description !== 'string' || obj.description.length > MAX_INPUT_FIELD_DESCRIPTION) {
        return {
          ok: false,
          error: `fields[${i}].description must be at most ${MAX_INPUT_FIELD_DESCRIPTION} characters.`,
        };
      }
      description = obj.description.trim();
    }

    let url: string | undefined;
    if (obj.url !== undefined && obj.url !== null && obj.url !== '') {
      if (typeof obj.url !== 'string' || !isHttpsUrl(obj.url.trim(), MAX_INPUT_URL)) {
        return { ok: false, error: `fields[${i}].url must be an https:// URL.` };
      }
      url = obj.url.trim();
    }

    const optional = obj.optional === true ? true : undefined;

    fields.push({
      name,
      label,
      kind,
      ...(description ? { description } : {}),
      ...(url ? { url } : {}),
      ...(optional ? { optional } : {}),
    });
  }

  return { ok: true, fields };
}

export function validateInputLink(raw: unknown): { ok: true; link: InputLink | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, link: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'link must be an object with label and https url.' };
  }
  const obj = raw as Record<string, unknown>;
  const label = typeof obj.label === 'string' ? obj.label.trim() : '';
  const url = typeof obj.url === 'string' ? obj.url.trim() : '';
  if (!label || label.length > MAX_INPUT_LINK_LABEL) {
    return { ok: false, error: `link.label must be 1 to ${MAX_INPUT_LINK_LABEL} characters.` };
  }
  if (!isHttpsUrl(url, MAX_INPUT_LINK_URL)) {
    return { ok: false, error: 'link.url must be an https:// URL.' };
  }
  return { ok: true, link: { label, url } };
}

// ---- Redaction helpers (exact parity with handlemotion/dorks packages/shared/src/inputs.ts)

/** Shorter values would shred ordinary output; a 4-digit code is the shortest worth hiding. */
const MIN_SCRUB = 4;

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Pure UTF-8 -> Base64 encoder (zero DOM/Node global dependencies). */
const toBase64 = (s: string): string => {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(n >> 18) & 63];
    out += B64_CHARS[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64_CHARS[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64_CHARS[n & 63] : '=';
  }
  return out;
};

/** The forms a value commonly takes in output: as typed, base64, base64url, URL-encoded, JSON-escaped. */
export function secretVariants(value: string): string[] {
  if (value.length < MIN_SCRUB) return [];
  const b64 = toBase64(value);
  const all = [
    value,
    b64,
    b64.replace(/=+$/, ''),
    b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
  return [...new Set(all)].filter((v) => v.length >= MIN_SCRUB);
}

/**
 * Every form to hide for a set of values, longest first (so a value containing another is masked whole):
 * each value's variants, plus combined Basic auth headers (`<item>_username:password`) and card digits
 * with/without spaces or dashes.
 */
export function secretMasks(values: ReadonlyMap<string, string>): string[] {
  const out = new Set<string>();
  for (const [name, v] of values) {
    for (const m of secretVariants(v)) out.add(m);
    if (/^[\d -]{12,}$/.test(v)) {
      const digits = v.replace(/\D/g, '');
      for (const m of [
        digits,
        digits.replace(/(\d{4})(?=\d)/g, '$1 '),
        digits.replace(/(\d{4})(?=\d)/g, '$1-'),
      ]) {
        for (const x of secretVariants(m)) out.add(x);
      }
    }
    const user = /^(.+)_username$/.exec(name);
    const password = user ? values.get(`${user[1]}_password`) : undefined;
    if (password) {
      for (const m of secretVariants(`${v}:${password}`)) out.add(m);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Returns `text` with every mask in `masks` replaced by `[redacted]`. */
export function scrubSecrets(text: string, masks: readonly string[]): string {
  if (!text || masks.length === 0) return text;
  let out = text;
  for (const m of masks) {
    if (out.includes(m)) out = out.split(m).join('[redacted]');
  }
  return out;
}
