import { contextBridge, ipcRenderer } from 'electron';
import type { ConfirmationRequest, SpeakerConversationState } from '@eevee/shared';
import type { ChatStateSnapshot, ComposerDraftTransfer } from './chat/types.js';
import type {
  GranolaBridge,
  OrbUpdatePayload,
  SettingsTab,
  SpeakerEngineState,
  WakeWordEngineState,
} from './bridge.js';
import type { McpServerStatus } from './mcp/types.js';
import type { ApiKeyStatus, UserSettings } from './secrets.js';
import type { UpdateStatus } from './updater.js';

const bridge: GranolaBridge = {
  bootstrap: () => ipcRenderer.invoke('granola:bootstrap'),
  saveApiKey: (apiKey, options) => ipcRenderer.invoke('granola:save-api-key', { apiKey, verify: options?.verify ?? true }),
  clearApiKey: () => ipcRenderer.invoke('granola:clear-api-key'),
  updateSettings: (patch) => ipcRenderer.invoke('granola:update-settings', patch),
  createLiveSession: (opts) => ipcRenderer.invoke('granola:create-live-session', opts),
  revokeLiveToken: (interactionId, authToken) =>
    ipcRenderer.invoke('granola:revoke-live-token', { interactionId, authToken }),
  ingestSessionMemory: (input) => ipcRenderer.invoke('granola:ingest-session-memory', input),
  callBackendTool: (input) => ipcRenderer.invoke('granola:call-backend-tool', input),
  listMcpServers: () => ipcRenderer.invoke('granola:mcp-list'),
  saveMcpServer: (input) => ipcRenderer.invoke('granola:mcp-save', input),
  removeMcpServer: (id) => ipcRenderer.invoke('granola:mcp-remove', id),
  toggleMcpServer: (id, enabled) => ipcRenderer.invoke('granola:mcp-toggle', { id, enabled }),
  refreshMcpServer: (id) => ipcRenderer.invoke('granola:mcp-refresh', id),
  startMcpOAuth: (id) => ipcRenderer.invoke('granola:mcp-oauth-start', id),
  cancelMcpOAuth: (id) => ipcRenderer.invoke('granola:mcp-oauth-cancel', id),
  signOutMcpOAuth: (id) => ipcRenderer.invoke('granola:mcp-oauth-signout', id),
  toggleMcpTool: (serverId, toolName, enabled) =>
    ipcRenderer.invoke('granola:mcp-toggle-tool', { serverId, toolName, enabled }),
  checkBackendHealth: (url) => ipcRenderer.invoke('granola:backend-health', url),
  sendWakeAudio: (samples) => {
    // Copy exact byte view to send cleanly over structured clone IPC.
    const view = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    ipcRenderer.send('granola:wake-audio', view);
  },
  resetWakeStream: () => ipcRenderer.send('granola:wake-reset'),
  setWakePaused: (paused) => ipcRenderer.send('granola:wake-paused', paused),
  ensureWakeModel: () => ipcRenderer.invoke('granola:ensure-wake-model'),
  sendCallAudio: (samples) => {
    const view = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    ipcRenderer.send('granola:call-audio', view);
  },
  setCallSessionActive: (active, opts) => ipcRenderer.send('granola:call-session-active', { active, ...(opts ?? {}) }),
  setModelSpeaking: (speaking) => ipcRenderer.send('granola:call-model-speaking', speaking),
  reportUserTranscript: (text) => ipcRenderer.send('granola:call-user-transcript', text),
  reportSignOffState: (pending) => ipcRenderer.send('granola:call-signoff-state', pending),
  onSpeakerContextHint: (handler) => {
    const listener = (_event: unknown, payload: { hint: string; state: SpeakerConversationState }) => handler(payload);
    ipcRenderer.on('granola:speaker-context-hint', listener);
    return () => ipcRenderer.removeListener('granola:speaker-context-hint', listener);
  },
  onSpeakerStateChanged: (handler) => {
    const listener = (_event: unknown, state: SpeakerConversationState) => handler(state);
    ipcRenderer.on('granola:speaker-state-changed', listener);
    return () => ipcRenderer.removeListener('granola:speaker-state-changed', listener);
  },
  onSpeakerEngineStatus: (handler) => {
    const listener = (_event: unknown, status: SpeakerEngineState) => handler(status);
    ipcRenderer.on('granola:speaker-engine-status', listener);
    return () => ipcRenderer.removeListener('granola:speaker-engine-status', listener);
  },
  getVoiceProfileStatus: () => ipcRenderer.invoke('granola:voice-profile-status'),
  ensureSpeakerModels: () => ipcRenderer.invoke('granola:ensure-speaker-models'),
  extractSpeakerEmbedding: (samples) => {
    const view = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    return ipcRenderer.invoke('granola:extract-speaker-embedding', view);
  },
  saveVoiceProfile: (input) => ipcRenderer.invoke('granola:save-voice-profile', input),
  setVoiceAuthRequired: (required) => ipcRenderer.invoke('granola:set-voice-auth-required', required),
  removeKnownSpeaker: (speakerId) => ipcRenderer.invoke('granola:remove-known-speaker', speakerId),
  clearVoiceProfile: () => ipcRenderer.invoke('granola:clear-voice-profile'),
  testVoiceProfile: (samples) => {
    const view = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    return ipcRenderer.invoke('granola:test-voice-profile', view);
  },
  triggerTestWake: () => ipcRenderer.send('granola:test-wake'),
  reportState: (state) => ipcRenderer.send('granola:state', state),
  reportVoiceError: (message) => ipcRenderer.send('granola:voice-error', message),
  reportLog: (message) => ipcRenderer.send('granola:log', message),
  reportAudioLevel: (level) => ipcRenderer.send('granola:audio-level', level),
  reportMicLevel: (level) => ipcRenderer.send('granola:mic-level', level),
  openExternal: (url) => ipcRenderer.invoke('granola:open-external', url),
  readClipboardText: () => ipcRenderer.invoke('granola:read-clipboard'),
  hideWindow: () => ipcRenderer.send('granola:hide-window'),
  quit: () => ipcRenderer.send('granola:quit'),
  onWakeDetected: (handler) => {
    const listener = (_event: unknown, keyword: string) => handler(keyword);
    ipcRenderer.on('granola:wake-detected', listener);
    return () => ipcRenderer.removeListener('granola:wake-detected', listener);
  },
  onWakeStatus: (handler) => {
    const listener = (_event: unknown, status: WakeWordEngineState) => handler(status);
    ipcRenderer.on('granola:wake-status', listener);
    return () => ipcRenderer.removeListener('granola:wake-status', listener);
  },
  onToggleTalk: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('granola:toggle-talk', listener);
    return () => ipcRenderer.removeListener('granola:toggle-talk', listener);
  },
  onEndCall: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('granola:end-call', listener);
    return () => ipcRenderer.removeListener('granola:end-call', listener);
  },
  onToggleMute: (handler) => {
    const listener = () => handler();
    ipcRenderer.on('granola:toggle-mute', listener);
    return () => ipcRenderer.removeListener('granola:toggle-mute', listener);
  },
  onOpenSettings: (handler) => {
    const listener = (_event: unknown, tab?: SettingsTab) => handler(tab);
    ipcRenderer.on('granola:open-settings', listener);
    return () => ipcRenderer.removeListener('granola:open-settings', listener);
  },
  onSettingsChanged: (handler) => {
    const listener = (_event: unknown, settings: UserSettings) => handler(settings);
    ipcRenderer.on('granola:settings-changed', listener);
    return () => ipcRenderer.removeListener('granola:settings-changed', listener);
  },
  onApiKeyChanged: (handler) => {
    const listener = (_event: unknown, status: ApiKeyStatus) => handler(status);
    ipcRenderer.on('granola:api-key-changed', listener);
    return () => ipcRenderer.removeListener('granola:api-key-changed', listener);
  },
  onMcpChanged: (handler) => {
    const listener = (_event: unknown, servers: McpServerStatus[]) => handler(servers);
    ipcRenderer.on('granola:mcp-changed', listener);
    return () => ipcRenderer.removeListener('granola:mcp-changed', listener);
  },
  onOrbUpdate: (handler) => {
    const listener = (_event: unknown, payload: OrbUpdatePayload) => handler(payload);
    ipcRenderer.on('granola:orb-update', listener);
    return () => ipcRenderer.removeListener('granola:orb-update', listener);
  },
  onConfirmation: (handler) => {
    const listener = (_event: unknown, request: ConfirmationRequest) => handler(request);
    ipcRenderer.on('granola:confirmation', listener);
    return () => ipcRenderer.removeListener('granola:confirmation', listener);
  },
  onTimerDone: (handler) => {
    const listener = (_event: unknown, payload: { id: string; label: string; durationSeconds: number }) =>
      handler(payload);
    ipcRenderer.on('granola:timer-done', listener);
    return () => ipcRenderer.removeListener('granola:timer-done', listener);
  },
  decide: (confirmationId, decision) => ipcRenderer.invoke('granola:decide', { confirmationId, decision }),
  checkForUpdates: () => ipcRenderer.invoke('granola:check-for-updates'),
  installOrOpenUpdate: () => ipcRenderer.invoke('granola:install-or-open-update'),
  onUpdateStatus: (handler) => {
    const listener = (_event: unknown, status: UpdateStatus) => handler(status);
    ipcRenderer.on('granola:update-status', listener);
    return () => ipcRenderer.removeListener('granola:update-status', listener);
  },
  getChatState: () => ipcRenderer.invoke('granola:chat-get-state'),
  sendChatPrompt: (input) => ipcRenderer.invoke('granola:send-chat-prompt', input),
  stopChatStream: () => ipcRenderer.invoke('granola:stop-chat-stream'),
  cancelChatTask: (entryId) => ipcRenderer.invoke('granola:cancel-chat-task', entryId),
  deleteChatEntry: (entryId) => ipcRenderer.invoke('granola:delete-chat-entry', entryId),
  insertContextDivider: () => ipcRenderer.invoke('granola:insert-context-divider'),
  captureScreenAttachment: () => ipcRenderer.invoke('granola:capture-screen'),
  pickImageAttachments: () => ipcRenderer.invoke('granola:pick-images'),
  openChatWindow: (draft) => ipcRenderer.send('granola:open-chat-window', draft),
  hideChatWindow: () => ipcRenderer.send('granola:hide-chat-window'),
  hideComposerWindow: () => ipcRenderer.send('granola:hide-composer-window'),
  resizeComposerWindow: (height, hasMessages) =>
    ipcRenderer.send('granola:resize-composer-window', { height, hasMessages }),
  setOverlayMousePassthrough: (ignore) =>
    ipcRenderer.send('granola:set-overlay-mouse-passthrough', ignore),
  appendVoiceTurn: (source, text) => ipcRenderer.send('granola:append-voice-turn', { source, text }),
  toggleTalk: () => ipcRenderer.send('granola:toggle-talk-req'),
  endCall: () => ipcRenderer.send('granola:end-call-req'),
  toggleMute: () => ipcRenderer.send('granola:toggle-mute-req'),
  openSettings: (tab) => ipcRenderer.send('granola:open-settings-req', tab),
  apiFetch: (path, init) => ipcRenderer.invoke('granola:api-fetch', { path, init }),
  signInCloud: (provider) => ipcRenderer.invoke('granola:sign-in-cloud', provider),
  signOutCloud: () => ipcRenderer.invoke('granola:sign-out-cloud'),
  onChatUpdated: (handler) => {
    const listener = (_event: unknown, state: ChatStateSnapshot) => handler(state);
    ipcRenderer.on('granola:chat-updated', listener);
    return () => ipcRenderer.removeListener('granola:chat-updated', listener);
  },
  onComposerFocus: (handler) => {
    const listener = (_event: unknown, opts?: { expandHistory?: boolean }) => handler(opts);
    ipcRenderer.on('granola:composer-focus', listener);
    return () => ipcRenderer.removeListener('granola:composer-focus', listener);
  },
  onChatDraft: (handler) => {
    const listener = (_event: unknown, draft: ComposerDraftTransfer) => handler(draft);
    ipcRenderer.on('granola:chat-draft', listener);
    return () => ipcRenderer.removeListener('granola:chat-draft', listener);
  },
};

contextBridge.exposeInMainWorld('granola', bridge);
