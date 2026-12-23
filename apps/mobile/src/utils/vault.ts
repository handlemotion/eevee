import type { ComponentType } from 'react';
import type { VaultItem, VaultKind } from '@/api/types';
import { CardIcon, GearIcon, KeyIcon, NoteIcon } from '@/components/icons';

type VaultField = VaultItem['fields'][number];

/** The fields each kind of item has; the server accepts exactly these keys. */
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

interface VaultGroup {
  kind: VaultKind;
  title: string;
  add: string;
  hint: string;
  example: string;
  Icon: ComponentType<{ size?: number; color?: string }>;
}

export const VAULT_GROUPS: VaultGroup[] = [
  { kind: 'login', title: 'Logins', add: 'Add login', hint: 'Website and app credentials', example: 'Stripe dashboard', Icon: KeyIcon },
  { kind: 'card', title: 'Cards', add: 'Add card', hint: 'Payment cards for checkouts', example: 'Personal Visa', Icon: CardIcon },
  { kind: 'secret', title: 'Secrets', add: 'Add secret', hint: 'API keys, tokens, and environment secrets', example: 'OpenAI API key', Icon: GearIcon },
  { kind: 'note', title: 'Notes', add: 'Add note', hint: 'Recovery codes and private notes', example: 'Recovery codes', Icon: NoteIcon },
];
