import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { notify } from './Toast.js';
import {
  Button,
  IconBadge,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  StatusDot,
  TextInput,
  ToggleSwitch,
} from './UiPrimitives.js';

interface IMessageStatus {
  configured: boolean;
  enabled: boolean;
  identityId: string | null;
  agentHandle: string;
  allowedPhone: string | null;
  conversationId: string | null;
  sandboxId: string | null;
  model: string | null;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  webhookUrl: string;
  runtime: {
    state?: string;
    activeTurnId?: string | null;
    queuedTurns?: number;
  };
}

function MessageBubbleIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
  );
}

export function IMessageSection() {
  const [status, setStatus] = useState<IMessageStatus | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [phone, setPhone] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await api<IMessageStatus>('/v1/imessage/status');
      setStatus(data);
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openDialog() {
    setPhone(status?.allowedPhone ?? '');
    setEnabled(status?.configured ? status.enabled : true);
    setFormError('');
    setDialogOpen(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = phone.trim();
    if (!trimmed) {
      setFormError('Include country code, e.g. +52 5567067414.');
      return;
    }
    setSaving(true);
    setFormError('');
    try {
      await api('/v1/imessage/config', {
        method: 'PUT',
        body: JSON.stringify({ allowedPhone: trimmed, enabled }),
      });
      setDialogOpen(false);
      notify.success('iMessage saved', {
        description: `Text "connect @${status?.agentHandle || 'eeveeai'}" from your iPhone.`,
      });
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Check phone format (+country code).';
      setFormError(msg);
      notify.error('Could not save iMessage', { description: msg });
    } finally {
      setSaving(false);
    }
  }

  async function handleSleep() {
    setSaving(true);
    try {
      await api('/v1/imessage/stop', { method: 'POST', body: JSON.stringify({ deleteSandbox: false }) });
      notify.success('Chat sandbox stopped');
      await load();
    } catch (err) {
      notify.error('Could not stop sandbox', { description: err instanceof Error ? err.message : '' });
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    setSaving(true);
    try {
      await api('/v1/imessage', { method: 'DELETE' });
      setDialogOpen(false);
      notify.success('iMessage removed');
      await load();
    } catch (err) {
      notify.error('Could not remove iMessage', { description: err instanceof Error ? err.message : '' });
    } finally {
      setSaving(false);
    }
  }

  const configured = Boolean(status?.configured);
  const active = configured && Boolean(status?.enabled);
  const boxState = status?.runtime?.state ?? 'sleeping';
  const handle = status?.agentHandle || 'eeveeai';
  const tone = !active ? 'idle' : 'connected';
  const subtitle = !configured
    ? `Text @${handle} over iMessage`
    : !status?.enabled
      ? `${status?.allowedPhone} · Paused`
      : `${status?.allowedPhone} · @${handle}`;

  return (
    <>
      <SettingsSection title="Text">
        <SettingsCard>
          <div className="flex items-center justify-between gap-3 h-[56px] px-3">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <IconBadge>
                <MessageBubbleIcon />
              </IconBadge>
              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                <div className="flex items-center gap-[7px] min-w-0">
                  <span className="text-[13.5px] font-normal text-[var(--text)] truncate">iMessage</span>
                  <StatusDot
                    tone={tone}
                    title={active ? (boxState === 'warm' ? 'Warm' : 'Ready') : 'Not configured'}
                  />
                </div>
                <span className="text-[12px] text-[var(--muted)] truncate">{subtitle}</span>
              </div>
            </div>
            <Button type="button" onClick={openDialog}>
              {configured ? 'Edit' : 'Set up'}
            </Button>
          </div>
        </SettingsCard>
      </SettingsSection>

      <SettingsDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        title="iMessage"
        description={`Text "connect @${handle}" from this phone number to start your 1-on-1 thread with Eevee.`}
      >
        <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label className="text-[12px] text-[var(--muted)]">Phone number (E.164)</label>
            <TextInput
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+52 5567067414"
              autoComplete="tel"
              autoFocus
            />
          </div>

          {configured && (
            <>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 py-0.5">
                <span className="text-[13px] text-[var(--text)]">Enabled</span>
                <ToggleSwitch checked={enabled} onChange={setEnabled} ariaLabel="Enable iMessage" />
              </div>
            </>
          )}

          {formError && <p className="m-0 text-[12px] text-[var(--err)]">{formError}</p>}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              {configured && (
                <Button type="button" onClick={() => void handleRemove()} disabled={saving}>
                  Remove
                </Button>
              )}
              {configured && boxState === 'warm' && (
                <Button type="button" onClick={() => void handleSleep()} disabled={saving}>
                  Sleep
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" onClick={() => setDialogOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>
    </>
  );
}
