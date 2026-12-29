import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  openOAuthUrl,
  type AccountSettings,
  type ChatGptStatus,
} from '../api.js';
import { ExternalLinkIcon, GeminiIcon, GoogleIcon } from '../icons.js';
import {
  Button,
  IconBadge,
  InlineSelect,
  RowDivider,
  SegmentedControl,
  ServiceFavicon,
  SettingsCard,
  SettingsDialog,
  StatusDot,
  TextInput,
} from './SettingsKit.js';
import { notify } from './Toast.js';

export type ChatEngineId = NonNullable<AccountSettings['chatEngine']>;
export type VoiceModelId = AccountSettings['model'];

export const GEMINI_VOICE_MODEL_OPTIONS: Array<{ value: VoiceModelId; label: string }> = [
  { value: 'gemini-live-duplex-1', label: 'Gemini Live Duplex 1' },
  { value: 'gemini-live-1', label: 'Gemini Live 1 (Turn-based)' },
];

export const OPENAI_VOICE_MODEL_OPTIONS: Array<{ value: VoiceModelId; label: string }> = [
  { value: 'gpt-live-1.2', label: 'GPT-Live 1.2 (Duplex)' },
  { value: 'gpt-live-1', label: 'GPT-Live 1 (Duplex)' },
  { value: 'gpt-realtime', label: 'GPT-Realtime' },
];

export const VOICE_MODEL_LABELS: Record<VoiceModelId, string> = {
  'gemini-live-duplex-1': 'Gemini Live Duplex 1',
  'gemini-live-1': 'Gemini Live 1',
  'gpt-live-1.2': 'GPT-Live 1.2',
  'gpt-live-1': 'GPT-Live 1',
  'gpt-realtime': 'GPT-Realtime',
};

export const GEMINI_VOICE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'Fola', label: 'Fola (Default)' },
  { value: 'Aoede', label: 'Aoede' },
  { value: 'Charon', label: 'Charon' },
  { value: 'Cleo', label: 'Cleo' },
  { value: 'Fenrir', label: 'Fenrir' },
  { value: 'Kore', label: 'Kore' },
  { value: 'Puck', label: 'Puck' },
];

export const OPENAI_VOICE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'marin', label: 'Marin (Default)' },
  { value: 'cedar', label: 'Cedar' },
  { value: 'coral', label: 'Coral' },
  { value: 'sage', label: 'Sage' },
  { value: 'alloy', label: 'Alloy' },
  { value: 'ash', label: 'Ash' },
  { value: 'ballad', label: 'Ballad' },
  { value: 'echo', label: 'Echo' },
  { value: 'shimmer', label: 'Shimmer' },
  { value: 'verse', label: 'Verse' },
];

/* ────────────────────────────────────────────────────────────────────────── */
/* Chat Engine Dialog                                                        */
/* ────────────────────────────────────────────────────────────────────────── */

type ChatDialogView = 'main' | 'chatgpt-paste' | 'openai-key' | 'gemini-key';

export function ChatEngineDialog({
  open,
  onOpenChange,
  chatEngine,
  settingsLoaded,
  onChangeEngine,
  chatgpt,
  hasOpenAiKey,
  hasGeminiKey,
  onRefreshChatGpt,
  onRefreshKeys,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chatEngine: ChatEngineId;
  settingsLoaded: boolean;
  onChangeEngine: (next: ChatEngineId) => void;
  chatgpt: ChatGptStatus | null;
  hasOpenAiKey: boolean;
  hasGeminiKey: boolean;
  onRefreshChatGpt: () => Promise<void>;
  onRefreshKeys: () => Promise<void>;
}) {
  const [view, setView] = useState<ChatDialogView>('main');

  // ChatGPT sub state
  const [chatgptStarting, setChatgptStarting] = useState(false);
  const [chatgptDisconnecting, setChatgptDisconnecting] = useState(false);
  const [chatgptAuthUrl, setChatgptAuthUrl] = useState('');
  const [chatgptCallback, setChatgptCallback] = useState('');
  const [chatgptFinishing, setChatgptFinishing] = useState(false);
  const [chatgptError, setChatgptError] = useState('');

  // API key form state (reused for openai-key / gemini-key sub-views)
  const [keyVal, setKeyVal] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState('');

  useEffect(() => {
    if (!open) {
      setView('main');
      setChatgptError('');
      setKeyError('');
      setKeyVal('');
    }
  }, [open]);

  async function handleChatGptStart() {
    setChatgptStarting(true);
    setChatgptError('');
    try {
      const started = await api<{ url: string; mode: 'paste' | 'redirect' }>('/v1/chatgpt/sign-in', {
        method: 'POST',
        body: '{}',
      });
      if (started.mode === 'redirect') {
        openOAuthUrl(started.url);
        return;
      }
      setChatgptAuthUrl(started.url);
      setChatgptCallback('');
      setView('chatgpt-paste');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start ChatGPT sign-in';
      setChatgptError(msg);
      notify.error('Could not start ChatGPT sign-in', { description: msg });
    } finally {
      setChatgptStarting(false);
    }
  }

  async function handleChatGptFinish(e: React.FormEvent) {
    e.preventDefault();
    setChatgptFinishing(true);
    setChatgptError('');
    try {
      await api('/v1/chatgpt/sign-in/finish', {
        method: 'POST',
        body: JSON.stringify({ url: chatgptCallback.trim() }),
      });
      setChatgptCallback('');
      await onRefreshChatGpt();
      setView('main');
      notify.success('ChatGPT connected', {
        description: 'Chat and memory now run on your ChatGPT subscription.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not complete ChatGPT sign-in';
      setChatgptError(msg);
      notify.error('ChatGPT sign-in failed', { description: msg });
    } finally {
      setChatgptFinishing(false);
    }
  }

  async function handleChatGptDisconnect() {
    setChatgptDisconnecting(true);
    setChatgptError('');
    try {
      await api('/v1/chatgpt', { method: 'DELETE' });
      await onRefreshChatGpt();
      notify.success('ChatGPT disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect ChatGPT';
      setChatgptError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setChatgptDisconnecting(false);
    }
  }

  async function handleKeySave(e: React.FormEvent, secretName: 'OPENAI_API_KEY' | 'GEMINI_API_KEY') {
    e.preventDefault();
    const trimmed = keyVal.trim();
    if (!trimmed) return;
    setKeyBusy(true);
    setKeyError('');
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({ name: secretName, value: trimmed }),
      });
      setKeyVal('');
      await onRefreshKeys();
      setView('main');
      notify.success(secretName === 'OPENAI_API_KEY' ? 'OpenAI API key saved' : 'Gemini API key saved', {
        description:
          secretName === 'OPENAI_API_KEY'
            ? 'Encrypted and ready for Eevee chat and GPT-Live voice.'
            : 'Encrypted and ready for Gemini chat and Live voice.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save API key';
      setKeyError(msg);
      notify.error('Could not save API key', { description: msg });
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleKeyRemove(secretName: 'OPENAI_API_KEY' | 'GEMINI_API_KEY') {
    setKeyBusy(true);
    setKeyError('');
    try {
      await api(`/v1/secrets/${secretName}`, { method: 'DELETE' });
      setKeyVal('');
      await onRefreshKeys();
      setView('main');
      notify.success(secretName === 'OPENAI_API_KEY' ? 'OpenAI API key removed' : 'Gemini API key removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove API key';
      setKeyError(msg);
      notify.error('Could not remove API key', { description: msg });
    } finally {
      setKeyBusy(false);
    }
  }

  const dialogTitle =
    view === 'chatgpt-paste'
      ? 'Sign in with ChatGPT'
      : view === 'openai-key'
        ? 'OpenAI API key'
        : view === 'gemini-key'
          ? 'Gemini API key'
          : 'Chat engine';

  const dialogDescription =
    view === 'chatgpt-paste'
      ? 'Open OpenAI to authorize your ChatGPT subscription, then paste the redirected callback URL below.'
      : view === 'openai-key'
        ? hasOpenAiKey
          ? 'Replace or remove your saved OpenAI API key.'
          : 'Add an OpenAI API key for Eevee chat and GPT-Live voice.'
        : view === 'gemini-key'
          ? hasGeminiKey
            ? 'Replace or remove your saved Gemini API key.'
            : 'Add a Gemini API key for Gemini chat and Live voice.'
          : 'Choose what powers chat and memory, and connect a subscription or API key.';

  const showOpenAi = chatEngine === 'auto' || chatEngine === 'chatgpt';
  const showGemini = chatEngine === 'auto' || chatEngine === 'gemini';

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={dialogTitle}
      description={dialogDescription}
      maxWidth={420}
    >
      {view === 'main' ? (
        <div className="flex flex-col gap-3.5">
          <SegmentedControl
            ariaLabel="Chat engine"
            value={chatEngine}
            disabled={!settingsLoaded}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'chatgpt', label: 'OpenAI' },
              { value: 'gemini', label: 'Gemini' },
            ]}
            onChange={onChangeEngine}
          />

          <SettingsCard>
            {showOpenAi ? (
              <>
                <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <IconBadge>
                      <ServiceFavicon
                        url="https://chatgpt.com"
                        fallback={<span className="text-[12px] font-semibold">AI</span>}
                      />
                    </IconBadge>
                    <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                      <div className="flex items-center gap-[7px] min-w-0">
                        <span className="text-[13px] font-normal text-[var(--text)] truncate">
                          ChatGPT subscription
                        </span>
                        <StatusDot
                          tone={chatgpt?.connected ? 'connected' : 'idle'}
                          title={chatgpt?.connected ? 'Connected' : 'Not connected'}
                        />
                      </div>
                      <span className="text-[12px] text-[var(--muted)] truncate">
                        {chatgpt?.connected
                          ? chatgpt.email || 'Connected · No API key needed'
                          : 'Use your ChatGPT Plus or Pro sub'}
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0">
                    {chatgpt?.connected ? (
                      <Button
                        variant="danger"
                        disabled={chatgptDisconnecting}
                        onClick={() => void handleChatGptDisconnect()}
                      >
                        {chatgptDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                      </Button>
                    ) : (
                      <Button disabled={chatgptStarting} onClick={() => void handleChatGptStart()}>
                        {chatgptStarting ? 'Starting…' : 'Sign in'}
                      </Button>
                    )}
                  </div>
                </div>

                <RowDivider />

                <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <IconBadge>
                      <ServiceFavicon
                        url="https://platform.openai.com"
                        fallback={<span className="text-[12px] font-semibold">OA</span>}
                      />
                    </IconBadge>
                    <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                      <div className="flex items-center gap-[7px] min-w-0">
                        <span className="text-[13px] font-normal text-[var(--text)] truncate">
                          OpenAI API key
                        </span>
                        <StatusDot
                          tone={hasOpenAiKey ? 'connected' : 'idle'}
                          title={hasOpenAiKey ? 'Saved' : 'Not set'}
                        />
                      </div>
                      <span className="text-[12px] text-[var(--muted)] truncate">
                        {hasOpenAiKey ? 'Saved · Shared with GPT-Live voice' : 'API key fallback & GPT-Live voice'}
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0">
                    <Button
                      onClick={() => {
                        setKeyError('');
                        setKeyVal('');
                        setView('openai-key');
                      }}
                    >
                      {hasOpenAiKey ? 'Manage' : 'Add'}
                    </Button>
                  </div>
                </div>
              </>
            ) : null}

            {showOpenAi && showGemini ? <RowDivider /> : null}

            {showGemini ? (
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <GeminiIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13px] font-normal text-[var(--text)] truncate">
                        Gemini API key
                      </span>
                      <StatusDot
                        tone={hasGeminiKey ? 'connected' : 'idle'}
                        title={hasGeminiKey ? 'Saved' : 'Not set'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {hasGeminiKey ? 'Saved · Shared with Gemini Live voice' : 'For Gemini chat & Live voice'}
                    </span>
                  </div>
                </div>
                <div className="shrink-0">
                  <Button
                    onClick={() => {
                      setKeyError('');
                      setKeyVal('');
                      setView('gemini-key');
                    }}
                  >
                    {hasGeminiKey ? 'Manage' : 'Add'}
                  </Button>
                </div>
              </div>
            ) : null}
          </SettingsCard>

          {chatgptError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {chatgptError}
            </div>
          ) : null}

          <div className="flex items-center justify-end pt-0.5">
            <Button variant="primary" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        </div>
      ) : view === 'chatgpt-paste' ? (
        <form onSubmit={(e) => void handleChatGptFinish(e)} className="flex flex-col gap-3">
          {chatgptAuthUrl ? (
            <a
              href={chatgptAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-full bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open ChatGPT</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>
          ) : null}

          <TextInput
            value={chatgptCallback}
            onChange={(e) => {
              setChatgptCallback(e.target.value);
              setChatgptError('');
            }}
            placeholder="Paste http://127.0.0.1:1455/callback?code=… URL"
            autoFocus
            disabled={chatgptFinishing}
            required
          />

          {chatgptError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {chatgptError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={chatgptFinishing} onClick={() => setView('main')}>
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={chatgptFinishing}>
              {chatgptFinishing ? 'Connecting…' : 'Finish'}
            </Button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(e) =>
            void handleKeySave(e, view === 'openai-key' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY')
          }
          className="flex flex-col gap-3"
        >
          <TextInput
            type="password"
            value={keyVal}
            onChange={(e) => {
              setKeyVal(e.target.value);
              setKeyError('');
            }}
            placeholder={view === 'openai-key' ? 'sk-…' : 'Paste Gemini API key…'}
            autoComplete="off"
            autoFocus
            disabled={keyBusy}
            required
          />

          {keyError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {keyError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {(view === 'openai-key' ? hasOpenAiKey : hasGeminiKey) ? (
                <Button
                  variant="danger"
                  disabled={keyBusy}
                  onClick={() =>
                    void handleKeyRemove(view === 'openai-key' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY')
                  }
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={keyBusy} onClick={() => setView('main')}>
                Back
              </Button>
              <Button type="submit" variant="primary" disabled={keyBusy}>
                {keyBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </SettingsDialog>
  );
}

/* ────────────────────────────────────────────────────────────────────────── */
/* Voice Engine Dialog                                                       */
/* ────────────────────────────────────────────────────────────────────────── */

export function VoiceEngineDialog({
  open,
  onOpenChange,
  model,
  voice,
  settingsLoaded,
  onUpdateVoiceModel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: VoiceModelId;
  voice: string;
  settingsLoaded: boolean;
  onUpdateVoiceModel: (nextModel: VoiceModelId, nextVoice?: string) => void;
}) {
  const isOpenAi = model.startsWith('gpt-');
  const provider: 'gemini' | 'openai' = isOpenAi ? 'openai' : 'gemini';

  function handleProviderChange(next: 'gemini' | 'openai') {
    if (next === provider) return;
    const nextModel: VoiceModelId = next === 'openai' ? 'gpt-live-1.2' : 'gemini-live-duplex-1';
    const voiceOptions = next === 'openai' ? OPENAI_VOICE_OPTIONS : GEMINI_VOICE_OPTIONS;
    const voiceValid = voiceOptions.some((o) => o.value === voice);
    onUpdateVoiceModel(nextModel, voiceValid ? undefined : next === 'openai' ? 'marin' : 'Fola');
  }

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Voice engine"
      description="Hosted live voice is included in your Eevee plan — no API keys needed."
      maxWidth={420}
    >
      <div className="flex flex-col gap-3.5">
        <SegmentedControl
          ariaLabel="Voice provider"
          value={provider}
          disabled={!settingsLoaded}
          options={[
            { value: 'gemini', label: 'Gemini Live' },
            { value: 'openai', label: 'OpenAI Live' },
          ]}
          onChange={handleProviderChange}
        />

        <SettingsCard>
          <div className="flex items-center justify-between gap-3 h-[52px] px-3">
            <span className="text-[13px] font-normal text-[var(--text)]">Model</span>
            <InlineSelect
              ariaLabel="Voice model"
              value={model}
              options={isOpenAi ? OPENAI_VOICE_MODEL_OPTIONS : GEMINI_VOICE_MODEL_OPTIONS}
              disabled={!settingsLoaded}
              onChange={(nextModel) => onUpdateVoiceModel(nextModel)}
            />
          </div>

          <RowDivider />

          <div className="flex items-center justify-between gap-3 h-[56px] px-3">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <IconBadge>
                {isOpenAi ? (
                  <ServiceFavicon
                    url="https://platform.openai.com"
                    fallback={<span className="text-[12px] font-semibold">OA</span>}
                  />
                ) : (
                  <GeminiIcon />
                )}
              </IconBadge>
              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                <div className="flex items-center gap-[7px] min-w-0">
                  <span className="text-[13px] font-normal text-[var(--text)] truncate">
                    Hosted by Eevee
                  </span>
                  <StatusDot tone="connected" title="Included in your plan" />
                </div>
                <span className="text-[12px] text-[var(--muted)] truncate">
                  {isOpenAi ? 'Included in Eevee · GPT-Live' : 'Included in Eevee · Gemini Live'}
                </span>
              </div>
            </div>
          </div>
        </SettingsCard>

        <div className="flex items-center justify-end pt-0.5">
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </div>
    </SettingsDialog>
  );
}

/* ────────────────────────────────────────────────────────────────────────── */
/* Task Engine Dialog                                                        */
/* ────────────────────────────────────────────────────────────────────────── */
