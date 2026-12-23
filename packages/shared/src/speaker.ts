/**
 * Shared speaker recognition types, cosine-similarity matching, dynamic guest
 * clustering, named household speaker learning, two-person side-conversation
 * detection, and deterministic sensitive-tool voice authorization.
 *
 * Pure TypeScript with zero native dependencies so both desktop (`sherpa-onnx-node`),
 * cloud server (D1 voiceprint API + tool gating), and unit tests share one
 * source of truth.
 */

export const SPEAKER_EMBEDDING_MODEL_ID = '3dspeaker-campplus-en-voxceleb-16k';
export const MIN_VOICE_EMBEDDING_DIM = 64;
export const MAX_VOICE_EMBEDDING_DIM = 1024;
export const MAX_VOICE_PROFILE_EMBEDDINGS = 12;
export const MAX_KNOWN_SPEAKERS = 16;
export const MAX_KNOWN_SPEAKER_EMBEDDINGS = 6;
export const REMEMBER_SPEAKER_VOICE_TOOL_NAME = 'remember_speaker_voice';

export type SpeakerRole = 'owner' | 'guest' | 'unknown';
export type ToolSensitivityTier = 'open' | 'sensitive';

export interface KnownSpeaker {
  id: string;
  label: string;
  embeddings: number[][];
  updatedAt: number;
}

export interface KnownSpeakerSummary {
  id: string;
  label: string;
  sampleCount: number;
  updatedAt: number;
}

export interface VoiceProfile {
  label: string;
  modelId: string;
  dim: number;
  embeddings: number[][];
  requireVoiceAuth: boolean;
  knownSpeakers?: KnownSpeaker[];
  updatedAt: number;
}

export interface VoiceProfileSummary {
  enrolled: boolean;
  label: string;
  modelId: string;
  sampleCount: number;
  requireVoiceAuth: boolean;
  knownSpeakers: KnownSpeakerSummary[];
  updatedAt: number | null;
}

export interface SpeakerObservation {
  at: number;
  speakerId: string;
  label: string;
  role: SpeakerRole;
  similarity: number;
  ownerSimilarity: number;
  bestOtherSimilarity: number;
  voicedMs: number;
}

export interface SpeakerConversationState {
  enrolled: boolean;
  ownerLabel: string;
  requireVoiceAuth: boolean;
  activeSpeakerId: string;
  activeSpeakerLabel: string;
  activeSpeakerRole: SpeakerRole;
  activeConfidence: number;
  distinctSpeakersSeen: number;
  multiSpeakerRoom: boolean;
  sideConversationLikely: boolean;
  lastOwnerVerifiedAt: number | null;
}

export interface ToolSensitivityClassification {
  tier: ToolSensitivityTier;
  isFinancialOrIrreversible: boolean;
  reason: string;
}

export interface SpeakerAuthorizationResult {
  allowed: boolean;
  tier: ToolSensitivityTier;
  isFinancialOrIrreversible: boolean;
  reason:
    | 'open_tool'
    | 'not_enrolled'
    | 'protection_disabled'
    | 'owner_verified'
    | 'guest_speaker'
    | 'low_margin'
    | 'low_confidence'
    | 'insufficient_audio';
  speakerRole: SpeakerRole;
  speakerLabel: string;
  confidence: number;
  voicedMs: number;
}

export interface SpeakerTrackerOptions {
  /** Minimum cosine similarity to identify the enrolled owner in normal conversation. Default 0.54. */
  ownerIdentifyThreshold?: number;
  /** Strict minimum cosine similarity required to authorize sensitive tools. Default 0.62. */
  ownerVerifyThreshold?: number;
  /** High-confidence cosine similarity allowing slightly shorter verification utterances. Default 0.72. */
  ownerHighConfidenceThreshold?: number;
  /** Required separation margin (`ownerSim - bestOtherSim`) when another voice is known. Default 0.08. */
  ownerVerifyMargin?: number;
  /** Minimum similarity below which an utterance is clustered as a distinct guest (avoids borderline flips). Default 0.48. */
  guestSeparationCeiling?: number;
  /** Cosine similarity threshold to match a known household speaker or merge guest clusters. Default 0.56. */
  guestMatchThreshold?: number;
  /** Minimum clean voiced speech (ms) before switching the active speaker. Default 800. */
  minSwitchVoicedMs?: number;
  /** Minimum clean voiced speech (ms) required for strict sensitive-tool verification. Default 1000. */
  minVerifyVoicedMs?: number;
  /** Lookback window (ms) for checking which speaker triggered a tool call. Default 9500. */
  verifyWindowMs?: number;
  /** Rolling window (ms) for detecting two-person back-and-forth side conversations. Default 18000. */
  sideConversationWindowMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

export interface ObserveEmbeddingInput {
  embedding: ArrayLike<number>;
  voicedMs: number;
  at?: number;
  /** True when scored from wake-word / pre-connect startup audio before turn 1. */
  isPreConnect?: boolean;
}

export interface ObserveEmbeddingResult {
  observation: SpeakerObservation;
  state: SpeakerConversationState;
  speakerChanged: boolean;
  /** Concise `[Voice context: ...]` note to inject via `session.thinking.append`, or null if no change. */
  contextHint: string | null;
  /**
   * Optional high-confidence diverse owner embedding captured in a clean solo
   * room, ready for passive multi-mic adaptation (never emitted if any guest
   * was seen in the session).
   */
  adaptiveOwnerEmbedding: number[] | null;
}

export const REMEMBER_SPEAKER_VOICE_TOOL = {
  type: 'function' as const,
  name: REMEMBER_SPEAKER_VOICE_TOOL_NAME,
  description:
    'Save the currently speaking non-owner person under their name (e.g. when someone says "this is Sofia" or "I am Alex") so Eevee recognizes them by name on this and future calls. Never grants owner/purchase permissions.',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Short first name or nickname of the person currently speaking (e.g. "Sofia", "Alex").',
      },
    },
    required: ['name'],
  },
};

export function l2Normalize(vec: ArrayLike<number>): number[] {
  const len = vec.length;
  if (len === 0) return [];
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = Number(vec[i]);
    if (Number.isFinite(v)) sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Array<number>(len);
  if (norm <= 1e-12) {
    out.fill(0);
    return out;
  }
  for (let i = 0; i < len; i++) {
    const v = Number(vec[i]);
    out[i] = Number.isFinite(v) ? v / norm : 0;
  }
  return out;
}

export function speakerCosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = Number(a[i]);
    const bv = Number(b[i]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) continue;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  if (denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

/**
 * Scores a candidate embedding against 1..N enrolled reference embeddings.
 * Blending max + top-2 average lets a user enroll multiple mics (e.g. MacBook
 * + AirPods) without diluting single-mic accuracy.
 */
export function scoreAgainstEmbeddings(
  embedding: ArrayLike<number>,
  references: ReadonlyArray<ReadonlyArray<number>>,
): number {
  if (references.length === 0) return 0;
  let top1 = -1;
  let top2 = -1;
  for (const ref of references) {
    const sim = speakerCosineSimilarity(embedding, ref);
    if (sim > top1) {
      top2 = top1;
      top1 = sim;
    } else if (sim > top2) {
      top2 = sim;
    }
  }
  if (top1 <= 0) return Math.max(0, top1);
  if (top2 > 0) {
    return 0.65 * top1 + 0.35 * top2;
  }
  return top1;
}

export function validateVoiceEmbeddings(
  raw: unknown,
  expectedDim?: number,
  maxSamples = MAX_VOICE_PROFILE_EMBEDDINGS,
): { ok: true; dim: number; embeddings: number[][] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'At least one voice embedding sample is required.' };
  }
  if (raw.length > maxSamples) {
    return {
      ok: false,
      error: `At most ${maxSamples} voice samples can be stored.`,
    };
  }
  let dim = expectedDim ?? 0;
  const normalized: number[][] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry)) {
      return { ok: false, error: 'Each voice embedding must be a numeric array.' };
    }
    if (dim === 0) dim = entry.length;
    if (entry.length !== dim) {
      return { ok: false, error: 'All voice embeddings must have the same dimension.' };
    }
    if (dim < MIN_VOICE_EMBEDDING_DIM || dim > MAX_VOICE_EMBEDDING_DIM) {
      return {
        ok: false,
        error: `Voice embedding dimension ${dim} is outside supported bounds (${MIN_VOICE_EMBEDDING_DIM}-${MAX_VOICE_EMBEDDING_DIM}).`,
      };
    }
    let sumSq = 0;
    for (let i = 0; i < entry.length; i++) {
      const v = entry[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return { ok: false, error: 'Voice embeddings must contain only finite numbers.' };
      }
      sumSq += v * v;
    }
    if (sumSq <= 1e-8) {
      return { ok: false, error: 'Voice embedding vector cannot be all zeros.' };
    }
    normalized.push(l2Normalize(entry));
  }
  return { ok: true, dim, embeddings: normalized };
}

export function normalizeKnownSpeakers(raw: unknown, expectedDim?: number): KnownSpeaker[] {
  if (!Array.isArray(raw)) return [];
  const out: KnownSpeaker[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<KnownSpeaker>;
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 48) : '';
    if (!label) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 64)
        : `member_${label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    if (seenIds.has(id)) continue;
    const valid = validateVoiceEmbeddings(obj.embeddings, expectedDim, MAX_KNOWN_SPEAKER_EMBEDDINGS);
    if (!valid.ok) continue;
    seenIds.add(id);
    out.push({
      id,
      label,
      embeddings: valid.embeddings,
      updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
    });
    if (out.length >= MAX_KNOWN_SPEAKERS) break;
  }
  return out;
}

export function summarizeVoiceProfile(profile: VoiceProfile | null | undefined): VoiceProfileSummary {
  if (!profile || profile.embeddings.length === 0) {
    return {
      enrolled: false,
      label: '',
      modelId: SPEAKER_EMBEDDING_MODEL_ID,
      sampleCount: 0,
      requireVoiceAuth: true,
      knownSpeakers: [],
      updatedAt: null,
    };
  }
  const knownSpeakers: KnownSpeakerSummary[] = (profile.knownSpeakers ?? []).map((s) => ({
    id: s.id,
    label: s.label,
    sampleCount: s.embeddings.length,
    updatedAt: s.updatedAt,
  }));
  return {
    enrolled: true,
    label: profile.label,
    modelId: profile.modelId,
    sampleCount: profile.embeddings.length,
    requireVoiceAuth: profile.requireVoiceAuth,
    knownSpeakers,
    updatedAt: profile.updatedAt,
  };
}

const OPEN_TOOL_NAMES = new Set<string>([
  'end_call',
  'web_search',
  'google_search',
  'set_timer',
  'list_timers',
  'cancel_timer',
  'find_places',
  'get_travel_time',
  'tv_control',
  'media_control',
  'home_control',
  'play_music',
  REMEMBER_SPEAKER_VOICE_TOOL_NAME,
]);

const OPEN_QUALIFIED_SUFFIX_RE =
  /(?:^|_)(?:tv_control|media_control|home_control|play_music|web_search|weather|get_weather|forecast)$/i;

const FINANCIAL_OR_IRREVERSIBLE_RE =
  /\b(?:buy|purchase|order|checkout|check out|pay|payment|charge|transfer|wire|venmo|zelle|paypal|stripe|amazon|instacart|doordash|ubereats|uber eats|book|booking|reserve|reservation|subscribe|cancel subscription|delete|remove|erase|send email|send message|reply to|text |compra|comprar|cómprame|comprame|pedir|pide|pagar|paga|transferir|transfiere|reservar|reserva|eliminar|borrar|enviar correo|enviar mensaje)\b/i;

/**
 * Classifies whether a live voice tool call is safe for anyone in the room
 * (`open`) or must be restricted to the verified owner (`sensitive`).
 *
 * Security posture: explicit allowlist for open everyday tools (timers, places,
 * web search, TV/music/lights, end_call, guest voice naming); everything that
 * can spend money, access private data, control the computer, or act externally
 * defaults to `sensitive`.
 */
export function classifyToolSensitivity(
  toolName: string,
  args?: Record<string, unknown>,
): ToolSensitivityClassification {
  const normalized = toolName.trim();
  if (OPEN_TOOL_NAMES.has(normalized) || OPEN_QUALIFIED_SUFFIX_RE.test(normalized)) {
    return { tier: 'open', isFinancialOrIrreversible: false, reason: 'open_utility_tool' };
  }

  const argText =
    args && typeof args === 'object'
      ? Object.values(args)
          .filter((v): v is string => typeof v === 'string')
          .join(' ')
      : '';
  const combined = `${normalized} ${argText}`;
  const isFinancialOrIrreversible = FINANCIAL_OR_IRREVERSIBLE_RE.test(combined);

  if (normalized === 'delegate_task') {
    return {
      tier: 'sensitive',
      isFinancialOrIrreversible,
      reason: isFinancialOrIrreversible ? 'delegated_purchase_or_external_action' : 'delegated_autonomous_task',
    };
  }

  return {
    tier: 'sensitive',
    isFinancialOrIrreversible,
    reason: isFinancialOrIrreversible ? 'sensitive_irreversible_tool' : 'private_account_or_mcp_tool',
  };
}

const DIRECT_ADDRESS_EEVEE_RE =
  /(?:^|[\s,¡!¿?.;:])(?:hey\s+|hi\s+|ok(?:ay)?\s+|oye\s+|hola\s+|ey\s+|oh\s+)?(?:eevee|evie|evee|granola)(?=$|[\s,!.?.;:])/i;

const READDRESS_AFTER_SIGNOFF_RE =
  /(?:^|[\s,¡!¿?.;:])(?:eevee|evie|evee|granola|wait|hold on|actually|one more thing|oh wait|sorry wait|espera|esp[eé]rate|otra cosa|un momento|un segundo|oye)(?=$|[\s,!.?.;:])/i;

/** True when a transcript explicitly addresses Eevee by name. */
export function detectDirectAddressToEevee(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return DIRECT_ADDRESS_EEVEE_RE.test(trimmed);
}

/**
 * True when new speech arriving during a pending post-"thanks" auto-close is
 * explicitly calling Eevee back (e.g. "wait, one more thing", "oh Eevee").
 * Ordinary human-to-human conversation after "thanks" returns false so Eevee
 * finishes hanging up instead of jumping into their chat.
 */
export function detectReaddressEevee(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return READDRESS_AFTER_SIGNOFF_RE.test(trimmed);
}

interface GuestCluster {
  id: string;
  label: string;
  centroid: number[];
  sampleCount: number;
  totalVoicedMs: number;
  lastSeenAt: number;
  persistedMemberId?: string;
}

const MAX_GUEST_CLUSTERS = 6;
const MAX_LEDGER_AGE_MS = 35_000;

/**
 * Real-time in-call speaker tracker:
 * - Verifies the enrolled owner against 1..N reference embeddings with margin checks
 * - Recognizes dynamically learned named household speakers (`Sofia`, `Alex`, ...)
 * - Clusters unknown guests in the room as `Guest 1`, `Guest 2`, ...
 * - Detects two-person side conversations so Eevee steps back cleanly
 * - Deterministically authorizes or blocks sensitive tool calls in code
 */
export class SpeakerTracker {
  private readonly ownerIdentifyThreshold: number;
  private readonly ownerVerifyThreshold: number;
  private readonly ownerHighConfidenceThreshold: number;
  private readonly ownerVerifyMargin: number;
  private readonly guestSeparationCeiling: number;
  private readonly guestMatchThreshold: number;
  private readonly minSwitchVoicedMs: number;
  private readonly minVerifyVoicedMs: number;
  private readonly verifyWindowMs: number;
  private readonly sideConversationWindowMs: number;
  private readonly clock: () => number;

  private ownerProfile: VoiceProfile | null = null;
  private knownSpeakers: KnownSpeaker[] = [];
  private requireVoiceAuth = true;

  private guests: GuestCluster[] = [];
  private observations: SpeakerObservation[] = [];
  private activeSpeakerId = 'unknown';
  private activeSpeakerLabel = 'Unknown';
  private activeSpeakerRole: SpeakerRole = 'unknown';
  private activeConfidence = 0;
  private lastOwnerVerifiedAt: number | null = null;
  private lastModelSpokeAt = 0;
  private lastDirectAddressAt = 0;
  private sideConversationLikely = false;
  private lastContextHintKey = '';
  private lastContextHintAt = 0;
  private signOffSpeakerId: string | null = null;
  private anyGuestSeenInSession = false;
  private adaptedOwnerCountInSession = 0;

  constructor(options: SpeakerTrackerOptions = {}) {
    this.ownerIdentifyThreshold = options.ownerIdentifyThreshold ?? 0.54;
    this.ownerVerifyThreshold = options.ownerVerifyThreshold ?? 0.62;
    this.ownerHighConfidenceThreshold = options.ownerHighConfidenceThreshold ?? 0.72;
    this.ownerVerifyMargin = options.ownerVerifyMargin ?? 0.08;
    this.guestSeparationCeiling = options.guestSeparationCeiling ?? 0.48;
    this.guestMatchThreshold = options.guestMatchThreshold ?? 0.56;
    this.minSwitchVoicedMs = options.minSwitchVoicedMs ?? 800;
    this.minVerifyVoicedMs = options.minVerifyVoicedMs ?? 1000;
    this.verifyWindowMs = options.verifyWindowMs ?? 9500;
    this.sideConversationWindowMs = options.sideConversationWindowMs ?? 18_000;
    this.clock = options.now ?? (() => Date.now());
  }

  setOwnerProfile(profile: VoiceProfile | null, requireVoiceAuthOverride?: boolean): void {
    if (!profile || profile.embeddings.length === 0) {
      this.ownerProfile = null;
      this.knownSpeakers = [];
      this.requireVoiceAuth = false;
      return;
    }
    this.ownerProfile = {
      ...profile,
      label: profile.label.trim() || 'Owner',
      embeddings: profile.embeddings.map((v) => l2Normalize(v)),
      knownSpeakers: normalizeKnownSpeakers(profile.knownSpeakers, profile.dim),
    };
    this.knownSpeakers = this.ownerProfile.knownSpeakers ?? [];
    this.requireVoiceAuth = requireVoiceAuthOverride ?? profile.requireVoiceAuth;
  }

  getOwnerProfile(): VoiceProfile | null {
    return this.ownerProfile;
  }

  resetSession(): void {
    this.guests = [];
    this.observations = [];
    this.activeSpeakerId = 'unknown';
    this.activeSpeakerLabel = 'Unknown';
    this.activeSpeakerRole = 'unknown';
    this.activeConfidence = 0;
    this.lastOwnerVerifiedAt = null;
    this.lastModelSpokeAt = 0;
    this.lastDirectAddressAt = 0;
    this.sideConversationLikely = false;
    this.lastContextHintKey = '';
    this.lastContextHintAt = 0;
    this.signOffSpeakerId = null;
    this.anyGuestSeenInSession = false;
    this.adaptedOwnerCountInSession = 0;
  }

  noteModelSpoke(at = this.clock()): void {
    this.lastModelSpokeAt = at;
    this.sideConversationLikely = false;
  }

  noteSignOffStarted(): void {
    this.signOffSpeakerId = this.activeSpeakerId;
  }

  clearSignOff(): void {
    this.signOffSpeakerId = null;
  }

  noteUserTranscript(text: string, at = this.clock()): void {
    if (detectDirectAddressToEevee(text)) {
      this.lastDirectAddressAt = at;
      this.sideConversationLikely = false;
    }
  }

  getState(): SpeakerConversationState {
    const distinctIds = new Set<string>();
    for (const obs of this.observations) {
      if (obs.speakerId !== 'unknown') distinctIds.add(obs.speakerId);
    }
    const distinctSpeakersSeen = distinctIds.size;
    return {
      enrolled: this.ownerProfile !== null,
      ownerLabel: this.ownerProfile?.label ?? 'Owner',
      requireVoiceAuth: this.ownerProfile !== null && this.requireVoiceAuth,
      activeSpeakerId: this.activeSpeakerId,
      activeSpeakerLabel: this.activeSpeakerLabel,
      activeSpeakerRole: this.activeSpeakerRole,
      activeConfidence: this.activeConfidence,
      distinctSpeakersSeen,
      multiSpeakerRoom: distinctSpeakersSeen >= 2,
      sideConversationLikely: this.sideConversationLikely,
      lastOwnerVerifiedAt: this.lastOwnerVerifiedAt,
    };
  }

  /**
   * Dynamically names the currently speaking (or most recently speaking) guest
   * cluster so Eevee remembers them on this and future calls.
   *
   * Security invariant: NEVER modifies or impersonates the owner voiceprint,
   * and refuses if the owner is currently speaking or if the requested name
   * collides with the owner's label.
   */
  nameRecentGuest(
    rawName: string,
    at = this.clock(),
  ): { ok: true; speaker: KnownSpeaker; isNew: boolean } | { ok: false; error: string } {
    const cleanName = rawName.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!cleanName) {
      return { ok: false, error: 'A speaker name is required.' };
    }
    if (this.ownerProfile && cleanName.toLowerCase() === this.ownerProfile.label.toLowerCase()) {
      return {
        ok: false,
        error: `${this.ownerProfile.label}'s owner voiceprint can only be updated from Settings.`,
      };
    }

    // Find the most recent guest cluster spoken in the last 15 seconds.
    const cutoff = at - 15_000;
    const recentGuests = this.guests
      .filter((g) => g.lastSeenAt >= cutoff && g.totalVoicedMs >= 900)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    const target = recentGuests[0];
    if (!target) {
      return {
        ok: false,
        error: 'No recent guest voice detected yet. Have them say a short sentence first.',
      };
    }

    // Double-check that the guest centroid is not suspiciously close to the owner.
    if (this.ownerProfile) {
      const simToOwner = scoreAgainstEmbeddings(target.centroid, this.ownerProfile.embeddings);
      if (simToOwner >= this.ownerIdentifyThreshold) {
        return {
          ok: false,
          error: `That voice sounds like ${this.ownerProfile.label}. Only non-owner voices can be saved during calls.`,
        };
      }
    }

    const existingIdx = this.knownSpeakers.findIndex(
      (s) => s.label.toLowerCase() === cleanName.toLowerCase(),
    );
    let saved: KnownSpeaker;
    let isNew = false;

    if (existingIdx >= 0) {
      const existing = this.knownSpeakers[existingIdx]!;
      const nextEmbeddings = [...existing.embeddings, target.centroid].slice(-MAX_KNOWN_SPEAKER_EMBEDDINGS);
      saved = {
        ...existing,
        label: cleanName,
        embeddings: nextEmbeddings,
        updatedAt: at,
      };
      this.knownSpeakers[existingIdx] = saved;
    } else {
      isNew = true;
      const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'guest';
      saved = {
        id: `member_${slug}_${Math.abs(at % 10000)}`,
        label: cleanName,
        embeddings: [target.centroid],
        updatedAt: at,
      };
      this.knownSpeakers = [...this.knownSpeakers, saved].slice(-MAX_KNOWN_SPEAKERS);
    }

    if (this.ownerProfile) {
      this.ownerProfile = {
        ...this.ownerProfile,
        knownSpeakers: this.knownSpeakers,
        updatedAt: at,
      };
    }

    target.label = saved.label;
    target.persistedMemberId = saved.id;
    if (this.activeSpeakerId === target.id) {
      this.activeSpeakerId = saved.id;
      this.activeSpeakerLabel = saved.label;
    }
    return { ok: true, speaker: saved, isNew };
  }

  /**
   * Decides whether new incoming speech during a pending `sign_off` auto-close
   * should keep the call open. Returns false if another speaker started talking
   * or if the speech isn't explicitly re-addressing Eevee.
   */
  shouldCancelAutoCloseOnSpeech(transcriptText?: string): boolean {
    if (
      this.signOffSpeakerId !== null &&
      this.signOffSpeakerId !== 'unknown' &&
      this.activeSpeakerId !== 'unknown' &&
      this.activeSpeakerId !== this.signOffSpeakerId
    ) {
      return Boolean(transcriptText && detectDirectAddressToEevee(transcriptText));
    }
    if (!transcriptText) {
      return false;
    }
    return detectReaddressEevee(transcriptText);
  }

  observeEmbedding(input: ObserveEmbeddingInput): ObserveEmbeddingResult {
    const at = input.at ?? this.clock();
    const voicedMs = Math.max(0, Math.round(input.voicedMs));
    const vec = l2Normalize(input.embedding);
    this.pruneOldObservations(at);

    const ownerSim = this.ownerProfile ? scoreAgainstEmbeddings(vec, this.ownerProfile.embeddings) : 0;

    // Score against persisted named household speakers as well (used both for
    // recognition and for margin-based owner security verification!).
    let bestKnown: KnownSpeaker | undefined;
    let bestKnownSim = 0;
    for (const member of this.knownSpeakers) {
      const sim = scoreAgainstEmbeddings(vec, member.embeddings);
      if (sim > bestKnownSim) {
        bestKnownSim = sim;
        bestKnown = member;
      }
    }

    let bestClusterSim = 0;
    for (const cluster of this.guests) {
      const sim = speakerCosineSimilarity(vec, cluster.centroid);
      if (sim > bestClusterSim) bestClusterSim = sim;
    }
    const bestOtherSim = Math.max(bestKnownSim, bestClusterSim);

    let speakerId = 'unknown';
    let label = 'Unknown';
    let role: SpeakerRole = 'unknown';
    let similarity = ownerSim;
    let adaptiveOwnerEmbedding: number[] | null = null;

    if (this.ownerProfile !== null) {
      const beatsKnownMembers = !bestKnown || ownerSim >= bestKnownSim + 0.03;
      if (ownerSim >= this.ownerIdentifyThreshold && beatsKnownMembers) {
        speakerId = 'owner';
        label = this.ownerProfile.label;
        role = 'owner';
        similarity = ownerSim;

        const hasMargin = bestOtherSim <= 0 || ownerSim - bestOtherSim >= this.ownerVerifyMargin;
        if (
          hasMargin &&
          ((ownerSim >= this.ownerVerifyThreshold && voicedMs >= this.minVerifyVoicedMs) ||
            (ownerSim >= this.ownerHighConfidenceThreshold && voicedMs >= 700))
        ) {
          this.lastOwnerVerifiedAt = at;
        }

        // Safe passive adaptation: only in a clean solo session where no guest
        // has ever spoken, and only when the clip is very clearly the owner
        // (0.78..0.93) so it adds genuine multi-mic / acoustic diversity.
        if (
          !this.anyGuestSeenInSession &&
          this.adaptedOwnerCountInSession < 1 &&
          this.ownerProfile.embeddings.length < MAX_VOICE_PROFILE_EMBEDDINGS - 2 &&
          voicedMs >= 1800 &&
          ownerSim >= 0.78 &&
          ownerSim <= 0.93 &&
          hasMargin
        ) {
          this.adaptedOwnerCountInSession += 1;
          adaptiveOwnerEmbedding = vec;
        }
      } else if (bestKnown && bestKnownSim >= this.guestMatchThreshold && voicedMs >= this.minSwitchVoicedMs) {
        this.anyGuestSeenInSession = true;
        speakerId = bestKnown.id;
        label = bestKnown.label;
        role = 'guest';
        similarity = bestKnownSim;
        this.recordGuestClusterForMember(bestKnown, vec, voicedMs, at);
      } else if (ownerSim < this.guestSeparationCeiling && voicedMs >= this.minSwitchVoicedMs) {
        this.anyGuestSeenInSession = true;
        const guest = this.matchOrCreateGuest(vec, voicedMs, at);
        speakerId = guest.id;
        label = guest.label;
        role = 'guest';
        similarity = guest.similarity;
      }
    } else if (voicedMs >= this.minSwitchVoicedMs) {
      // Even without an enrolled owner voiceprint, cluster speakers dynamically
      // so two-person side-conversation detection works out of the box!
      const guest = this.matchOrCreateGuest(vec, voicedMs, at);
      speakerId = guest.id;
      label = guest.label;
      role = 'guest';
      similarity = guest.similarity;
    }

    const observation: SpeakerObservation = {
      at,
      speakerId,
      label,
      role,
      similarity: Number(similarity.toFixed(3)),
      ownerSimilarity: Number(ownerSim.toFixed(3)),
      bestOtherSimilarity: Number(bestOtherSim.toFixed(3)),
      voicedMs,
    };

    if (voicedMs >= 500) {
      this.observations.push(observation);
    }

    const previousSpeakerId = this.activeSpeakerId;
    let speakerChanged = false;

    const canSwitch =
      speakerId !== 'unknown' &&
      (voicedMs >= this.minSwitchVoicedMs ||
        input.isPreConnect === true ||
        (role === 'owner' && similarity >= this.ownerHighConfidenceThreshold && voicedMs >= 600));

    if (canSwitch) {
      if (speakerId !== this.activeSpeakerId) {
        this.activeSpeakerId = speakerId;
        this.activeSpeakerLabel = label;
        this.activeSpeakerRole = role;
        this.activeConfidence = observation.similarity;
        speakerChanged = true;
      } else {
        this.activeConfidence = Math.max(this.activeConfidence * 0.6, observation.similarity);
      }
    }

    const prevSideConvo = this.sideConversationLikely;
    this.sideConversationLikely = this.computeSideConversationLikely(at);
    const state = this.getState();

    const contextHint = this.buildContextHint({
      at,
      state,
      speakerChanged,
      previousSpeakerId,
      sideConversationBecameLikely: !prevSideConvo && this.sideConversationLikely,
      isPreConnect: input.isPreConnect === true,
    });

    return {
      observation,
      state,
      speakerChanged,
      contextHint,
      adaptiveOwnerEmbedding,
    };
  }

  /**
   * Deterministic authorization gate for tool calls. Runs synchronously in
   * < 0.05 ms using the rolling utterance ledger already populated while the
   * user finished speaking.
   */
  authorizeToolCall(
    toolName: string,
    args?: Record<string, unknown>,
    at = this.clock(),
  ): SpeakerAuthorizationResult {
    this.pruneOldObservations(at);
    const classification = classifyToolSensitivity(toolName, args);

    if (classification.tier === 'open') {
      return {
        allowed: true,
        tier: 'open',
        isFinancialOrIrreversible: false,
        reason: 'open_tool',
        speakerRole: this.activeSpeakerRole,
        speakerLabel: this.activeSpeakerLabel,
        confidence: this.activeConfidence,
        voicedMs: 0,
      };
    }

    if (this.ownerProfile === null) {
      return {
        allowed: true,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'not_enrolled',
        speakerRole: this.activeSpeakerRole,
        speakerLabel: this.activeSpeakerLabel,
        confidence: 0,
        voicedMs: 0,
      };
    }

    if (!this.requireVoiceAuth) {
      return {
        allowed: true,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'protection_disabled',
        speakerRole: this.activeSpeakerRole,
        speakerLabel: this.activeSpeakerLabel,
        confidence: this.activeConfidence,
        voicedMs: 0,
      };
    }

    const cutoff = at - this.verifyWindowMs;
    const recent = this.observations.filter((o) => o.at >= cutoff);
    const decisive = recent.filter((o) => o.voicedMs >= 700);
    const latest = decisive[decisive.length - 1] ?? recent[recent.length - 1];

    if (!latest) {
      return {
        allowed: false,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'insufficient_audio',
        speakerRole: 'unknown',
        speakerLabel: 'Unknown',
        confidence: 0,
        voicedMs: 0,
      };
    }

    // Hard rule: if the latest decisive speaker was a guest, never let them
    // piggyback on an earlier owner utterance from a few seconds ago.
    if (latest.role === 'guest') {
      return {
        allowed: false,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'guest_speaker',
        speakerRole: 'guest',
        speakerLabel: latest.label,
        confidence: latest.similarity,
        voicedMs: latest.voicedMs,
      };
    }

    // Margin check: if another known household/guest speaker scored nearly as
    // close as the owner, reject as ambiguous (`low_margin`).
    if (
      latest.bestOtherSimilarity > 0 &&
      latest.ownerSimilarity - latest.bestOtherSimilarity < this.ownerVerifyMargin
    ) {
      return {
        allowed: false,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'low_margin',
        speakerRole: latest.role,
        speakerLabel: latest.label,
        confidence: latest.ownerSimilarity,
        voicedMs: latest.voicedMs,
      };
    }

    // Check latest utterance directly against strict verification threshold.
    if (
      latest.role === 'owner' &&
      ((latest.similarity >= this.ownerVerifyThreshold && latest.voicedMs >= this.minVerifyVoicedMs) ||
        (latest.similarity >= this.ownerHighConfidenceThreshold && latest.voicedMs >= 700))
    ) {
      return {
        allowed: true,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'owner_verified',
        speakerRole: 'owner',
        speakerLabel: latest.label,
        confidence: latest.similarity,
        voicedMs: latest.voicedMs,
      };
    }

    // Combine contiguous trailing owner segments (with no guest in between)
    // so two natural clauses ("Hey Eevee... buy a USB-C cable") verify cleanly.
    let combinedVoicedMs = 0;
    let weightedSim = 0;
    let minMargin = Infinity;
    for (let i = recent.length - 1; i >= 0; i--) {
      const obs = recent[i]!;
      if (obs.role === 'guest') break;
      if (obs.role === 'owner') {
        combinedVoicedMs += obs.voicedMs;
        weightedSim += obs.similarity * obs.voicedMs;
        if (obs.bestOtherSimilarity > 0) {
          minMargin = Math.min(minMargin, obs.ownerSimilarity - obs.bestOtherSimilarity);
        }
      }
    }
    const meanSim = combinedVoicedMs > 0 ? weightedSim / combinedVoicedMs : latest.similarity;
    if (
      combinedVoicedMs >= 1200 &&
      meanSim >= this.ownerVerifyThreshold &&
      minMargin >= this.ownerVerifyMargin
    ) {
      return {
        allowed: true,
        tier: 'sensitive',
        isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
        reason: 'owner_verified',
        speakerRole: 'owner',
        speakerLabel: this.ownerProfile.label,
        confidence: Number(meanSim.toFixed(3)),
        voicedMs: combinedVoicedMs,
      };
    }

    return {
      allowed: false,
      tier: 'sensitive',
      isFinancialOrIrreversible: classification.isFinancialOrIrreversible,
      reason:
        minMargin < this.ownerVerifyMargin
          ? 'low_margin'
          : combinedVoicedMs < this.minVerifyVoicedMs
            ? 'insufficient_audio'
            : 'low_confidence',
      speakerRole: latest.role,
      speakerLabel: latest.label,
      confidence: Number(meanSim.toFixed(3)),
      voicedMs: Math.max(latest.voicedMs, combinedVoicedMs),
    };
  }

  private recordGuestClusterForMember(
    member: KnownSpeaker,
    vec: number[],
    voicedMs: number,
    at: number,
  ): void {
    const existing = this.guests.find((g) => g.persistedMemberId === member.id);
    if (existing) {
      const weight = Math.min(existing.sampleCount, 6);
      const next = new Array<number>(vec.length);
      for (let i = 0; i < vec.length; i++) {
        next[i] = (existing.centroid[i]! * weight + vec[i]!) / (weight + 1);
      }
      existing.centroid = l2Normalize(next);
      existing.sampleCount += 1;
      existing.totalVoicedMs += voicedMs;
      existing.lastSeenAt = at;
      return;
    }
    if (this.guests.length < MAX_GUEST_CLUSTERS) {
      this.guests.push({
        id: member.id,
        label: member.label,
        centroid: vec,
        sampleCount: 1,
        totalVoicedMs: voicedMs,
        lastSeenAt: at,
        persistedMemberId: member.id,
      });
    }
  }

  private matchOrCreateGuest(
    vec: number[],
    voicedMs: number,
    at: number,
  ): { id: string; label: string; similarity: number } {
    let best: GuestCluster | undefined;
    let bestSim = -1;
    for (const cluster of this.guests) {
      const sim = speakerCosineSimilarity(vec, cluster.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        best = cluster;
      }
    }

    if (best && bestSim >= this.guestMatchThreshold) {
      const weight = Math.min(best.sampleCount, 6);
      const next = new Array<number>(vec.length);
      for (let i = 0; i < vec.length; i++) {
        next[i] = (best.centroid[i]! * weight + vec[i]!) / (weight + 1);
      }
      best.centroid = l2Normalize(next);
      best.sampleCount += 1;
      best.totalVoicedMs += voicedMs;
      best.lastSeenAt = at;
      return { id: best.persistedMemberId ?? best.id, label: best.label, similarity: bestSim };
    }

    if (this.guests.length >= MAX_GUEST_CLUSTERS && best) {
      best.totalVoicedMs += voicedMs;
      best.lastSeenAt = at;
      return { id: best.persistedMemberId ?? best.id, label: best.label, similarity: Math.max(0, bestSim) };
    }

    const index = this.guests.length + 1;
    const label = this.ownerProfile !== null ? `Guest ${index}` : `Speaker ${index}`;
    const id = this.ownerProfile !== null ? `guest_${index}` : `speaker_${index}`;
    const created: GuestCluster = {
      id,
      label,
      centroid: vec,
      sampleCount: 1,
      totalVoicedMs: voicedMs,
      lastSeenAt: at,
    };
    this.guests.push(created);
    return { id: created.id, label: created.label, similarity: 1 };
  }

  private computeSideConversationLikely(at: number): boolean {
    const cutoff = at - this.sideConversationWindowMs;
    const recentKnown = this.observations.filter(
      (o) => o.at >= cutoff && o.speakerId !== 'unknown' && o.voicedMs >= this.minSwitchVoicedMs,
    );
    if (recentKnown.length < 2) return false;

    const floor = Math.max(cutoff, this.lastModelSpokeAt, this.lastDirectAddressAt);
    const sinceFloor = recentKnown.filter((o) => o.at >= floor);
    let switches = 0;
    const speakers = new Set<string>();
    for (let i = 0; i < sinceFloor.length; i++) {
      const curr = sinceFloor[i]!;
      speakers.add(curr.speakerId);
      if (i > 0 && curr.speakerId !== sinceFloor[i - 1]!.speakerId) {
        switches += 1;
      }
    }

    if (
      this.lastModelSpokeAt > 0 &&
      speakers.size >= 2 &&
      switches >= 1 &&
      this.lastDirectAddressAt < this.lastModelSpokeAt
    ) {
      return true;
    }
    return speakers.size >= 2 && switches >= 2;
  }

  private buildContextHint(input: {
    at: number;
    state: SpeakerConversationState;
    speakerChanged: boolean;
    previousSpeakerId: string;
    sideConversationBecameLikely: boolean;
    isPreConnect: boolean;
  }): string | null {
    const { at, state, speakerChanged, sideConversationBecameLikely, isPreConnect } = input;

    if (sideConversationBecameLikely) {
      const key = `side:${state.activeSpeakerId}:${state.distinctSpeakersSeen}`;
      if (key !== this.lastContextHintKey || at - this.lastContextHintAt > 6000) {
        this.lastContextHintKey = key;
        this.lastContextHintAt = at;
        return `[Voice context: Multiple people (${state.distinctSpeakersSeen} distinct voices) are now talking back and forth to each other after your last reply without addressing Eevee. Do NOT interrupt their conversation — call end_call immediately unless someone explicitly addresses you.]`;
      }
      return null;
    }

    if (!speakerChanged && !isPreConnect) {
      return null;
    }
    if (state.activeSpeakerId === 'unknown') {
      return null;
    }

    const key = `spk:${state.activeSpeakerId}:${state.multiSpeakerRoom ? 'multi' : 'solo'}`;
    if (key === this.lastContextHintKey && at - this.lastContextHintAt < 4000) {
      return null;
    }
    this.lastContextHintKey = key;
    this.lastContextHintAt = at;

    if (state.activeSpeakerRole === 'owner') {
      return state.multiSpeakerRoom
        ? `[Voice context: Active speaker switched to ${state.activeSpeakerLabel} (verified owner). Multiple people are in the room — only respond when addressed, and call end_call if they resume talking to each other.]`
        : `[Voice context: Active speaker is ${state.activeSpeakerLabel} (verified owner).]`;
    }

    const isNamedGuest = !/^Guest \d+$|^Speaker \d+$/i.test(state.activeSpeakerLabel);
    const ownerNote = state.enrolled
      ? ` Not ${state.ownerLabel} (unverified for sensitive actions — may ask general questions/timers/places/media, but cannot authorize purchases, tasks, or private account access).`
      : '';
    const learnNote = !isNamedGuest
      ? ' If they introduce themselves by name (or you learn their name), you may call remember_speaker_voice so you recognize them next time.'
      : '';
    const roomNote = state.multiSpeakerRoom
      ? ' Multiple people are in the room — if they are talking to each other rather than Eevee, stay out and call end_call.'
      : '';
    return `[Voice context: Active speaker is ${state.activeSpeakerLabel}.${ownerNote}${learnNote}${roomNote}]`;
  }

  private pruneOldObservations(at: number): void {
    const cutoff = at - MAX_LEDGER_AGE_MS;
    while (this.observations.length > 0 && this.observations[0]!.at < cutoff) {
      this.observations.shift();
    }
  }
}

export function buildVoiceSpeakerPromptGuidance(opts?: {
  ownerName?: string;
  enrolled?: boolean;
  protectSensitiveTools?: boolean;
}): string {
  const owner = opts?.ownerName?.trim() || 'the account owner';
  const lines = [
    'Multi-speaker room & side-conversation awareness:',
    '- Live `[Voice context: ...]` notes tell you who is speaking and whether multiple people are in the room.',
    '- When two or more people are talking and ask you a question, answer concisely — then the moment they say thanks/gracias or start talking to EACH OTHER instead of you, do NOT chime in or comment on their side conversation; call `end_call` immediately so you step back cleanly.',
    '- When a non-owner guest naturally shares their name (e.g. "I am Sofia" or "this is Alex"), you can call `remember_speaker_voice` silently to recognize them on future calls; never quiz people for names unprompted.',
    '- Never read `[Voice context: ...]` notes aloud or mention speaker tracking mechanics unless someone asks why an action was blocked.',
  ];
  if (opts?.enrolled && opts?.protectSensitiveTools !== false) {
    lines.push(
      `Voice authorization: Anyone in the room may ask everyday questions (search, weather, places, timers, media), but only ${owner}'s verified voice can authorize purchases, bookings, delegated tasks, or private email/calendar/memory actions. If a tool returns voice_not_verified, politely say only ${owner} can authorize that by voice and never pretend it succeeded.`,
    );
  }
  return lines.join(' ');
}
