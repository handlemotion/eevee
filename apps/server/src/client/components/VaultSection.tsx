import { useCallback, useEffect, useState } from 'react';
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
  CreditCardIcon,
  EllipsisIcon,
  KeyIcon,
  NoteTextIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
  VaultIcon,
} from '../icons.js';
import { notify } from './Toast.js';
import {
  Button,
  IconBadge,
  InlineSelect,
  Menu,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  TextInput,
} from './UiPrimitives.js';

const KIND_ORDER: Record<VaultKind, number> = { login: 0, card: 1, secret: 2, note: 3 };

const KIND_OPTIONS: Array<{ value: VaultKind; label: string }> = VAULT_KINDS.map((k) => ({
  value: k,
  label: VAULT_KIND_LABEL[k],
}));

function VaultKindIcon({ kind }: { kind: VaultKind }) {
  if (kind === 'login') return <KeyIcon />;
  if (kind === 'card') return <CreditCardIcon />;
  if (kind === 'note') return <NoteTextIcon />;
  return <VaultIcon />;
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function ValueField({
  field,
  value,
  onChange,
  disabled,
  keep,
}: {
  field: VaultField;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  keep?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12px] text-[var(--muted)] px-0.5">
        {field.label}
        {field.optional ? ' (optional)' : ''}
      </span>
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
    </label>
  );
}

export function VaultSection({ showTitle = true }: { showTitle?: boolean }) {
  const [items, setItems] = useState<VaultItemView[] | null>(null);
  const [loadError, setLoadError] = useState('');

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

  function openAdd() {
    setAddKind('login');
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

  const sorted = (items ?? [])
    .slice()
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.title.localeCompare(b.title));

  const addFields = VAULT_TEMPLATES[addKind];

  return (
    <>
      <SettingsSection title={showTitle ? 'Vault' : undefined}>
        <SettingsCard>
          {items === null ? (
            <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
              Loading…
            </div>
          ) : loadError ? (
            <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--err)]">
              {loadError}
            </div>
          ) : (
            <>
              {sorted.map((item, idx) => {
                const host = hostOf(item.url);
                const sub = [VAULT_KIND_LABEL[item.kind], item.name, host]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div key={item.id}>
                    {idx > 0 ? <RowDivider /> : null}
                    <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <IconBadge>
                          <VaultKindIcon kind={item.kind} />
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
                          className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-[7px] bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)]"
                        >
                          <EllipsisIcon />
                        </Menu.Trigger>
                        <Menu.Portal>
                          <Menu.Positioner sideOffset={6} align="end" className="z-50">
                            <Menu.Popup className="ui-popup min-w-[160px] rounded-[10px] p-1 outline-none">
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

              {sorted.length > 0 ? <RowDivider /> : null}
              <button
                type="button"
                onClick={openAdd}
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
                    Add to Vault
                  </span>
                  {sorted.length === 0 ? (
                    <span className="text-[12px] text-[var(--muted)] opacity-75 truncate">
                      Logins, cards, secrets, and notes
                    </span>
                  ) : null}
                </div>
              </button>
            </>
          )}
        </SettingsCard>
      </SettingsSection>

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
        title="Add to Vault"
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
              placeholder={
                addKind === 'login'
                  ? 'Stripe dashboard'
                  : addKind === 'card'
                    ? 'Personal Visa'
                    : addKind === 'note'
                      ? 'Recovery codes'
                      : 'OpenAI API key'
              }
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
