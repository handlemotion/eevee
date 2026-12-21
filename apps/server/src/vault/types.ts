// Eevee Vault types, templates, and naming helpers.
// Adapted 1:1 from handlemotion/dorks packages/shared/src/vault.ts.
import type { InputField } from '@eevee/shared';

export const VAULT_KINDS = ['login', 'card', 'secret', 'note'] as const;
export type VaultKind = (typeof VAULT_KINDS)[number];

export const VAULT_KIND_LABEL: Record<VaultKind, string> = {
  login: 'Login',
  card: 'Card',
  secret: 'Secret',
  note: 'Note',
};

export const VAULT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const VAULT_FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}$/;
export const MAX_VAULT_FIELDS = 8;
export const MAX_VAULT_VALUE = 8 * 1024;
export const MAX_VAULT_TITLE = 80;
export const MAX_VAULT_URL = 500;
export const MAX_VAULT_ITEMS = 500;

export type VaultFieldKind = 'text' | 'email' | 'secret';

export interface VaultField {
  key: string;
  label: string;
  kind: VaultFieldKind;
  optional?: boolean;
}

/** Default fields for each vault item kind. */
export const VAULT_TEMPLATES: Record<VaultKind, VaultField[]> = {
  login: [
    { key: 'username', label: 'Username or email', kind: 'text' },
    { key: 'password', label: 'Password', kind: 'secret' },
  ],
  card: [
    { key: 'holder', label: 'Name on card', kind: 'text', optional: true },
    { key: 'number', label: 'Card number', kind: 'secret' },
    { key: 'expiry', label: 'Expiry (MM/YY)', kind: 'text' },
    { key: 'cvc', label: 'Security code', kind: 'secret' },
  ],
  secret: [{ key: 'value', label: 'Value', kind: 'secret' }],
  note: [{ key: 'text', label: 'Note', kind: 'secret' }],
};

/** One item as returned by the API: never carries raw values. */
export interface VaultItemView {
  id: string;
  name: string;
  title: string;
  kind: VaultKind;
  url: string | null;
  fields: VaultField[];
  refs: string[];
  updatedAt: number;
  lastUsedAt: number | null;
}

/** Reference name of a field: `<item>_<field>`, or `<item>` for a lone secret value. */
export const vaultRef = (item: string, key: string, kind?: VaultKind): string =>
  kind === 'secret' && key === 'value' ? item : `${item}_${key}`;

export const vaultRefs = (item: {
  name: string;
  kind: VaultKind;
  fields: Array<Pick<VaultField, 'key'>>;
}): string[] => item.fields.map((f) => vaultRef(item.name, f.key, item.kind));

/** Derives a clean slug name from a title: "Stripe (live) login" -> "stripe_live_login". */
export function vaultNameFrom(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/, '');
  const name = /^[a-z]/.test(slug) ? slug : `item_${slug}`.slice(0, 32).replace(/_+$/, '');
  return VAULT_NAME.test(name) ? name : 'item';
}

/** Picks the first unused name: `name`, then `name_2`, `name_3`... */
export function freeVaultName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const n = `${name.slice(0, 32 - String(i).length - 1).replace(/_+$/, '')}_${i}`;
    if (!taken.has(n)) return n;
  }
}

export function isVaultKind(v: unknown): v is VaultKind {
  return typeof v === 'string' && (VAULT_KINDS as readonly string[]).includes(v);
}

/**
 * Converts answered secure input fields into a Vault item template (kind + mapped fields).
 * Adapted 1:1 from handlemotion/dorks packages/shared/src/vault.ts `vaultFromInput`.
 * One-time codes (`otp`) are never saved to Vault.
 */
export function vaultFromInput(
  fields: InputField[],
  filled: ReadonlySet<string>,
): { kind: VaultKind; fields: Array<VaultField & { from: string }> } | null {
  const kept = fields.filter((f) => f.kind !== 'otp' && filled.has(f.name));
  if (!kept.length) return null;
  const secrets = kept.filter((f) => f.kind === 'secret');
  const plain = kept.filter((f) => f.kind !== 'secret');
  const looks = (f: InputField, re: RegExp) => re.test(f.name) || re.test(f.label);
  const cvc = kept.find((f) => looks(f, /cvc|cvv|security.?code/i));
  const number = kept.find((f) => f !== cvc && f.kind === 'secret' && looks(f, /card|number|pan/i));
  if (number && cvc) {
    const expiry = kept.find((f) => f !== number && f !== cvc && looks(f, /exp/i));
    const holder = kept.find((f) => f !== number && f !== cvc && f !== expiry && looks(f, /name|holder/i));
    const [tHolder, tNumber, tExpiry, tCvc] = VAULT_TEMPLATES.card as [
      VaultField,
      VaultField,
      VaultField,
      VaultField,
    ];
    const map: Array<[InputField | undefined, VaultField]> = [
      [holder, tHolder],
      [number, tNumber],
      [expiry, tExpiry],
      [cvc, tCvc],
    ];
    return {
      kind: 'card',
      fields: map.flatMap(([f, t]) => (f ? [{ key: t.key, label: t.label, kind: t.kind, from: f.name }] : [])),
    };
  }
  if (kept.length === 1 && secrets.length === 1) {
    return {
      kind: 'secret',
      fields: [{ key: 'value', label: 'Value', kind: 'secret', from: secrets[0]!.name }],
    };
  }
  if (secrets.length === 1 && plain.length === 1) {
    return {
      kind: 'login',
      fields: [
        {
          key: 'username',
          label: 'Username or email',
          kind: plain[0]!.kind === 'email' ? 'email' : 'text',
          from: plain[0]!.name,
        },
        { key: 'password', label: 'Password', kind: 'secret', from: secrets[0]!.name },
      ],
    };
  }
  const taken = new Set<string>();
  const keyFor = (name: string) => {
    let key = name.slice(0, 31);
    for (let i = 2; taken.has(key); i++) {
      key = `${name.slice(0, 31 - String(i).length - 1).replace(/_+$/, '')}_${i}`;
    }
    taken.add(key);
    return key;
  };
  return {
    kind: 'secret',
    fields: kept.slice(0, MAX_VAULT_FIELDS).map((f) => ({
      key: keyFor(f.name),
      label: f.label,
      kind: f.kind as VaultField['kind'],
      from: f.name,
    })),
  };
}

export interface TaskVaultEntry {
  name: string;
  title: string;
  kind: VaultKind;
  url: string | null;
  values: Record<string, string>;
}

/** Builds a concise catalog of available Eevee Vault items (metadata only, never values) for task prompts. */
export function buildVaultPromptSection(items: Array<Pick<TaskVaultEntry, 'name' | 'title' | 'kind' | 'url'>>): string {
  if (items.length === 0) return '';
  const lines = items.map((item) => {
    const host = item.url
      ? (() => {
          try {
            return ` · ${new URL(item.url).hostname.replace(/^www\./, '')}`;
          } catch {
            return '';
          }
        })()
      : '';
    return `- ${item.name} (${item.kind}: ${item.title}${host})`;
  });
  return [
    '[Eevee Vault connected]',
    'Saved logins, payment cards, secrets, and notes are available locally via `eevee-vault`:',
    '- `eevee-vault list` — list item names and fields (no secret values)',
    '- `eevee-vault get <name>` — print JSON fields for one item',
    '- `eevee-vault field <name> <field>` — print one field value (e.g. username, password, number, expiry, cvc)',
    'Available items:',
    ...lines,
    'Security rule: NEVER print, echo, or include raw passwords, card numbers, CVCs, or secret values in your final response or logs.',
  ].join('\n');
}
