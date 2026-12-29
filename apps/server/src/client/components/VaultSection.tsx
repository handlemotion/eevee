import { useCallback, useEffect, useId, useState } from 'react';
import {
  VAULT_KIND_LABEL,
  VAULT_KINDS,
  VAULT_TEMPLATES,
  type VaultField,
  type VaultItemView,
  type VaultKind,
} from '../../vault/types.js';
import { api } from '../api.js';
import {
  CheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  KeyIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from '../icons.js';
import { notify } from './Toast.js';
import {
  Button,
  IconBadge,
  InlineSelect,
  Menu,
  RowDivider,
  ServiceFavicon,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  TextInput,
} from './SettingsKit.js';

interface VaultGroupConfig {
  kind: VaultKind;
  title: string;
  addLabel: string;
  dialogTitle: string;
  emptyHint: string;
  placeholder: string;
}

const VAULT_GROUPS: readonly VaultGroupConfig[] = [
  {
    kind: 'login',
    title: 'Logins',
    addLabel: 'Add login',
    dialogTitle: 'Add login',
    emptyHint: 'Website and app credentials',
    placeholder: 'Stripe dashboard',
  },
  {
    kind: 'card',
    title: 'Cards',
    addLabel: 'Add card',
    dialogTitle: 'Add card',
    emptyHint: 'Payment cards for checkouts',
    placeholder: 'Personal Visa',
  },
  {
    kind: 'secret',
    title: 'Secrets',
    addLabel: 'Add secret',
    dialogTitle: 'Add secret',
    emptyHint: 'API keys, tokens, and environment secrets',
    placeholder: 'OpenAI API key',
  },
  {
    kind: 'note',
    title: 'Notes',
    addLabel: 'Add note',
    dialogTitle: 'Add note',
    emptyHint: 'Recovery codes and private notes',
    placeholder: 'Recovery codes',
  },
];

const GROUP_BY_KIND: Record<VaultKind, VaultGroupConfig> = {
  login: VAULT_GROUPS[0],
  card: VAULT_GROUPS[1],
  secret: VAULT_GROUPS[2],
  note: VAULT_GROUPS[3],
};

const KIND_OPTIONS: Array<{ value: VaultKind; label: string }> = VAULT_KINDS.map((k) => ({
  value: k,
  label: VAULT_KIND_LABEL[k],
}));

type CardBrand = 'visa' | 'mastercard' | 'amex' | 'apple' | 'discover' | 'default';

interface CardTheme {
  brand: CardBrand;
  label: string | null;
  from: string;
  to: string;
  stroke: string;
  chip: string;
  accent: string;
}

function detectCardTheme(title: string): CardTheme {
  const t = title.toLowerCase();
  if (/\bvisa\b/.test(t)) {
    return {
      brand: 'visa',
      label: 'Visa',
      from: '#2764EB',
      to: '#16358E',
      stroke: 'rgba(255,255,255,0.22)',
      chip: '#EBC975',
      accent: 'rgba(255,255,255,0.72)',
    };
  }
  if (/\b(mastercard|master\s*card|mc)\b/.test(t)) {
    return {
      brand: 'mastercard',
      label: 'Mastercard',
      from: '#2E313A',
      to: '#17191F',
      stroke: 'rgba(255,255,255,0.18)',
      chip: '#E7C168',
      accent: 'rgba(255,255,255,0.55)',
    };
  }
  if (/\b(amex|american\s*express)\b/.test(t)) {
    return {
      brand: 'amex',
      label: 'Amex',
      from: '#3282C6',
      to: '#1A5285',
      stroke: 'rgba(255,255,255,0.22)',
      chip: '#DCE5EF',
      accent: 'rgba(255,255,255,0.68)',
    };
  }
  if (/\bapple(\s+card)?\b/.test(t)) {
    return {
      brand: 'apple',
      label: 'Apple Card',
      from: '#ECECF1',
      to: '#CECED6',
      stroke: 'rgba(0,0,0,0.14)',
      chip: '#A9A9B3',
      accent: 'rgba(0,0,0,0.28)',
    };
  }
  if (/\bdiscover\b/.test(t)) {
    return {
      brand: 'discover',
      label: 'Discover',
      from: '#343640',
      to: '#1D1E24',
      stroke: 'rgba(255,255,255,0.18)',
      chip: '#E7C168',
      accent: '#F97316',
    };
  }
  return {
    brand: 'default',
    label: null,
    from: '#3E414C',
    to: '#23252C',
    stroke: 'rgba(255,255,255,0.18)',
    chip: '#E5BE67',
    accent: 'rgba(255,255,255,0.5)',
  };
}

export function CardIllustration({ title }: { title: string }) {
  const gradId = useId();
  const theme = detectCardTheme(title);

  return (
    <svg
      viewBox="0 0 22 15"
      fill="none"
      aria-hidden="true"
      style={{ width: 22, height: 15 }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="22" y2="15" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={theme.from} />
          <stop offset="100%" stopColor={theme.to} />
        </linearGradient>
      </defs>
      <rect
        x="0.375"
        y="0.375"
        width="21.25"
        height="14.25"
        rx="2.6"
        fill={`url(#${gradId})`}
        stroke={theme.stroke}
        strokeWidth="0.75"
      />
      {/* EMV chip */}
      <rect x="2.75" y="4.5" width="4.2" height="3.1" rx="0.75" fill={theme.chip} />
      {/* Masked number ticks */}
      <rect x="2.75" y="10.4" width="3.2" height="1.2" rx="0.6" fill={theme.accent} />
      <rect x="6.95" y="10.4" width="3.2" height="1.2" rx="0.6" fill={theme.accent} />
      {/* Brand mark */}
      {theme.brand === 'mastercard' ? (
        <>
          <circle cx="16.4" cy="10.9" r="1.75" fill="#EB001B" />
          <circle cx="18.35" cy="10.9" r="1.75" fill="#F79E1B" fillOpacity="0.9" />
        </>
      ) : theme.brand === 'discover' ? (
        <circle cx="18.1" cy="10.9" r="1.7" fill={theme.accent} />
      ) : (
        <rect x="15.2" y="10.2" width="4.1" height="1.5" rx="0.75" fill={theme.accent} />
      )}
    </svg>
  );
}

function SecretIllustration() {
  const gradId = useId();

  return (
    <svg
      viewBox="0 0 20 16"
      fill="none"
      aria-hidden="true"
      style={{ width: 20, height: 16 }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="20" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#26433A" />
          <stop offset="100%" stopColor="#162923" />
        </linearGradient>
      </defs>
      <rect
        x="0.375"
        y="0.375"
        width="19.25"
        height="15.25"
        rx="3.2"
        fill={`url(#${gradId})`}
        stroke="rgba(110,231,183,0.28)"
        strokeWidth="0.75"
      />
      {/* Keyhead + pin */}
      <circle cx="6.2" cy="8" r="2.1" fill="#6EE7B7" />
      <circle cx="6.2" cy="8" r="0.75" fill="#162923" />
      <rect x="7.8" y="7.25" width="7.9" height="1.5" rx="0.75" fill="#6EE7B7" />
      <rect x="12.2" y="8.5" width="1.3" height="1.6" rx="0.45" fill="#6EE7B7" />
      <rect x="14.2" y="8.5" width="1.3" height="1.2" rx="0.45" fill="#6EE7B7" />
    </svg>
  );
}

function NoteIllustration() {
  const gradId = useId();

  return (
    <svg
      viewBox="0 0 17 20"
      fill="none"
      aria-hidden="true"
      style={{ width: 17, height: 20 }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="17" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8E7B9" />
          <stop offset="100%" stopColor="#E6C97F" />
        </linearGradient>
      </defs>
      <path
        d="M2.6 0.4H11.2L16.6 5.8V17.4C16.6 18.615 15.615 19.6 14.4 19.6H2.6C1.385 19.6 0.4 18.615 0.4 17.4V2.6C0.4 1.385 1.385 0.4 2.6 0.4Z"
        fill={`url(#${gradId})`}
        stroke="rgba(120,86,18,0.24)"
        strokeWidth="0.75"
      />
      {/* Corner fold */}
      <path d="M11.1 0.5V4.4C11.1 5.17 11.73 5.8 12.5 5.8H16.5L11.1 0.5Z" fill="#D5B25F" />
      {/* Text lines */}
      <rect x="3.2" y="8.4" width="10.2" height="1.35" rx="0.675" fill="rgba(96,68,14,0.48)" />
      <rect x="3.2" y="11.4" width="10.2" height="1.35" rx="0.675" fill="rgba(96,68,14,0.48)" />
      <rect x="3.2" y="14.4" width="6.4" height="1.35" rx="0.675" fill="rgba(96,68,14,0.38)" />
    </svg>
  );
}

function VaultItemGraphic({ item }: { item: VaultItemView }) {
  if (item.kind === 'login') {
    if (item.url) {
      return <ServiceFavicon url={item.url} fallback={<KeyIcon />} />;
    }
    return <KeyIcon />;
  }
  if (item.kind === 'card') {
    return <CardIllustration title={item.title} />;
  }
  if (item.kind === 'secret') {
    return <SecretIllustration />;
  }
  return <NoteIllustration />;
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function formatRelative(ts?: number | null): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function itemSubtitle(item: VaultItemView): string {
  const activity = item.lastUsedAt
    ? `Used ${formatRelative(item.lastUsedAt)}`
    : item.updatedAt
      ? `Updated ${formatRelative(item.updatedAt)}`
      : '';

  if (item.kind === 'login') {
    return [hostOf(item.url), item.name, activity].filter(Boolean).join(' · ');
  }
  if (item.kind === 'card') {
    const brandLabel = detectCardTheme(item.title).label;
    return [brandLabel, item.name, activity].filter(Boolean).join(' · ');
  }
  return [item.name, activity].filter(Boolean).join(' · ');
}

function ValueField({
  kind,
  field,
  value,
  onChange,
  disabled,
  keep,
}: {
  kind: VaultKind;
  field: VaultField;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  keep?: boolean;
}) {
  const isMultilineNote = kind === 'note' && field.key === 'text';

  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12px] text-[var(--muted)] px-0.5">
        {field.label}
        {field.optional ? ' (optional)' : ''}
      </span>
      {isMultilineNote ? (
        <textarea
          rows={4}
          spellCheck={false}
          placeholder={keep ? 'Unchanged' : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          required={!keep && !field.optional}
          className="w-full px-2.5 py-2 rounded-[7px] border border-transparent bg-[var(--input-bg)] text-[var(--text)] text-[13px] leading-relaxed placeholder:text-[var(--muted)] outline-none resize-y transition-[border-color,background-color] duration-150 ease-out focus:border-[var(--accent-ring)] disabled:opacity-45"
        />
      ) : (
        <TextInput
          type={field.kind === 'secret' ? 'password' : field.kind === 'email' ? 'email' : 'text'}
          autoComplete={field.kind === 'secret' ? 'new-password' : 'off'}
          spellCheck={false}
          placeholder={keep ? 'Unchanged' : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          required={!keep && !field.optional}
        />
      )}
    </label>
  );
}

export function VaultSection({
  refreshRef,
}: {
  refreshRef?: React.RefObject<(() => Promise<void>) | null>;
} = {}) {
  const [items, setItems] = useState<VaultItemView[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Add dialog
  const [addOpen, setAddOpen] = useState(false);
  const [addKind, setAddKind] = useState<VaultKind>('login');
  const [addTitle, setAddTitle] = useState('');
  const [addUrl, setAddUrl] = useState('');
  const [addValues, setAddValues] = useState<Record<string, string>>({});
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');

  // Edit dialog
  const [editing, setEditing] = useState<VaultItemView | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editValues, setEditValues] = useState<Record<string, string>>({});
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');

  const loadVault = useCallback(async () => {
    try {
      const { items: list } = await api<{ items: VaultItemView[] }>('/v1/vault');
      setItems(list);
      setLoadError('');
    } catch (e) {
      setItems([]);
      setLoadError(e instanceof Error ? e.message : 'Failed to load vault');
    }
  }, []);

  useEffect(() => {
    void loadVault();
  }, [loadVault]);

  useEffect(() => {
    if (!refreshRef) return;
    refreshRef.current = loadVault;
    return () => {
      if (refreshRef.current === loadVault) refreshRef.current = null;
    };
  }, [loadVault, refreshRef]);

  function openAdd(kind: VaultKind = 'login') {
    setAddKind(kind);
    setAddTitle('');
    setAddUrl('');
    setAddValues({});
    setAddError('');
    setAddOpen(true);
  }

  function openEdit(item: VaultItemView) {
    setEditing(item);
    setEditTitle(item.title);
    setEditUrl(item.url ?? '');
    setEditValues({});
    setEditError('');
  }

  function handleCopyRef(item: VaultItemView) {
    if (navigator.clipboard && item.name) {
      navigator.clipboard.writeText(item.name).catch(() => {});
    }
    setCopiedId(item.id);
    notify.success('Reference copied', {
      description: item.name,
      id: 'copy-vault-ref',
      duration: 2500,
    });
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === item.id ? null : cur));
    }, 1500);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const fields = VAULT_TEMPLATES[addKind];
    const trimmedTitle = addTitle.trim();
    if (!trimmedTitle) {
      setAddError('Title is required.');
      return;
    }
    const filled = Object.fromEntries(
      Object.entries(addValues).filter(([k, v]) => v !== '' && fields.some((f) => f.key === k)),
    );
    setAddBusy(true);
    setAddError('');
    try {
      const { item } = await api<{ item: VaultItemView }>('/v1/vault', {
        method: 'POST',
        body: JSON.stringify({
          kind: addKind,
          title: trimmedTitle,
          url: addKind === 'login' && addUrl.trim() ? addUrl.trim() : null,
          values: filled,
        }),
      });
      setItems((prev) => (prev ? [...prev, item] : [item]));
      setAddValues({});
      setAddTitle('');
      setAddUrl('');
      setAddOpen(false);
      notify.success('Saved to Vault', { description: `${item.title} (${item.name})` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save vault item';
      setAddError(msg);
      notify.error('Could not save vault item', { description: msg });
    } finally {
      setAddBusy(false);
    }
  }

  async function handleUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) {
      setEditError('Title is required.');
      return;
    }
    const filled = Object.fromEntries(Object.entries(editValues).filter(([, v]) => v !== ''));
    setEditBusy(true);
    setEditError('');
    try {
      const { item } = await api<{ item: VaultItemView }>(
        `/v1/vault/${encodeURIComponent(editing.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            title: trimmedTitle,
            ...(editing.kind === 'login' ? { url: editUrl.trim() || null } : {}),
            ...(Object.keys(filled).length ? { values: filled } : {}),
          }),
        },
      );
      setItems((prev) => (prev ? prev.map((x) => (x.id === item.id ? item : x)) : prev));
      setEditValues({});
      setEditing(null);
      notify.success('Vault item updated', { description: item.title });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update vault item';
      setEditError(msg);
      notify.error('Could not update vault item', { description: msg });
    } finally {
      setEditBusy(false);
    }
  }

  async function handleDelete(item: VaultItemView) {
    try {
      await api(`/v1/vault/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      setItems((prev) => (prev ? prev.filter((x) => x.id !== item.id) : prev));
      if (editing?.id === item.id) setEditing(null);
      notify.success('Removed from Vault', { description: item.title });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not delete vault item';
      notify.error('Could not delete vault item', { description: msg });
    }
  }

  const addFields = VAULT_TEMPLATES[addKind];
  const activeGroupConfig = GROUP_BY_KIND[addKind];

  return (
    <>
      {items === null ? (
        <SettingsSection title="Vault">
          <SettingsCard>
            <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
              Loading…
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : loadError ? (
        <SettingsSection title="Vault">
          <SettingsCard>
            <div className="min-h-[52px] flex items-center justify-between gap-3 px-3 py-3">
              <span className="text-[12.5px] text-[var(--err)]">{loadError}</span>
              <Button onClick={() => void loadVault()}>Retry</Button>
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : (
        VAULT_GROUPS.map((group) => {
          const groupItems = items
            .filter((item) => item.kind === group.kind)
            .sort((a, b) => a.title.localeCompare(b.title));

          return (
            <SettingsSection
              key={group.kind}
              title={group.title}
              action={
                groupItems.length > 0 ? (
                  <span className="text-[12px] text-[var(--muted)] tabular-nums">
                    {groupItems.length}
                  </span>
                ) : undefined
              }
            >
              <SettingsCard>
                {/* New item row always first in each group */}
                <button
                  type="button"
                  onClick={() => openAdd(group.kind)}
                  className="w-full flex items-center gap-3 h-[52px] px-3 border-0 bg-transparent text-left cursor-pointer select-none transition-colors duration-150 ease-out hover:bg-[var(--row-hover)] active:bg-[var(--btn-bg)] group"
                >
                  <span
                    aria-hidden="true"
                    className="w-[34px] h-[34px] rounded-[8px] border border-dashed border-[var(--card-border)] text-[var(--muted)] inline-flex items-center justify-center shrink-0 transition-colors duration-150 ease-out group-hover:text-[var(--text)]"
                  >
                    <PlusIcon />
                  </span>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <span className="text-[13.5px] font-normal text-[var(--muted)] transition-colors duration-150 ease-out group-hover:text-[var(--text)]">
                      {group.addLabel}
                    </span>
                    {groupItems.length === 0 ? (
                      <span className="text-[12px] text-[var(--muted)] opacity-75 truncate">
                        {group.emptyHint}
                      </span>
                    ) : null}
                  </div>
                </button>

                {groupItems.map((item) => {
                  const sub = itemSubtitle(item);
                  const copied = copiedId === item.id;

                  return (
                    <div key={item.id}>
                      <RowDivider />
                      <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <IconBadge>
                            <VaultItemGraphic item={item} />
                          </IconBadge>
                          <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                            <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                              {item.title}
                            </span>
                            <span className="text-[12px] text-[var(--muted)] truncate">{sub}</span>
                          </div>
                        </div>

                        <Menu.Root>
                          <Menu.Trigger
                            aria-label={`Options for ${item.title}`}
                            className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-full bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)]"
                          >
                            <EllipsisIcon />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner sideOffset={6} align="end" className="z-50">
                              <Menu.Popup className="ui-popup min-w-[176px] rounded-[10px] p-1 outline-none">
                                <Menu.Item
                                  onClick={() => openEdit(item)}
                                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                >
                                  <span className="inline-flex items-center gap-2">
                                    <span className="text-[var(--muted)]">
                                      <PencilIcon />
                                    </span>
                                    <span>Edit</span>
                                  </span>
                                </Menu.Item>
                                <Menu.Item
                                  onClick={() => handleCopyRef(item)}
                                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                >
                                  <span className="inline-flex items-center gap-2">
                                    <span className="text-[var(--muted)]">
                                      {copied ? <CheckIcon /> : <CopyIcon />}
                                    </span>
                                    <span>{copied ? 'Copied reference' : 'Copy reference'}</span>
                                  </span>
                                </Menu.Item>
                                {item.kind === 'login' && item.url ? (
                                  <Menu.Item
                                    onClick={() => {
                                      if (item.url) {
                                        window.open(item.url, '_blank', 'noopener,noreferrer');
                                      }
                                    }}
                                    className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                  >
                                    <span className="inline-flex items-center gap-2">
                                      <span className="text-[var(--muted)]">
                                        <ExternalLinkIcon />
                                      </span>
                                      <span>Open sign-in page</span>
                                    </span>
                                  </Menu.Item>
                                ) : null}
                                <div className="my-1 h-px bg-[var(--row-divider)]" />
                                <Menu.Item
                                  onClick={() => void handleDelete(item)}
                                  className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--err)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                                >
                                  <span className="inline-flex items-center gap-2">
                                    <TrashIcon />
                                    <span>Delete</span>
                                  </span>
                                </Menu.Item>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      </div>
                    </div>
                  );
                })}
              </SettingsCard>
            </SettingsSection>
          );
        })
      )}

      {/* Add Vault Item Dialog */}
      <SettingsDialog
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) {
            setAddValues({});
            setAddError('');
          }
        }}
        title={activeGroupConfig.dialogTitle}
        description="Values are encrypted immediately and never shown again."
      >
        <form onSubmit={handleCreate} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 h-[36px] px-0.5">
            <span className="text-[12.5px] text-[var(--muted)]">Kind</span>
            <InlineSelect
              ariaLabel="Vault item kind"
              value={addKind}
              options={KIND_OPTIONS}
              disabled={addBusy}
              onChange={(next) => {
                setAddKind(next);
                setAddValues({});
                setAddError('');
              }}
            />
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Title</span>
            <TextInput
              value={addTitle}
              onChange={(e) => {
                setAddTitle(e.target.value);
                setAddError('');
              }}
              placeholder={activeGroupConfig.placeholder}
              maxLength={80}
              autoComplete="off"
              autoFocus
              disabled={addBusy}
              required
            />
          </label>

          {addKind === 'login' ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-[var(--muted)] px-0.5">Sign-in URL (optional)</span>
              <TextInput
                type="url"
                value={addUrl}
                onChange={(e) => {
                  setAddUrl(e.target.value);
                  setAddError('');
                }}
                placeholder="https://dashboard.stripe.com/login"
                autoComplete="off"
                disabled={addBusy}
              />
            </label>
          ) : null}

          {addFields.map((f) => (
            <ValueField
              key={`${addKind}-${f.key}`}
              kind={addKind}
              field={f}
              value={addValues[f.key] ?? ''}
              disabled={addBusy}
              onChange={(v) => {
                setAddValues((s) => ({ ...s, [f.key]: v }));
                setAddError('');
              }}
            />
          ))}

          {addError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {addError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={addBusy} onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={addBusy}>
              {addBusy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {/* Edit Vault Item Dialog */}
      <SettingsDialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditing(null);
            setEditValues({});
            setEditError('');
          }
        }}
        title={editing ? `Edit ${editing.title}` : 'Edit item'}
        description="Leave a field blank to keep its current value. Values are never shown again."
      >
        <form onSubmit={handleUpdate} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Title</span>
            <TextInput
              value={editTitle}
              onChange={(e) => {
                setEditTitle(e.target.value);
                setEditError('');
              }}
              maxLength={80}
              autoComplete="off"
              disabled={editBusy}
              required
            />
          </label>

          {editing?.kind === 'login' ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-[var(--muted)] px-0.5">Sign-in URL (optional)</span>
              <TextInput
                type="url"
                value={editUrl}
                onChange={(e) => {
                  setEditUrl(e.target.value);
                  setEditError('');
                }}
                placeholder="https://example.com/login"
                autoComplete="off"
                disabled={editBusy}
              />
            </label>
          ) : null}

          {editing?.fields.map((f) => (
            <ValueField
              key={f.key}
              kind={editing.kind}
              field={f}
              keep
              value={editValues[f.key] ?? ''}
              disabled={editBusy}
              onChange={(v) => {
                setEditValues((s) => ({ ...s, [f.key]: v }));
                setEditError('');
              }}
            />
          ))}

          {editError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {editError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {editing ? (
                <Button
                  variant="danger"
                  disabled={editBusy}
                  onClick={() => void handleDelete(editing)}
                >
                  Delete
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={editBusy} onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={editBusy}>
                {editBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>
    </>
  );
}
