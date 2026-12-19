import { useCallback, useEffect, useState } from 'react';
import { api, type MemoryItem, type MemoryItemKind, type MemoryProfile } from '../api.js';
import { PencilIcon, PlusIcon, TrashIcon } from '../icons.js';
import { notify } from './Toast.js';
import {
  Button,
  InlineSelect,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  TextInput,
  ToggleSwitch,
} from './UiPrimitives.js';

const KIND_LABELS: Record<MemoryItemKind, string> = {
  fact: 'Fact',
  preference: 'Preference',
  habit: 'Habit',
  thread: 'Thread',
  episode: 'Episode',
};

const KIND_OPTIONS: Array<{ value: MemoryItemKind; label: string }> = [
  { value: 'fact', label: 'Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'habit', label: 'Habit' },
  { value: 'thread', label: 'Thread' },
  { value: 'episode', label: 'Episode' },
];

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

export function MemorySection() {
  const [profile, setProfile] = useState<MemoryProfile | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // Edit Core Profile dialog
  const [profileDialogOpen, setProfileDialogOpen] = useState(false);
  const [profileDraft, setProfileDraft] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);

  // Add Memory dialog
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [newKind, setNewKind] = useState<MemoryItemKind>('preference');
  const [newText, setNewText] = useState('');
  const [addSaving, setAddSaving] = useState(false);

  const loadMemory = useCallback(async () => {
    try {
      const data = await api<{ profile: MemoryProfile; items: MemoryItem[] }>('/v1/memory');
      setProfile(data.profile);
      setItems(data.items ?? []);
    } catch {
      // Keep quiet on transient load failure; defaults remain safe.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory]);

  const handleToggleEnabled = async (enabled: boolean) => {
    const prev = profile;
    if (profile) setProfile({ ...profile, enabled });
    try {
      const { profile: updated } = await api<{ profile: MemoryProfile }>('/v1/memory/profile', {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      });
      setProfile(updated);
      notify.success(enabled ? 'Memory enabled' : 'Memory paused');
    } catch (err) {
      if (prev) setProfile(prev);
      notify.error('Could not update memory setting', {
        description: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileSaving(true);
    try {
      const { profile: updated } = await api<{ profile: MemoryProfile }>('/v1/memory/profile', {
        method: 'PATCH',
        body: JSON.stringify({ summary: profileDraft }),
      });
      setProfile(updated);
      setProfileDialogOpen(false);
      notify.success('Background awareness updated');
    } catch (err) {
      notify.error('Could not save profile', {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setProfileSaving(false);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newText.trim();
    if (!trimmed) return;
    setAddSaving(true);
    try {
      const { item } = await api<{ item: MemoryItem }>('/v1/memory/save', {
        method: 'POST',
        body: JSON.stringify({ kind: newKind, text: trimmed, salience: 0.85 }),
      });
      setItems((prev) => [item, ...prev.filter((existing) => existing.id !== item.id)]);
      setNewText('');
      setAddDialogOpen(false);
      notify.success('Memory saved');
    } catch (err) {
      notify.error('Could not save memory', {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setAddSaving(false);
    }
  };

  const handleDeleteItem = async (id: string) => {
    setBusyId(id);
    try {
      await api(`/v1/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setItems((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      notify.error('Could not delete memory', {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusyId(null);
    }
  };

  const visibleItems = showAll ? items : items.slice(0, 6);
  const summaryPreview = profile?.summary.trim()
    ? profile.summary.trim().split('\n')[0]?.slice(0, 90)
    : 'Builds lightly as you talk across devices';

  return (
    <>
      <SettingsSection
        title="Memory"
        action={
          <Button
            onClick={() => {
              setNewText('');
              setNewKind('preference');
              setAddDialogOpen(true);
            }}
          >
            <PlusIcon />
            <span>Add</span>
          </Button>
        }
      >
        <SettingsCard>
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13.5px] font-medium text-[var(--text)]">Cross-device memory</div>
              <div className="text-[12.5px] text-[var(--muted)]">
                Lightly remembers context, habits, and recent threads across your devices
              </div>
            </div>
            <ToggleSwitch
              checked={profile?.enabled ?? true}
              disabled={loading}
              onChange={(checked) => void handleToggleEnabled(checked)}
              ariaLabel="Enable cross-device memory"
            />
          </div>

          <RowDivider />

          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-[13.5px] font-medium text-[var(--text)]">Background awareness</div>
              <div className="text-[12.5px] text-[var(--muted)] truncate">{summaryPreview}</div>
            </div>
            <Button
              disabled={loading}
              onClick={() => {
                setProfileDraft(profile?.summary ?? '');
                setProfileDialogOpen(true);
              }}
            >
              <PencilIcon />
              <span>Edit</span>
            </Button>
          </div>

          {items.length > 0 ? (
            <>
              <RowDivider />
              <div className="px-4 py-2.5 flex flex-col gap-2">
                <div className="flex items-center justify-between text-[11.5px] text-[var(--muted)]">
                  <span>
                    {items.length} active note{items.length === 1 ? '' : 's'}
                  </span>
                  {profile?.lastConsolidatedAt ? (
                    <span>Updated {formatRelative(profile.lastConsolidatedAt)}</span>
                  ) : null}
                </div>

                <div className="flex flex-col divide-y divide-[var(--row-divider)]">
                  {visibleItems.map((item) => (
                    <div key={item.id} className="flex items-start justify-between gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 mb-0.5">
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded-[5px] text-[10.5px] font-medium bg-[var(--btn-bg)] text-[var(--muted)]">
                            {KIND_LABELS[item.kind] ?? item.kind}
                          </span>
                          <span className="text-[11px] text-[var(--muted)]">
                            {formatRelative(item.lastReinforcedAt)}
                          </span>
                        </div>
                        <div className="text-[13px] text-[var(--text)] leading-snug break-words">
                          {item.text}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleDeleteItem(item.id)}
                        title="Forget this memory"
                        aria-label="Forget this memory"
                        className="shrink-0 p-1.5 rounded-[6px] text-[var(--muted)] hover:text-[var(--err)] hover:bg-[var(--btn-bg)] transition-colors cursor-pointer disabled:opacity-40"
                      >
                        <TrashIcon />
                      </button>
                    </div>
                  ))}
                </div>

                {items.length > 6 ? (
                  <div className="pt-1">
                    <Button onClick={() => setShowAll((v) => !v)}>
                      {showAll ? 'Show less' : `Show all ${items.length}`}
                    </Button>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {/* Edit Core Profile Dialog */}
      <SettingsDialog
        open={profileDialogOpen}
        onOpenChange={setProfileDialogOpen}
        title="Background awareness"
        description="A compact, gentle summary Eevee keeps in mind across sessions. Edit or clear anything anytime."
      >
        <form onSubmit={handleSaveProfile} className="flex flex-col gap-3">
          <textarea
            value={profileDraft}
            onChange={(e) => setProfileDraft(e.target.value)}
            rows={7}
            maxLength={1400}
            placeholder="Example:&#10;- Based in Austin, works on product engineering&#10;- Usually prefers short, direct spoken replies&#10;- Currently building Eevee"
            className="w-full rounded-[8px] border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-2 text-[13px] text-[var(--text)] leading-relaxed outline-none focus:border-[var(--text)] resize-y"
          />
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[11.5px] text-[var(--muted)]">{profileDraft.length} / 1400</span>
            <div className="flex items-center gap-2">
              <Button disabled={profileSaving} onClick={() => setProfileDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={profileSaving}>
                {profileSaving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>

      {/* Add Memory Dialog */}
      <SettingsDialog
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        title="Add memory"
        description="Add a short note for Eevee to keep in mind across your devices."
      >
        <form onSubmit={handleAddMemory} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[13px] text-[var(--muted)]">Type</span>
            <InlineSelect
              ariaLabel="Memory type"
              value={newKind}
              options={KIND_OPTIONS}
              onChange={(val) => setNewKind(val as MemoryItemKind)}
            />
          </div>
          <TextInput
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            placeholder="e.g. Prefers oat milk lattes in the morning"
            maxLength={320}
            autoFocus
            required
          />
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={addSaving} onClick={() => setAddDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={addSaving || !newText.trim()}>
              {addSaving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </SettingsDialog>
    </>
  );
}
