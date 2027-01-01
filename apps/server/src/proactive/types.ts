/**
 * Provider-agnostic, MCP-agnostic contracts for Eevee's proactive watcher.
 *
 * Nothing in this module assumes a specific LLM provider (Gemini, OpenAI,
 * Anthropic, etc.) or a specific MCP service (Gmail, Calendar, Linear, GitHub,
 * custom). Providers plug in via `ProactiveModelAdapter`.
 */

export type ProactiveUrgency = 'critical' | 'timely' | 'fyi';
export type ProactiveEffort = 'low' | 'medium';
export type ProactiveAlertStatus = 'sent' | 'dismissed' | 'snoozed' | 'resolved';

export interface ProactiveSettings {
  enabled: boolean;
  maxDailyAlerts: number;
  quietHoursStart: number; // 0..23 local hour; -1 disables quiet hours
  quietHoursEnd: number; // 0..23 local hour; -1 disables quiet hours
  pollIntervalMinutes: number; // 5..120
  disabledConnectionIds: string[];
}

export const DEFAULT_PROACTIVE_SETTINGS: ProactiveSettings = {
  enabled: true,
  maxDailyAlerts: 20,
  quietHoursStart: -1,
  quietHoursEnd: -1,
  pollIntervalMinutes: 15,
  disabledConnectionIds: [],
};

export interface ProactiveModelToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProactiveModelAdapter {
  /** Human-readable provider/model identifier for logs and status UI. */
  readonly id: string;
  /**
   * Canonical Stage 0 decision engine (`gemini-decision-2`, $0.10/1M input, $0 output)
   * that evaluates overall worthiness AND scores each individual MCP delta in a single
   * forward pass, filtering out routine noise before any generative model runs.
   * Returns `null` on error/unsupported so callers fail open to Stage 1.
   */
  shouldNotify?(input: {
    prompt: string;
    deltas?: ReadonlyArray<{ index: number; summary: string }>;
  }): Promise<{
    notify: boolean;
    probability: number;
    confidence?: number;
    /** Indices of deltas that scored above threshold when `deltas` were supplied. */
    keepDeltaIndices?: number[];
    /** Per-delta structured classification from the same Decision 2 pass, skipping Stage 1 triage. */
    deltas?: Array<{
      index: number;
      notify: boolean;
      probability: number;
      urgency?: ProactiveUrgency;
      category?: string;
    }>;
  } | null>;
  /** Structured JSON call (used for one-time MCP source planning & cheap Stage 1 triage). */
  generateJson<T>(input: {
    systemInstruction: string;
    prompt: string;
    effort: ProactiveEffort;
    maxOutputTokens?: number;
    temperature?: number;
    /** What the call is for. Triage and titles run on the light model first. */
    feature: 'proactive_plan' | 'proactive_triage' | 'task_title';
  }): Promise<T | null>;
  /** Optional provider-backed web search used for price/availability/status check-ins. */
  webSearch?(query: string): Promise<Record<string, unknown>>;
  /** Read-only tool-calling verification & message drafting (Stage 2). */
  runWithTools(input: {
    systemInstruction: string;
    prompt: string;
    tools: ProactiveModelToolDecl[];
    executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
    effort: ProactiveEffort;
    maxRounds?: number;
    timeoutMs?: number;
    /** Stops starting new tool rounds after this many ms so the model answers from what it already found instead of timing out. */
    answerByMs?: number;
    /** Runs on the light model, to gather the results that `judgeWatch` reads. */
    light?: boolean;
  }): Promise<{
    ok: boolean;
    text: string;
    suppressed: boolean;
    toolCallsUsed: number;
    error?: string;
  }>;
  /**
   * Judges raw tool results against what a watch waits for: how likely it happened, and how likely
   * the check looked in the right place. Null when the check fails.
   */
  judgeWatch?(input: { watch: string; previous?: string | null; timeContext: string; evidence: string }): Promise<{
    happened: number;
    looked: number;
  } | null>;
  /**
   * Judges raw tool results from a light ambient pulse check: whether anything warrants interrupting
   * the user, and whether the check looked at their real sources. Null when the check fails.
   */
  judgePulse?(input: { window: 'morning' | 'evening'; timeContext: string; evidence: string }): Promise<{
    worthNotifying: number;
    looked: number;
  } | null>;
  /** Optional cumulative token/cost usage across all calls made through this adapter instance. */
  getUsageSummary?(): {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
}

export interface ProactivePlannedCall {
  toolName: string;
  args: Record<string, unknown>;
  description: string;
}

export interface ProactiveSourcePlan {
  connectionId: string;
  serverName: string;
  toolsHash: string;
  enabled: boolean;
  calls: ProactivePlannedCall[];
  failureCount: number;
  backoffUntil: number | null;
  updatedAt: number;
}

export interface ProactiveSourceCursor {
  sourceKey: string;
  lastHash: string | null;
  lastPolledAt: number;
}

export interface ProactiveItemDelta {
  sourceKey: string;
  connectionId: string;
  serverName: string;
  toolName: string;
  fingerprint: string;
  snippet: string;
}

export interface ProactiveCandidate {
  fingerprint: string;
  urgency: ProactiveUrgency;
  category: string;
  title: string;
  summary: string;
  sourceHints: string[];
  dueAt: number | null;
  watchId?: string | null;
}

export interface ProactiveTriageDecision {
  decision: 'silent' | 'notify';
  candidates: ProactiveCandidate[];
}

export interface ProactiveWatchRecord {
  id: string;
  kind: string;
  title: string;
  details: string;
  /** Optional trigger condition (e.g. "Alex replies to the Q4 thread", "rain >= 40% before 6pm"). */
  condition?: string | null;
  dueAt: number;
  sourceRef: string | null;
  /** Optional sub-hour / minute repeat cadence (15..43200 min). Takes precedence over repeatEveryHours. */
  repeatEveryMinutes?: number | null;
  repeatEveryHours?: number | null;
  expiresAt?: number | null;
  /** Auto-resolve once this watch triggers and notifies the user (defaults to true for conditional/one-shot watches). */
  resolveOnTrigger?: boolean;
  /** When true, run one final check at expiry so Eevee can notify if the condition never happened. */
  notifyOnExpiry?: boolean;
  /** Compact memory of what was last observed so recurring watches detect real status flips. */
  lastObservation?: string | null;
  lastCheckedAt?: number | null;
  state: 'active' | 'nudged' | 'resolved';
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveAlertRecord {
  id: string;
  fingerprint: string;
  category: string;
  urgency: ProactiveUrgency;
  title: string;
  text: string;
  status: ProactiveAlertStatus;
  sentAt: number;
  expiresAt: number | null;
}

export interface ProactiveStorage {
  getSourcePlan(connectionId: string): ProactiveSourcePlan | null;
  saveSourcePlan(plan: ProactiveSourcePlan): void;
  listSourcePlans(): ProactiveSourcePlan[];
  getCursor(sourceKey: string): ProactiveSourceCursor | null;
  saveCursor(cursor: ProactiveSourceCursor): void;
  hasSeenItem(sourceKey: string, fingerprint: string): boolean;
  markItemsSeen(sourceKey: string, fingerprints: string[], now: number): void;
  listActiveWatches(now: number): ProactiveWatchRecord[];
  upsertWatch(watch: ProactiveWatchRecord): void;
  deleteWatch(id: string): boolean;
  markWatchState(id: string, state: ProactiveWatchRecord['state'], now: number): void;
  listRecentAlerts(sinceMs: number, limit?: number): ProactiveAlertRecord[];
  findAlertByFingerprint(fingerprint: string): ProactiveAlertRecord | null;
  saveAlert(alert: ProactiveAlertRecord): void;
  updateAlertStatus(id: string, status: ProactiveAlertStatus): boolean;
  countSentAlertsSince(sinceMs: number, excludeCritical?: boolean): number;
}

export interface ProactiveDeliveryPayload {
  alertId: string;
  text: string;
  urgency: ProactiveUrgency;
  category: string;
  title: string;
  sourceRef?: string | null;
  watchId?: string | null;
  images?: Array<{ id: string; title: string; mimeType: string; attachmentId: string }>;
  files?: Array<{
    id: string;
    title: string;
    mimeType: string;
    sizeBytes?: number;
    taskId: string;
    artifactId: string;
    url?: string;
  }>;
  createdAt: number;
}

export interface ProactiveRunSummary {
  ok: boolean;
  skippedReason?: string;
  modelId?: string;
  checkedSources: number;
  plannedSources: number;
  newDeltas: number;
  dueWatches: number;
  ambientPulse?: 'morning' | 'evening' | null;
  triaged: boolean;
  /** True when Stage 0 decision gate (`gemini-decision-2`) filtered out noise without calling Stage 1. */
  gatedSilent?: boolean;
  candidates: number;
  sent: number;
  alerts: ProactiveAlertRecord[];
  errors: string[];
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
}
