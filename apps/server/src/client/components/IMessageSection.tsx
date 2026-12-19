import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { notify } from './Toast.js';
import {
  Button,
  IconBadge,
  RowDivider,
  SettingsCard,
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
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
  );
}

export function IMessageSection() {
  const [status, setStatus] = useState<IMessageStatus | null>(null);
  const [phone, setPhone] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [stopping, setStopping] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<IMessageStatus>('/v1/imessage/status');
      setStatus(data);
      setPhone(data.allowedPhone ?? '');
      setEnabled(data.configured ? data.enabled : true);
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = phone.trim();
    if (!trimmed) {
      notify.error('Phone number required', { description: 'Include country code, e.g. +52 5567067414.' });
      return;
    }
    setSaving(true);
    try {
      await api('/v1/imessage/config', {
        method: 'PUT',
        body: JSON.stringify({
          allowedPhone: trimmed,
          enabled,
        }),
      });
      notify.success('iMessage saved', {
        description: `Text "connect @${status?.agentHandle || 'eeveeai'}" from your iPhone to start.`,
      });
      await load();
    } catch (err) {
      notify.error('Could not save iMessage', {
        description: err instanceof Error ? err.message : 'Check phone format (+country code).',
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(next: boolean) {
    setEnabled(next);
    if (!status?.configured || !phone.trim()) return;
    try {
      await api('/v1/imessage/config', {
        method: 'PUT',
        body: JSON.stringify({ allowedPhone: phone.trim(), enabled: next }),
      });
      await load();
    } catch (err) {
      setEnabled(!next);
      notify.error('Update failed', { description: err instanceof Error ? err.message : '' });
    }
  }

  async function handleSleep() {
    setStopping(true);
    try {
      await api('/v1/imessage/stop', { method: 'POST', body: JSON.stringify({ deleteSandbox: false }) });
      notify.success('Chat sandbox stopped');
      await load();
    } catch (err) {
      notify.error('Failed to stop sandbox', { description: err instanceof Error ? err.message : '' });
    } finally {
      setStopping(false);
    }
  }

  async function handleDisconnect() {
    setStopping(true);
    try {
      await api('/v1/imessage', { method: 'DELETE' });
      setPhone('');
      notify.success('iMessage disconnected');
      await load();
    } catch (err) {
      notify.error('Disconnect failed', { description: err instanceof Error ? err.message : '' });
    } finally {
      setStopping(false);
    }
  }

  const boxState = status?.runtime?.state ?? 'sleeping';
  const handle = status?.agentHandle || 'eeveeai';
  const dotTone = !status?.configured || !status.enabled ? 'idle' : boxState === 'warm' ? 'connected' : 'signing_in';
  const subtitle = !status?.configured
    ? 'Text Eevee 1-on-1 over iMessage with shared memory and background tasks.'
    : !status.enabled
      ? `${status.allowedPhone} · Paused`
      : `${status.allowedPhone} · @${handle} · ${boxState === 'warm' ? 'Warm (auto-stops after 10m idle)' : 'Sleeping (wakes on text)'}`;

  return (
    <SettingsSection title="iMessage">
      <SettingsCard>
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <div className="flex items-center gap-3 min-w-0">
            <IconBadge>
              <MessageBubbleIcon />
            </IconBadge>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13.5px] font-medium text-[var(--ink)]">iMessage Text Identity</span>
                <StatusDot tone={dotTone} />
              </div>
              <p className="text-[12px] text-[var(--ink-muted)] truncate mt-0.5">{subtitle}</p>
            </div>
          </div>
          {status?.configured && (
            <ToggleSwitch
              checked={enabled}
              onChange={(v) => void handleToggle(v)}
              ariaLabel="Enable iMessage"
            />
          )}
        </div>

        <RowDivider />

        <form onSubmit={(e) => void handleSave(e)} className="px-4 py-3.5 flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
            <div className="flex-1">
              <label className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                Your phone number (E.164)
              </label>
              <TextInput
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+52 5567067414"
                autoComplete="tel"
              />
            </div>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? 'Saving…' : status?.configured ? 'Update' : 'Save'}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-muted)]">
            <span>
              Text <code className="text-[var(--ink)] font-mono">connect @{handle}</code> from this number to start your blue-bubble thread.
            </span>
            {status?.configured && (
              <div className="flex items-center gap-2">
                {boxState === 'warm' && (
                  <Button type="button" onClick={() => void handleSleep()} disabled={stopping}>
                    Sleep Box
                  </Button>
                )}
                <Button type="button" onClick={() => void handleDisconnect()} disabled={stopping}>
                  Remove
                </Button>
              </div>
            )}
          </div>
        </form>
      </SettingsCard>
    </SettingsSection>
  );
}
