import type {
  ActiveChatTurn,
  BillingSummary,
  ChatFileAttachment,
  ChatLinkAttachment,
  InputRequestView,
  McpConnectRequestView,
  ReplyTo,
  TaskArtifactSummary,
  TaskPauseKind,
  TaskStep,
  TaskUpdateItem,
  TaskUsage,
  VoiceProfileSummary,
} from '@eevee/shared';

export type { ActiveChatTurn, BillingSummary, ChatFileAttachment, ChatLinkAttachment, InputRequestView, McpConnectRequestView, VoiceProfileSummary };

export interface SessionUser {
  id?: string;
  email: string;
  name: string;
  image?: string | null;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface ChatImageAttachment {
  id: string;
  title: string;
  mimeType?: string;
  url?: string;
  taskId?: string;
  artifactId?: string;
  /** An image a person sent, stored at `/v1/chat/attachments/:id`. */
  attachmentId?: string;
}

export interface SyncedChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'call';
  text: string;
  source?: 'text' | 'voice' | 'proactive';
  error?: string;
  meta?: {
    mcpRequest?: McpConnectRequestView;
    images?: ChatImageAttachment[];
    files?: ChatFileAttachment[];
    links?: ChatLinkAttachment[];
    replyTo?: ReplyTo;
  };
  at: number;
}

export interface CloudTask {
  id: string;
  title?: string | null;
  description: string;
  status: string;
  target: 'cloud' | 'computer' | 'boat';
  model?: string | null;
  result?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
  steps?: TaskStep[];
  toolsUsed?: string[];
  artifacts?: TaskArtifactSummary[];
  pauseKind?: TaskPauseKind | null;
  pauseMessage?: string | null;
  updates?: TaskUpdateItem[];
  inputs?: InputRequestView[];
  durationMs?: number | null;
  usage?: TaskUsage | null;
  createdAt: number;
  startedAt?: number | null;
  updatedAt?: number | null;
  finishedAt?: number | null;
}

export type McpAuthMode = 'auto' | 'oauth' | 'token' | 'none';

export interface McpConnection {
  id: string;
  name: string;
  url: string;
  authMode: McpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  enabled: boolean;
  state: 'disconnected' | 'connected' | 'auth_required' | 'authorizing' | 'error';
  error?: string;
  tools: { name: string; description: string; enabled: boolean }[];
  disabledTools: string[];
  oauthStatus: { authenticated: boolean };
  secretConfigured: boolean;
}

export interface Bootstrap {
  user: SessionUser;
  messages: SyncedChatMessage[];
  hasMoreMessages: boolean;
  activeTurn?: ActiveChatTurn | null;
  tasks: CloudTask[];
  inputs: InputRequestView[];
  mcpConnections?: McpConnection[];
  billing?: BillingSummary | null;
}

export interface AccountSettings {
  model: 'gemini-live-duplex-1' | 'gemini-live-1' | 'gpt-live-1.2' | 'gpt-live-1' | 'gpt-realtime';
  voice: string;
  thinkingLevel: 'low' | 'medium' | 'high';
  idleTimeoutMs: number;
  chatEngine?: 'auto' | 'chatgpt' | 'gemini';
  taskEngine?: 'auto' | 'eevee' | 'claude' | 'codex' | 'agy';
}

export interface DeviceSettings {
  soundEffects: boolean;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: { id: string; label: string }[];
  audioAlias?: string;
  tvIp?: string;
  tvMac?: string;
  tvPaired?: boolean;
}

export interface Computer {
  id: string;
  name: string;
  platform?: string;
  capabilities?: string[];
  lastSeenAt: number;
  kind?: 'computer' | 'tv';
  settings?: DeviceSettings;
}

export interface SettingsOverview {
  settings: AccountSettings;
  antigravity: {
    connected: boolean;
    state?: string;
    url?: string;
    error?: string;
    models?: { model: string; name?: string }[];
  } | null;
  chatgpt: { connected: boolean; email?: string } | null;
  codex: {
    connected: boolean;
    state?: string;
    verificationUrl?: string;
    userCode?: string;
    error?: string;
  } | null;
  claude: { connected: boolean } | null;
  onePassword: {
    connected: boolean;
    oauthConfigured: boolean;
    mode: 'agentic_autofill' | 'service_account' | null;
  } | null;
  secrets: { name: string }[];
  computers: Computer[];
  autoWakeConfigured?: boolean;
  voiceProfile: VoiceProfileSummary | null;
  billing?: BillingSummary | null;
}

export type VaultKind = 'login' | 'card' | 'secret' | 'note';

export interface VaultItem {
  id: string;
  name: string;
  title: string;
  kind: VaultKind;
  url: string | null;
  fields: { key: string; label: string; kind: 'text' | 'secret'; optional?: boolean }[];
  updatedAt: number;
  lastUsedAt: number | null;
}
