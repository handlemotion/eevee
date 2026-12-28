import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  openOAuthUrl,
  type AccountSettings,
  type AntigravityStatus,
  type ChatGptStatus,
  type ClaudeStatus,
  type CodexStatus,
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
export type TaskEngineId = NonNullable<AccountSettings['taskEngine']>;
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

type TaskDialogView = 'main' | 'claude' | 'codex' | 'agy';

export function TaskEngineDialog({
  open,
  onOpenChange,
  taskEngine,
  planActive = true,
  settingsLoaded,
  onChangeEngine,
  claude,
  codex,
  agy,
  onSetClaude,
  onSetCodex,
  onRefreshClaude,
  onRefreshCodex,
  onRefreshAgy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskEngine: TaskEngineId;
  planActive?: boolean;
  settingsLoaded: boolean;
  onChangeEngine: (next: TaskEngineId) => void;
  claude: ClaudeStatus | null;
  codex: CodexStatus | null;
  agy: AntigravityStatus | null;
  onSetClaude: (next: ClaudeStatus) => void;
  onSetCodex: (next: CodexStatus) => void;
  onRefreshClaude: () => Promise<void>;
  onRefreshCodex: () => Promise<void>;
  onRefreshAgy: () => Promise<void>;
}) {
  const [view, setView] = useState<TaskDialogView>('main');

  // Claude Code state
  const [claudeTokenVal, setClaudeTokenVal] = useState('');
  const [claudeBusy, setClaudeBusy] = useState(false);
  const [claudeError, setClaudeError] = useState('');

  // OpenAI Codex state
  const [codexStarting, setCodexStarting] = useState(false);
  const [codexDisconnecting, setCodexDisconnecting] = useState(false);
  const [codexPolling, setCodexPolling] = useState(false);
  const [codexAuthPaste, setCodexAuthPaste] = useState('');
  const [codexShowPaste, setCodexShowPaste] = useState(false);
  const [codexError, setCodexError] = useState('');
  const codexPollInFlightRef = useRef(false);

  // Google Antigravity state
  const [agyStarting, setAgyStarting] = useState(false);
  const [agyDisconnecting, setAgyDisconnecting] = useState(false);
  const [agyCallback, setAgyCallback] = useState('');
  const [agyFinishing, setAgyFinishing] = useState(false);
  const [agyError, setAgyError] = useState('');

  useEffect(() => {
    if (!open) {
      setView('main');
      setClaudeError('');
      setCodexError('');
      setCodexShowPaste(false);
      setAgyError('');
    }
  }, [open]);

  const pollCodex = useCallback(
    async (manual: boolean) => {
      if (codexPollInFlightRef.current) return;
      codexPollInFlightRef.current = true;
      if (manual) {
        setCodexPolling(true);
        setCodexError('');
      }
      try {
        const st = await api<CodexStatus>('/v1/codex/sign-in/poll', { method: 'POST', body: '{}' });
        onSetCodex(st);
        if (st.connected) {
          setCodexError('');
          setCodexShowPaste(false);
          setView('main');
          notify.success('OpenAI Codex connected', {
            description: 'Background tasks now run on Codex with your ChatGPT subscription.',
          });
        } else if (st.error) {
          setCodexError(st.error);
        } else if (manual) {
          setCodexError('');
        }
      } catch (e) {
        if (manual) {
          const msg = e instanceof Error ? e.message : 'Could not verify Codex sign-in';
          setCodexError(msg);
        }
      } finally {
        codexPollInFlightRef.current = false;
        if (manual) setCodexPolling(false);
      }
    },
    [onSetCodex],
  );

  // Self-resolve Codex device auth automatically once the user approves in their browser.
  const codexWaiting =
    open && view === 'codex' && codex?.state === 'signing_in' && !codex?.connected && !codexShowPaste;
  useEffect(() => {
    if (!codexWaiting) return;
    const timer = window.setInterval(() => {
      void pollCodex(false);
    }, 2500);
    const onFocus = () => {
      void pollCodex(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pollCodex(false);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [codexWaiting, pollCodex]);

  async function handleClaudeConnect(e: React.FormEvent) {
    e.preventDefault();
    setClaudeBusy(true);
    setClaudeError('');
    try {
      const st = await api<ClaudeStatus>('/v1/claude/connect', {
        method: 'POST',
        body: JSON.stringify({ token: claudeTokenVal.trim() }),
      });
      onSetClaude(st);
      setClaudeTokenVal('');
      setView('main');
      notify.success('Claude Code connected', {
        description: 'Background tasks can now run on Claude Code using your subscription.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not connect Claude Code';
      setClaudeError(msg);
    } finally {
      setClaudeBusy(false);
    }
  }

  async function handleClaudeDisconnect() {
    setClaudeBusy(true);
    setClaudeError('');
    try {
      await api('/v1/claude', { method: 'DELETE' });
      await onRefreshClaude();
      notify.success('Claude Code disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Claude Code';
      setClaudeError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setClaudeBusy(false);
    }
  }

  async function handleCodexStart() {
    setCodexStarting(true);
    setCodexError('');
    setCodexShowPaste(false);
    try {
      const st = await api<CodexStatus>('/v1/codex/sign-in', { method: 'POST', body: '{}' });
      onSetCodex(st);
      setView('codex');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start Codex sign-in';
      setCodexError(msg);
      setView('codex');
      notify.error('Could not start Codex device sign-in', { description: msg });
    } finally {
      setCodexStarting(false);
    }
  }

  async function handleCodexPoll() {
    await pollCodex(true);
  }

  async function handleCodexImport(e: React.FormEvent) {
    e.preventDefault();
    setCodexPolling(true);
    setCodexError('');
    try {
      const st = await api<CodexStatus>('/v1/codex/import', {
        method: 'POST',
        body: JSON.stringify({ authJson: codexAuthPaste.trim() }),
      });
      onSetCodex(st);
      setCodexAuthPaste('');
      setView('main');
      notify.success('OpenAI Codex connected', {
        description: 'Imported ~/.codex/auth.json for background tasks.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Codex auth.json';
      setCodexError(msg);
    } finally {
      setCodexPolling(false);
    }
  }

  async function handleCodexDisconnect() {
    setCodexDisconnecting(true);
    setCodexError('');
    try {
      await api('/v1/codex', { method: 'DELETE' });
      await onRefreshCodex();
      notify.success('OpenAI Codex disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Codex';
      setCodexError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setCodexDisconnecting(false);
    }
  }

  async function handleAgyStart() {
    setAgyStarting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in', { method: 'POST', body: '{}' });
      await onRefreshAgy();
      setAgyCallback('');
      setView('agy');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start sign-in';
      setAgyError(msg);
      notify.error('Could not start sign-in', { description: msg });
    } finally {
      setAgyStarting(false);
    }
  }

  async function handleAgyFinish(e: React.FormEvent) {
    e.preventDefault();
    setAgyFinishing(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in/finish', {
        method: 'POST',
        body: JSON.stringify({ url: agyCallback.trim() }),
      });
      setAgyCallback('');
      await onRefreshAgy();
      setView('main');
      notify.success('Google Antigravity connected', {
        description: 'Your Google AI subscription is ready to use.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not complete sign-in';
      setAgyError(msg);
      notify.error('Sign-in failed', { description: msg });
    } finally {
      setAgyFinishing(false);
    }
  }

  async function handleAgyDisconnect() {
    setAgyDisconnecting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity', { method: 'DELETE' });
      await onRefreshAgy();
      notify.success('Google Antigravity disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect';
      setAgyError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setAgyDisconnecting(false);
    }
  }

  const agyConnected = Boolean(agy?.connected);
  const agySigningIn = !agyConnected && agy?.state === 'signing_in' && Boolean(agy?.url);
  const agyTone = agyConnected ? 'connected' : agySigningIn || agyStarting ? 'signing_in' : 'idle';
  const agySubtitle = agyConnected
    ? `${agy?.models?.length ?? 0} models · Google AI sub`
    : agyStarting
      ? 'Starting sign-in machine… (~1 min)'
      : agySigningIn
        ? 'Complete Google sign-in'
        : 'Google AI subscription';

  const dialogTitle =
    view === 'claude'
      ? 'Connect Claude Code'
      : view === 'codex'
        ? 'Sign in to OpenAI Codex'
        : view === 'agy'
          ? 'Sign in to Google Antigravity'
          : 'Task engine';

  const dialogDescription =
    view === 'claude'
      ? 'Run `claude setup-token` in your terminal and paste the OAuth token below to run tasks on your Claude Pro/Max subscription.'
      : view === 'codex'
        ? codex?.verificationUrl && codex?.userCode && !codexShowPaste
          ? 'Open the OpenAI device link and enter the code below. This connects automatically once you approve.'
          : codexShowPaste
            ? 'Optional: paste ~/.codex/auth.json from a computer where you ran `codex login --device-auth`.'
            : 'Unable to start OpenAI Codex device sign-in.'
        : view === 'agy'
          ? agy?.url
            ? 'Open Google to authorize, then paste the authorization code or callback URL below.'
            : 'Unable to start Google Antigravity sign-in.'
          : 'Eevee’s hosted engine is included in your plan. Custom CLI subscriptions are optional.';

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      title={dialogTitle}
      description={dialogDescription}
      maxWidth={460}
    >
      {view === 'main' ? (
        <div className="flex flex-col gap-3.5">
          <SegmentedControl
            ariaLabel="Background task engine"
            value={taskEngine}
            disabled={!settingsLoaded}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'eevee', label: 'Eevee' },
              { value: 'claude', label: 'Claude' },
              { value: 'codex', label: 'Codex' },
              { value: 'agy', label: 'Antigravity' },
            ]}
            onChange={onChangeEngine}
          />

          <SettingsCard>
            {/* Eevee Hosted */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <span
                    aria-hidden="true"
                    className="w-4 h-4 rounded-full"
                    style={{
                      background: 'radial-gradient(circle at 35% 30%, #7dd3fc 0%, #60a5fa 45%, #fb923c 100%)',
                    }}
                  />
                </IconBadge>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13px] font-normal text-[var(--text)] truncate">
                      Eevee
                    </span>
                    <StatusDot
                      tone={planActive ? 'connected' : 'idle'}
                      title={planActive ? 'Included in your plan' : 'Subscription required'}
                    />
                  </div>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    {planActive ? 'Hosted by Eevee · No CLI sub needed' : 'Hosted by Eevee · Plan required'}
                  </span>
                </div>
              </div>
              <div className="shrink-0">
                <span className="text-[12px] text-[var(--muted)]">Included</span>
              </div>
            </div>

            <RowDivider />

            {/* Claude Code */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <ServiceFavicon
                    url="https://claude.ai"
                    fallback={<span className="text-[12px] font-semibold">CL</span>}
                  />
                </IconBadge>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13px] font-normal text-[var(--text)] truncate">
                      Claude Code
                    </span>
                    <StatusDot
                      tone={claude?.connected ? 'connected' : 'idle'}
                      title={claude?.connected ? 'Connected' : 'Not connected'}
                    />
                  </div>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    {claude?.connected ? 'Connected · Claude Pro/Max sub' : 'Claude Pro or Max subscription'}
                  </span>
                </div>
              </div>
              <div className="shrink-0">
                {claude?.connected ? (
                  <Button
                    variant="danger"
                    disabled={claudeBusy}
                    onClick={() => void handleClaudeDisconnect()}
                  >
                    {claudeBusy ? 'Disconnecting…' : 'Disconnect'}
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      setClaudeError('');
                      setClaudeTokenVal('');
                      setView('claude');
                    }}
                  >
                    Connect
                  </Button>
                )}
              </div>
            </div>

            <RowDivider />

            {/* OpenAI Codex */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <ServiceFavicon
                    url="https://openai.com"
                    fallback={<span className="text-[12px] font-semibold">CX</span>}
                  />
                </IconBadge>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13px] font-normal text-[var(--text)] truncate">
                      OpenAI Codex
                    </span>
                    <StatusDot
                      tone={
                        codex?.connected
                          ? 'connected'
                          : codex?.state === 'signing_in' || codexStarting
                            ? 'signing_in'
                            : 'idle'
                      }
                      title={
                        codex?.connected
                          ? 'Connected'
                          : codex?.state === 'signing_in' || codexStarting
                            ? 'Signing in'
                            : 'Not connected'
                      }
                    />
                  </div>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    {codex?.connected
                      ? 'Connected · ChatGPT sub'
                      : codexStarting
                        ? 'Starting sign-in machine… (~1 min)'
                        : codex?.state === 'signing_in' && codex.userCode
                          ? `Waiting for device code ${codex.userCode}`
                          : 'ChatGPT subscription'}
                  </span>
                </div>
              </div>
              <div className="shrink-0">
                {codex?.connected ? (
                  <Button
                    variant="danger"
                    disabled={codexDisconnecting}
                    onClick={() => void handleCodexDisconnect()}
                  >
                    {codexDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </Button>
                ) : codex?.state === 'signing_in' ? (
                  <Button variant="primary" onClick={() => setView('codex')}>
                    Continue
                  </Button>
                ) : (
                  <Button disabled={codexStarting} onClick={() => void handleCodexStart()}>
                    {codexStarting ? 'Starting…' : 'Sign in'}
                  </Button>
                )}
              </div>
            </div>

            <RowDivider />

            {/* Google Antigravity */}
            <div className="flex items-center justify-between gap-3 h-[56px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <IconBadge>
                  <GoogleIcon />
                </IconBadge>
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <div className="flex items-center gap-[7px] min-w-0">
                    <span className="text-[13px] font-normal text-[var(--text)] truncate">
                      Google Antigravity
                    </span>
                    <StatusDot
                      tone={agyTone}
                      title={agyConnected ? 'Connected' : agySigningIn ? 'Signing in' : 'Signed out'}
                    />
                  </div>
                  <span className="text-[12px] text-[var(--muted)] truncate">{agySubtitle}</span>
                </div>
              </div>
              <div className="shrink-0">
                {agyConnected ? (
                  <Button
                    variant="danger"
                    disabled={agyDisconnecting}
                    onClick={() => void handleAgyDisconnect()}
                  >
                    {agyDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                  </Button>
                ) : agySigningIn ? (
                  <Button variant="primary" onClick={() => setView('agy')}>
                    Continue
                  </Button>
                ) : (
                  <Button disabled={agyStarting} onClick={() => void handleAgyStart()}>
                    {agyStarting ? 'Starting…' : 'Sign in'}
                  </Button>
                )}
              </div>
            </div>
          </SettingsCard>

          <div className="flex items-center justify-end pt-0.5">
            <Button variant="primary" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        </div>
      ) : view === 'claude' ? (
        <form onSubmit={(e) => void handleClaudeConnect(e)} className="flex flex-col gap-3">
          <TextInput
            value={claudeTokenVal}
            onChange={(e) => {
              setClaudeTokenVal(e.target.value);
              setClaudeError('');
            }}
            placeholder="sk-ant-oat01-…"
            autoFocus
            disabled={claudeBusy}
            required
          />

          {claudeError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {claudeError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={claudeBusy} onClick={() => setView('main')}>
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={claudeBusy}>
              {claudeBusy ? 'Saving…' : 'Connect'}
            </Button>
          </div>
        </form>
      ) : view === 'codex' ? (
        codex?.verificationUrl && codex?.userCode && !codexShowPaste ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-[7px] bg-[var(--input-bg)] border border-[var(--card-border)]">
              <span className="font-mono text-[15px] tracking-wider text-[var(--text)]">
                {codex.userCode}
              </span>
              <Button
                onClick={() => {
                  void navigator.clipboard.writeText(codex.userCode ?? '');
                  notify.success('Code copied');
                }}
              >
                Copy
              </Button>
            </div>

            <a
              href={codex.verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-full bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open OpenAI device login</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>

            {codexError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {codexError}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-[12px] text-[var(--muted)]">
                <StatusDot tone="signing_in" title="Waiting for approval" />
                <span>Waiting for approval in your browser…</span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button onClick={() => setCodexShowPaste(true)}>Paste auth.json</Button>
              <div className="flex items-center gap-2">
                <Button onClick={() => setView('main')}>Back</Button>
                <Button variant="primary" disabled={codexPolling} onClick={() => void handleCodexPoll()}>
                  {codexPolling ? 'Checking…' : 'Check status'}
                </Button>
              </div>
            </div>
          </div>
        ) : codexShowPaste ? (
          <form onSubmit={(e) => void handleCodexImport(e)} className="flex flex-col gap-3">
            <TextInput
              value={codexAuthPaste}
              onChange={(e) => {
                setCodexAuthPaste(e.target.value);
                setCodexError('');
              }}
              placeholder="Paste ~/.codex/auth.json contents…"
              autoFocus
              disabled={codexPolling}
              required
            />

            {codexError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {codexError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button disabled={codexPolling} onClick={() => setCodexShowPaste(false)}>
                Back
              </Button>
              <Button type="submit" variant="primary" disabled={codexPolling}>
                {codexPolling ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-3">
            {codexError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {codexError}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button onClick={() => setCodexShowPaste(true)}>Paste auth.json</Button>
              <div className="flex items-center gap-2">
                <Button onClick={() => setView('main')}>Back</Button>
                <Button variant="primary" disabled={codexStarting} onClick={() => void handleCodexStart()}>
                  {codexStarting ? 'Starting…' : 'Try again'}
                </Button>
              </div>
            </div>
          </div>
        )
      ) : agy?.url ? (
        <form onSubmit={(e) => void handleAgyFinish(e)} className="flex flex-col gap-3">
          <a
            href={agy.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-full bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
          >
            <span>Open Google</span>
            <ExternalLinkIcon className="text-[var(--muted)]" />
          </a>

          <TextInput
            value={agyCallback}
            onChange={(e) => {
              setAgyCallback(e.target.value);
              setAgyError('');
            }}
            placeholder="Paste authorization code or callback URL…"
            autoFocus
            disabled={agyFinishing}
            required
          />

          {agyError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {agyError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={agyFinishing} onClick={() => setView('main')}>
              Back
            </Button>
            <Button type="submit" variant="primary" disabled={agyFinishing}>
              {agyFinishing ? 'Finishing…' : 'Finish'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-3">
          {agyError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {agyError}
            </div>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <Button onClick={() => setView('main')}>Back</Button>
            <Button variant="primary" disabled={agyStarting} onClick={() => void handleAgyStart()}>
              {agyStarting ? 'Starting…' : 'Try again'}
            </Button>
          </div>
        </div>
      )}
    </SettingsDialog>
  );
}
