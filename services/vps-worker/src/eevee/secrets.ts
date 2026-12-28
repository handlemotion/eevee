/**
 * First-class blind secret substitution, payment-grant enforcement, and output scrubbing
 * for Eevee's native hosted task engine.
 *
 * Replaces the shell-hook workaround (`claude-secret-hook.js`) with native middleware
 * wrapped around every tool call (`bash`, MCP `browser_*`, MCP `computer_*`, file tools).
 */

export interface TaskRuntimeCredentials {
  serverUrl: string;
  taskId: string;
  token: string;
}

export interface PaymentGrantSnapshot {
  active?: boolean;
  expired?: boolean;
  paymentStatus?: string;
  grantExpiresAt?: number;
  approvedCardName?: string;
  allowedHosts?: string[];
}

export interface SecretFetchResult {
  values: Map<string, string>;
  lockedCardRefs: Set<string>;
  paymentGrant: PaymentGrantSnapshot | null;
}

const SECRET_REF_RE = /\{\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\}\}/g;
const FORBIDDEN_SECRET_PROBE_RE = /(?:runtime\.json|\/inputs\/values|claude-secret-hook|eevee-state\.json)/i;
const NETWORK_CMD_RE = /\b(?:curl|wget|nc|ncat|netcat|socat|fetch|http\.request|https\.request|urllib|requests\.(?:get|post|put))\b/i;
const MIN_SCRUB_LEN = 4;

const PAYMENT_PROCESSORS = [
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
];

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function secretVariants(value: string): string[] {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  const candidates = [
    value,
    b64,
    b64.replace(/=+$/, ''),
    b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
  return [...new Set(candidates)].filter((v) => v.length >= MIN_SCRUB_LEN);
}

export function buildSecretMasks(values: Map<string, string>): string[] {
  const out = new Set<string>();
  for (const [name, v] of values.entries()) {
    for (const m of secretVariants(v)) out.add(m);
    if (/^[\d -]{12,}$/.test(v)) {
      const digits = v.replace(/\D/g, '');
      for (const variant of [
        digits,
        digits.replace(/(\d{4})(?=\d)/g, '$1 '),
        digits.replace(/(\d{4})(?=\d)/g, '$1-'),
      ]) {
        for (const m of secretVariants(variant)) out.add(m);
      }
    }
    const userMatch = /^(.+)_username$/.exec(name);
    const pw = userMatch ? values.get(`${userMatch[1]}_password`) : undefined;
    if (pw) {
      for (const m of secretVariants(`${v}:${pw}`)) out.add(m);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function scrubSecretsFromText(text: string, masks: readonly string[]): string {
  let out = text;
  for (const mask of masks) {
    if (out.includes(mask)) out = out.split(mask).join('[redacted]');
  }
  return out;
}

export function mapStringsDeep<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === 'string') return fn(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStringsDeep(item, fn)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = mapStringsDeep(v, fn);
    }
    return out as T;
  }
  return value;
}

function isHostAllowed(host: string, allowed: readonly string[] | undefined): boolean {
  const h = host.toLowerCase().replace(/^www\./, '').trim();
  if (!h) return false;
  for (const base of [...(allowed ?? []), ...PAYMENT_PROCESSORS]) {
    const b = String(base || '').toLowerCase().replace(/^www\./, '').trim();
    if (b && (h === b || h.endsWith(`.${b}`))) return true;
  }
  return false;
}

function extractUrlsFromText(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/https?:\/\/([^/\s'"\\:]+)/gi)) {
    if (match[1]) out.push(match[1].toLowerCase());
  }
  return [...new Set(out)];
}

export function extractSecretRefs(value: unknown): string[] {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return [...new Set([...str.matchAll(SECRET_REF_RE)].map((m) => m[1]!).filter(Boolean))];
}

export class EeveeSecretGuard {
  private readonly runtime: TaskRuntimeCredentials | null;
  private readonly fetchImpl: typeof fetch;
  private cachedMasks: string[] = [];

  constructor(runtime: TaskRuntimeCredentials | null | undefined, fetchImpl: typeof fetch = fetch) {
    this.runtime = runtime?.serverUrl && runtime?.taskId && runtime?.token ? runtime : null;
    this.fetchImpl = fetchImpl;
  }

  private runtimeUrl(subpath: string): string {
    if (!this.runtime) return '';
    return `${this.runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(this.runtime.taskId)}${subpath}`;
  }

  async postAudit(payload: {
    event: 'substitution' | 'substitution_denied';
    toolName: string;
    refNames: string[];
    targetHost?: string | null;
    detail?: string | null;
  }): Promise<void> {
    if (!this.runtime) return;
    try {
      await this.fetchImpl(this.runtimeUrl('/payment/audit'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.runtime.token}`,
        },
        body: JSON.stringify(payload),
      });
    } catch {
      // Best-effort audit logging
    }
  }

  async fetchValues(): Promise<SecretFetchResult> {
    if (!this.runtime) {
      return { values: new Map(), lockedCardRefs: new Set(), paymentGrant: null };
    }
    const res = await this.fetchImpl(this.runtimeUrl('/inputs/values'), {
      headers: { authorization: `Bearer ${this.runtime.token}` },
    });
    if (!res.ok) {
      return { values: new Map(), lockedCardRefs: new Set(), paymentGrant: null };
    }
    const data = (await res.json().catch(() => ({}))) as {
      values?: Record<string, unknown>;
      lockedCardRefs?: unknown[];
      paymentGrant?: PaymentGrantSnapshot | null;
    };
    const values = new Map<string, string>();
    if (data.values && typeof data.values === 'object') {
      for (const [k, v] of Object.entries(data.values)) {
        if (typeof v === 'string') values.set(k, v);
      }
    }
    const lockedCardRefs = new Set(
      Array.isArray(data.lockedCardRefs)
        ? data.lockedCardRefs.filter((x): x is string => typeof x === 'string')
        : [],
    );
    const paymentGrant = data.paymentGrant && typeof data.paymentGrant === 'object' ? data.paymentGrant : null;
    if (values.size > 0) {
      this.cachedMasks = buildSecretMasks(values);
    }
    return { values, lockedCardRefs, paymentGrant };
  }

  /** Blocks probing runtime token/secret files directly from bash or file tools. */
  checkProbeDenied(toolName: string, rawInput: unknown): string | null {
    const str = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    if (FORBIDDEN_SECRET_PROBE_RE.test(str)) {
      return `Direct access to task secret runtime files/endpoints is blocked in ${toolName}. Use blind {{secret:NAME}} references instead.`;
    }
    return null;
  }

  /**
   * Resolves `{{secret:NAME}}` placeholders inside a tool input, enforcing active payment grants
   * and merchant host allowlists for card secrets.
   */
  async resolveToolInput<T>(
    toolName: string,
    input: T,
    opts: { isBash?: boolean } = {},
  ): Promise<{ ok: true; input: T; bashEnv?: Record<string, string> } | { ok: false; reason: string }> {
    const probeError = this.checkProbeDenied(toolName, input);
    if (probeError) return { ok: false, reason: probeError };

    const names = extractSecretRefs(input);
    if (names.length === 0) return { ok: true, input };

    const { values, lockedCardRefs, paymentGrant } = await this.fetchValues();
    const isCardRef = (n: string) =>
      /^payment_card_/.test(n) ||
      lockedCardRefs.has(n) ||
      Boolean(paymentGrant?.approvedCardName && n.startsWith(`${paymentGrant.approvedCardName}_`));

    const cardRefs = names.filter(isCardRef);
    const commandStr =
      opts.isBash && input && typeof input === 'object' && typeof (input as Record<string, unknown>).command === 'string'
        ? ((input as Record<string, unknown>).command as string)
        : '';

    if (cardRefs.length > 0) {
      if (!paymentGrant?.active || (paymentGrant.grantExpiresAt && Date.now() >= paymentGrant.grantExpiresAt)) {
        const reason =
          paymentGrant?.paymentStatus === 'paid'
            ? 'Payment is already confirmed paid; card secrets were revoked.'
            : paymentGrant?.expired
              ? 'Payment grant expired (10-minute window). Call `request_payment` for fresh approval.'
              : `Payment card secret(s) require explicit user approval (${cardRefs.join(', ')}). Call \`request_payment\` first.`;
        await this.postAudit({ event: 'substitution_denied', toolName, refNames: cardRefs, detail: reason });
        return { ok: false, reason };
      }
      if (opts.isBash) {
        const hosts = extractUrlsFromText(commandStr);
        const disallowedHost = hosts.find((h) => !isHostAllowed(h, paymentGrant.allowedHosts));
        if (disallowedHost || (NETWORK_CMD_RE.test(commandStr) && hosts.length === 0)) {
          const reason = disallowedHost
            ? `Blocked payment card substitution in bash targeting unapproved host "${disallowedHost}".`
            : 'Blocked payment card substitution in bash network command without an approved merchant host.';
          await this.postAudit({
            event: 'substitution_denied',
            toolName,
            refNames: cardRefs,
            targetHost: disallowedHost ?? null,
            detail: reason,
          });
          return { ok: false, reason };
        }
      }
      await this.postAudit({
        event: 'substitution',
        toolName,
        refNames: cardRefs,
        targetHost: opts.isBash ? (extractUrlsFromText(commandStr)[0] ?? null) : null,
      });
    }

    const locked = names.filter((n) => !values.has(n) && (lockedCardRefs.has(n) || /^payment_card_/.test(n)));
    if (locked.length > 0) {
      return {
        ok: false,
        reason: `Payment card secret(s) require user approval first (${locked.join(', ')}). Call \`request_payment\`.`,
      };
    }

    const missing = names.filter((n) => !values.has(n));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `Missing secure input(s): ${missing.join(', ')}. Request them via \`request_input\`.`,
      };
    }

    if (opts.isBash && commandStr) {
      const exportsLine = names.map((n) => `export EEVEE_SECRET_${n}=${shellQuote(values.get(n)!)}`).join('; ');
      const body = commandStr.replace(SECRET_REF_RE, (_m, n: string) => `\${EEVEE_SECRET_${n}}`);
      const updated = { ...(input as Record<string, unknown>), command: `${exportsLine}\n${body}` } as T;
      return { ok: true, input: updated };
    }

    const updated = mapStringsDeep(input, (s) =>
      s.replace(SECRET_REF_RE, (m, n: string) => (values.has(n) ? values.get(n)! : m)),
    );
    return { ok: true, input: updated };
  }

  /** Scrubs all known secret variants from any tool output or string before returning to the model or logs. */
  scrubOutput<T>(output: T): T {
    if (this.cachedMasks.length === 0) return output;
    return mapStringsDeep(output, (s) => scrubSecretsFromText(s, this.cachedMasks));
  }

  scrubText(text: string): string {
    if (this.cachedMasks.length === 0) return text;
    return scrubSecretsFromText(text, this.cachedMasks);
  }
}
