import { GoogleGenAI, InteractionWebRTCTransport, type InteractionWebRTCConnection } from '@google/genai';
import {
  detectReaddressEevee,
  isOpenAiGptLiveModel,
  isOpenAiLiveModel,
  type DeferredToolResult,
  type LiveSessionState,
  type LiveTeardownReason,
} from '@eevee/shared';
import { END_CALL_TOOL_NAME, type LiveInteractionGrant } from '../live/interactions.js';
import { connectOpenAiLive, connectOpenAiRealtime } from './openai-realtime.js';
import { RollingCaptions, type CaptionRow, type TranscriptWireEvent } from './rolling-captions.js';

/**
 * Full-duplex WebRTC voice session against Google's Live Interactions API
 * (`gemini-live-duplex-1` or `gemini-live-1`).
 *
 * Lifecycle:
 *   1. Local wake word ("Hey Granola") or manual trigger fires.
 *   2. Main process creates the interaction and mints an ephemeral auth_token
 *      (the long-lived GEMINI_API_KEY never enters the renderer).
 *   3. Renderer connects directly to Google over WebRTC via
 *      `InteractionWebRTCTransport`, streaming echo-cancelled mic audio over
 *      RTP and receiving Granola's voice directly into an <audio> element.
 *   4. Overlapping user/model transcripts, tool calls, and reconnection
 *      notices stream over the `"events"` DataChannel.
 *   5. Explicit `session.complete()` on model `end_call` tool, sign-off,
 *      silence timeout, or user stop — so billing stops the moment the
 *      conversation ends without clipping Granola's final goodbye.
 */

export interface LiveToolHandler {
  (call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{
    isError?: boolean;
    result: unknown;
  }>;
}

export interface LiveSessionCallbacks {
  onState: (state: LiveSessionState, detail?: string) => void;
  /** Fires once when the initial WebRTC connection opens (used to drain buffered startup speech). */
  onConnected?: () => void;
  onCaptions?: (rows: CaptionRow[]) => void;
  onTranscript?: (source: 'user' | 'model', text: string) => void;
  onActivity?: () => void;
  /** Fires when model speech output starts or stops (used to pause speaker-ID accumulation during echo). */
  onModelSpeakingChange?: (speaking: boolean) => void;
  /** Fires when a post-sign-off / hang-up auto-close timer starts. */
  onSignOffScheduled?: (source: 'tool' | 'hang_up' | 'sign_off' | 'model_sign_off') => void;
  /** Fires when a pending auto-close timer is cancelled. */
  onSignOffCleared?: () => void;
  /** Fires when a non-end_call tool starts executing (keeps silence watchdog suspended). */
  onToolStart?: (call: { callId: string; name: string }) => void;
  /** Fires when a non-end_call tool finishes executing. */
  onToolEnd?: (call: { callId: string; name: string; isError: boolean }) => void;
  onResult?: (result: DeferredToolResult) => void;
  onLog?: (message: string) => void;
}

export interface LiveConnectionLike {
  transport: { setAudioEnabled(enabled: boolean): boolean };
  receive(): AsyncIterable<unknown>;
  send(event: never): Promise<void>;
  complete(): Promise<unknown>;
  detach(): void;
}

export interface LiveSessionDeps {
  model?: string;
  createGrant: (opts?: { sdpOffer?: string }) => Promise<LiveInteractionGrant>;
  revokeGrant?: (grant: { interactionId: string; authToken: string }) => Promise<void>;
  onToolCall?: LiveToolHandler;
  audioElement: Pick<HTMLAudioElement, 'srcObject'>;
  callbacks: LiveSessionCallbacks;
  /** Audio-drain grace period (ms) before closing after a goodbye/end_call. */
  autoCloseGraceMs?: number;
  /** Max time (ms) to wait for a final reply before auto-closing. */
  autoCloseMaxWaitMs?: number;
  /**
   * Optional multi-speaker guard called when user speech arrives while a
   * `sign_off` / `model_sign_off` auto-close is pending. Return `true` only if
   * the speech is actually re-addressing Eevee (not two people resuming their
   * own conversation after saying "thanks").
   */
  shouldCancelAutoCloseOnSpeech?: (transcriptText?: string) => boolean;
  /** Optional connection factory override for deterministic unit tests. */
  connectInteraction?: (
    grant: LiveInteractionGrant,
    mediaStream: MediaStream,
  ) => Promise<{ connection: LiveConnectionLike; transport?: { close(): void } }>;
}

const EXPLICIT_HANG_UP =
  /(?:^|[\s,¡!¿?.;:])(?:hang up|end(?: the)? call|close(?: the)? call|stop listening|colgar|cuelga(?:le)?|cu[eé]lgale|cuelga(?: la)? llamada|termina(?:r)?(?: la)? llamada|cierra(?: la)? llamada|corta(?:r)?(?: la)? llamada|deja de escuchar|(?:ya )?puedes colgar)(?=$|[\s,!.?.;:])/i;

const EXPLICIT_SIGN_OFF =
  /(?:^|[\s,¡!¿?.;:])(?:thanks (?:eevee|granola)|thank you (?:eevee|granola)|gracias (?:eevee|granola)|that'?s all|that is all|we'?re done|i'?m done|goodbye|bye (?:eevee|granola)|bye[- ]?bye|see ya|talk(?: to you)? later|catch you later|good ?night(?: (?:eevee|granola))?|adi[oó]s|chao|chau|hasta luego|hasta pronto|nos vemos|ya es todo|eso es todo|hablamos luego|hablamos pronto|buenas noches(?: (?:eevee|granola))?)(?=$|[\s,!.?.;:])/i;

const STANDALONE_SIGN_OFF =
  /^(?:(?:oh|ok|okay|okey|alright|all right|cool|great|awesome|perfect|perfecto|got it|sounds good|actually|well|bueno|sale|vale|listo|ya|va|[oó]rale|s[uú]per|genial|excelente)[,!\s]+)*(?:thanks(?: (?:a lot|so much|very much))?|thank you(?: (?:so much|very much))?|appreciate it|all good(?:,?\s*thanks)?|that'?s it|never\s?mind|bye|later|good ?night|(?:muchas |much[ií]simas |mil )?gracias|te agradezco|es todo|listo|ya|adi[oó]s|chao|chau|nos vemos|hasta luego|buenas noches)(?:[,\s]+(?:eevee|granola|for now|por ahora))?[.!?]*$/i;

export function detectExplicitHangUp(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  return EXPLICIT_HANG_UP.test(trimmed);
}

export function detectSignOff(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  return EXPLICIT_HANG_UP.test(trimmed) || EXPLICIT_SIGN_OFF.test(trimmed) || STANDALONE_SIGN_OFF.test(trimmed);
}

const FAREWELL_CORE =
  '(?:bye[- ]?bye|bye|goodbye|talk(?: to you)? (?:later|soon)|speak(?: to you)? (?:later|soon)|chat (?:later|soon)|see (?:ya|you)(?: (?:later|soon))?|catch you later|take care|have a (?:good|great|nice) (?:one|day|night|evening)|good ?night|later|adi[oó]s|chao|chau|nos vemos|hasta luego|hasta pronto|cu[ií]date|que descanses|buenas noches|hablamos (?:luego|pronto))';

const MODEL_FAREWELL = new RegExp(
  `^[¡!]*(?:(?:oh|ok|okay|okey|alright|all right|cool|great|awesome|perfect|perfecto|got it|sounds good|sure|no problem|anytime|you'?re welcome|of course|happy to help|listo|claro|sale|vale|con gusto|de nada|por supuesto|bueno)[,!¡.\\s]+)*${FAREWELL_CORE}(?:[,!¡.\\s]+${FAREWELL_CORE})*(?:\\s+(?:for now|then|por ahora)|,\\s*[\\p{L}][\\p{L}'-]{0,20})?[.!?\\u2026]*$`,
  'iu',
);

/**
 * Matches standalone farewell replies spoken by Granola herself (e.g. "Talk later.",
 * "Sounds good, bye!") so the call still closes cleanly even if the model's
 * background tool orchestrator forgets to emit `end_call`.
 */
export function detectModelSignOff(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  return MODEL_FAREWELL.test(trimmed);
}

interface RawServerEvent extends TranscriptWireEvent {
  delta?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  step?: {
    type?: string;
    id?: string;
    call_id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
  error?: { code?: unknown; message?: unknown };
}

interface PendingAutoClose {
  timer: ReturnType<typeof setTimeout> | undefined;
  maxTimer: ReturnType<typeof setTimeout>;
  waitingForModelTurn: boolean;
  source: 'tool' | 'hang_up' | 'sign_off' | 'model_sign_off';
}

export class LiveSession {
  private connection: LiveConnectionLike | undefined;
  private transport: { close(): void } | undefined;
  private grant: LiveInteractionGrant | undefined;
  private closed = false;
  private completing = false;
  private muted = false;
  private connectedNotified = false;
  private currentState: LiveSessionState = 'idle';
  private readonly captions = new RollingCaptions();
  private readonly openModelTranscriptIds = new Set<string>();
  private readonly pendingUserTurnText = new Map<string, string>();
  private activeToolCalls = 0;
  private pendingAutoClose: PendingAutoClose | undefined;

  constructor(private readonly deps: LiveSessionDeps) {}

  get id(): string | undefined {
    return this.grant?.interactionId;
  }

  get state(): LiveSessionState {
    return this.currentState;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  get hasActiveToolCalls(): boolean {
    return this.activeToolCalls > 0;
  }

  private setState(state: LiveSessionState, detail?: string): void {
    this.currentState = state;
    this.deps.callbacks.onState(state, detail);
  }

  private notifyConnectedOnce(): void {
    if (this.connectedNotified) return;
    this.connectedNotified = true;
    this.deps.callbacks.onConnected?.();
  }

  private clearPendingAutoClose(): void {
    if (this.pendingAutoClose === undefined) return;
    if (this.pendingAutoClose.timer !== undefined) {
      globalThis.clearTimeout(this.pendingAutoClose.timer);
    }
    globalThis.clearTimeout(this.pendingAutoClose.maxTimer);
    this.pendingAutoClose = undefined;
    this.deps.callbacks.onSignOffCleared?.();
  }

  private scheduleAutoClose(source: 'tool' | 'hang_up' | 'sign_off' | 'model_sign_off', detail?: string): void {
    if (this.closed || this.completing) return;
    this.clearPendingAutoClose();

    const graceMs = this.deps.autoCloseGraceMs ?? 350;
    const defaultMaxWaitMs = source === 'hang_up' ? 700 : source === 'tool' ? 1_800 : 1_500;
    const maxWaitMs = this.deps.autoCloseMaxWaitMs ?? defaultMaxWaitMs;
    const waitingForModelTurn =
      source === 'sign_off' || source === 'hang_up' || (source === 'tool' && this.openModelTranscriptIds.size > 0);

    this.deps.callbacks.onLog?.(
      source === 'tool'
        ? `Eevee ending call${detail ? ` (${detail})` : ''}…`
        : source === 'hang_up'
          ? 'Hang-up requested; closing call…'
          : source === 'model_sign_off'
            ? 'Eevee signed off; closing cleanly…'
            : 'Sign-off detected; closing cleanly after reply…',
    );

    const triggerClose = (): void => {
      this.clearPendingAutoClose();
      void this.complete('sign_off');
    };

    const maxTimer = globalThis.setTimeout(triggerClose, maxWaitMs);
    const timer = waitingForModelTurn ? undefined : globalThis.setTimeout(triggerClose, graceMs);

    this.pendingAutoClose = {
      timer,
      maxTimer,
      waitingForModelTurn,
      source,
    };
    this.deps.callbacks.onSignOffScheduled?.(source);
  }

  async start(mediaStream: MediaStream): Promise<void> {
    this.closed = false;
    this.completing = false;
    this.muted = false;
    this.connectedNotified = false;
    this.activeToolCalls = 0;
    this.openModelTranscriptIds.clear();
    this.pendingUserTurnText.clear();
    this.deps.callbacks.onModelSpeakingChange?.(false);
    this.clearPendingAutoClose();
    this.captions.clear();
    this.deps.callbacks.onCaptions?.([]);
    this.setState('connecting', 'Minting ephemeral token');

    let clientAi: GoogleGenAI | undefined;
    let transport: InteractionWebRTCTransport | { close(): void } | undefined;
    let connection: LiveConnectionLike;
    let grant: LiveInteractionGrant;

    if (this.deps.connectInteraction === undefined && isOpenAiGptLiveModel(this.deps.model ?? '')) {
      this.setState('connecting', 'Connecting WebRTC');
      const result = await connectOpenAiLive({
        mediaStream,
        audioElement: this.deps.audioElement,
        exchangeSdp: (sdpOffer) => this.deps.createGrant({ sdpOffer }),
        onLog: this.deps.callbacks.onLog,
      });
      grant = result.grant;
      if (this.closed) {
        result.connection.detach();
        return;
      }
      this.grant = grant;
      this.deps.callbacks.onLog?.(`Interaction ${grant.interactionId.slice(0, 14)}… (${grant.model}, voice ${grant.voice})`);
      connection = result.connection;
      transport = result.transport;
    } else {
      grant = await this.deps.createGrant();
      if (this.closed) {
        void this.deps.revokeGrant?.({ interactionId: grant.interactionId, authToken: grant.authToken });
        return;
      }
      this.grant = grant;
      this.deps.callbacks.onLog?.(`Interaction ${grant.interactionId.slice(0, 14)}… (${grant.model}, voice ${grant.voice})`);
      this.setState('connecting', 'Connecting WebRTC');

      if (this.deps.connectInteraction !== undefined) {
        const result = await this.deps.connectInteraction(grant, mediaStream);
        connection = result.connection;
        transport = result.transport;
      } else if (grant.provider === 'openai' || isOpenAiLiveModel(grant.model)) {
        const result = await connectOpenAiRealtime({
          ephemeralKey: grant.authToken,
          mediaStream,
          audioElement: this.deps.audioElement,
        });
        connection = result.connection;
        transport = result.transport;
      } else {
        clientAi = new GoogleGenAI({
          apiKey: grant.authToken,
          apiVersion: 'v1beta',
        });

        const webrtcTransport = new InteractionWebRTCTransport({
          mediaStream,
          audioElement: this.deps.audioElement as HTMLAudioElement,
        });
        transport = webrtcTransport;

        connection = (await clientAi.interactions.connect(
          grant.interactionId,
          {
            transport: webrtcTransport,
            api_version: 'v1beta',
          },
          { timeout: 30_000 },
        )) as InteractionWebRTCConnection;
      }
    }

    this.transport = transport;

    if (this.closed) {
      connection.detach();
      return;
    }

    this.connection = connection;
    this.notifyConnectedOnce();
    this.setState('live');
    void this.runReceiveLoop(clientAi, grant, transport, connection);
  }

  setMuted(muted: boolean): boolean {
    this.muted = muted;
    if (this.connection !== undefined) {
      this.connection.transport.setAudioEnabled(!muted);
    }
    return this.muted;
  }

  /**
   * Injects a silent background context note into the active live session
   * (`session.thinking.append` on GPT-Live 1.2; silent user context on Realtime)
   * without triggering an extra spoken reply or adding latency to RTP audio.
   */
  async sendContext(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || this.closed || this.completing || this.connection === undefined) return;
    await this.connection
      .send({
        text: trimmed,
        input_mode: 'silent',
      } as never)
      .catch(() => undefined);
  }

  private async runReceiveLoop(
    clientAi: GoogleGenAI | undefined,
    grant: LiveInteractionGrant,
    transport: InteractionWebRTCTransport | { close(): void } | undefined,
    initialConnection: LiveConnectionLike,
  ): Promise<void> {
    let activeConnection: LiveConnectionLike | undefined = initialConnection;

    try {
      while (!this.closed && activeConnection !== undefined) {
        let shouldReconnect = false;

        for await (const raw of activeConnection.receive()) {
          if (this.closed) break;
          const event = raw as unknown as RawServerEvent;
          const etype = event.event_type;

          if (etype === 'interaction.connected') {
            this.notifyConnectedOnce();
            this.deps.callbacks.onActivity?.();
            this.setState('live');
            continue;
          }

          if (
            etype === 'output.transcript.start' ||
            etype === 'output.transcript.delta' ||
            etype === 'output.transcript.stop'
          ) {
            this.deps.callbacks.onActivity?.();

            if (etype === 'output.transcript.start') {
              if (event.source === 'user') {
                const tid = typeof event.transcript_id === 'string' && event.transcript_id !== '' ? event.transcript_id : 'user';
                this.pendingUserTurnText.set(tid, '');
                if (this.pendingAutoClose !== undefined && this.pendingAutoClose.source !== 'hang_up') {
                  if (this.deps.shouldCancelAutoCloseOnSpeech === undefined) {
                    this.clearPendingAutoClose();
                    this.deps.callbacks.onLog?.('Auto-close cancelled (user kept speaking).');
                  } else if (this.deps.shouldCancelAutoCloseOnSpeech()) {
                    this.clearPendingAutoClose();
                    this.deps.callbacks.onLog?.('Auto-close cancelled (user re-addressed Eevee).');
                  }
                }
              } else if (typeof event.transcript_id === 'string' && event.transcript_id !== '') {
                const wasEmpty = this.openModelTranscriptIds.size === 0;
                this.openModelTranscriptIds.add(event.transcript_id);
                if (wasEmpty) {
                  this.deps.callbacks.onModelSpeakingChange?.(true);
                }
              }
            } else if (etype === 'output.transcript.delta' && event.source === 'user') {
              const tid = typeof event.transcript_id === 'string' && event.transcript_id !== '' ? event.transcript_id : 'user';
              const chunk =
                typeof event.delta === 'string'
                  ? event.delta
                  : typeof event.text === 'string'
                    ? event.text
                    : '';
              if (chunk !== '') {
                const prev = this.pendingUserTurnText.get(tid) ?? '';
                const combined = `${prev}${chunk}`;
                this.pendingUserTurnText.set(tid, combined);
                if (
                  this.pendingAutoClose !== undefined &&
                  this.pendingAutoClose.source !== 'hang_up' &&
                  this.deps.shouldCancelAutoCloseOnSpeech !== undefined &&
                  (this.deps.shouldCancelAutoCloseOnSpeech(combined) || detectReaddressEevee(combined))
                ) {
                  this.clearPendingAutoClose();
                  this.deps.callbacks.onLog?.('Auto-close cancelled (user re-addressed Eevee).');
                }
              }
            } else if (etype === 'output.transcript.stop' && typeof event.transcript_id === 'string') {
              this.pendingUserTurnText.delete(event.transcript_id);
              const hadModel = this.openModelTranscriptIds.delete(event.transcript_id);
              if (hadModel && this.openModelTranscriptIds.size === 0) {
                this.deps.callbacks.onModelSpeakingChange?.(false);
              }
            }

            const update = this.captions.handleEvent(event);
            this.deps.callbacks.onCaptions?.(update.rows);

            if (update.completedTurn !== undefined) {
              this.deps.callbacks.onTranscript?.(update.completedTurn.source, update.completedTurn.text);
              if (update.completedTurn.source === 'user' && detectExplicitHangUp(update.completedTurn.text)) {
                this.scheduleAutoClose('hang_up');
              } else if (update.completedTurn.source === 'user' && detectSignOff(update.completedTurn.text)) {
                this.scheduleAutoClose('sign_off');
              } else if (update.completedTurn.source === 'model') {
                if (
                  this.pendingAutoClose !== undefined &&
                  this.pendingAutoClose.waitingForModelTurn &&
                  this.openModelTranscriptIds.size === 0
                ) {
                  const graceMs = this.deps.autoCloseGraceMs ?? 350;
                  this.pendingAutoClose.waitingForModelTurn = false;
                  if (this.pendingAutoClose.timer !== undefined) {
                    globalThis.clearTimeout(this.pendingAutoClose.timer);
                  }
                  this.pendingAutoClose.timer = globalThis.setTimeout(() => {
                    this.clearPendingAutoClose();
                    void this.complete('sign_off');
                  }, graceMs);
                } else if (
                  this.pendingAutoClose === undefined &&
                  this.openModelTranscriptIds.size === 0 &&
                  this.activeToolCalls === 0 &&
                  detectModelSignOff(update.completedTurn.text)
                ) {
                  this.scheduleAutoClose('model_sign_off');
                }
              }
            }
            continue;
          }

          if (etype === 'interaction.status_update') {
            if (event.status === 'in_progress' || event.status === 'requires_action') {
              this.deps.callbacks.onActivity?.();
            } else if (event.status === 'failed') {
              this.deps.callbacks.onLog?.('Server reported interaction failed.');
              void this.complete('error');
              return;
            }
            continue;
          }

          if (etype === 'function_call') {
            this.deps.callbacks.onActivity?.();
            void this.handleFunctionCall(activeConnection, event);
            continue;
          }

          if (etype === 'step.start' && event.step?.type === 'function_call') {
            this.deps.callbacks.onActivity?.();
            void this.handleFunctionCall(activeConnection, {
              event_type: 'function_call',
              call_id: event.step.call_id ?? event.step.id,
              name: event.step.name,
              arguments: event.step.arguments,
            });
            continue;
          }

          if (etype === 'interaction.requires_reconnection') {
            this.deps.callbacks.onLog?.('Server draining leg; reconnecting seamlessly…');
            shouldReconnect = true;
            activeConnection.detach();
            break;
          }

          if (etype === 'interaction.completed' || etype === 'interaction.cancelled') {
            if (!this.closed) {
              await this.finalize('sign_off');
            }
            return;
          }

          if (etype === 'error') {
            const msg =
              typeof event.error?.message === 'string'
                ? event.error.message
                : 'Live voice session encountered a server error';
            this.deps.callbacks.onLog?.(`Server error: ${msg}`);
            await this.finalize('error', msg);
            return;
          }
        }

        if (shouldReconnect && !this.closed && clientAi !== undefined && transport instanceof InteractionWebRTCTransport) {
          this.setState('connecting', 'Reconnecting');
          activeConnection = await clientAi.interactions.connect(
            grant.interactionId,
            {
              transport,
              api_version: 'v1beta',
            },
            { timeout: 30_000 },
          );
          this.connection = activeConnection;
          if (this.muted) {
            activeConnection.transport.setAudioEnabled(false);
          }
          this.setState('live');
        } else {
          break;
        }
      }
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.callbacks.onLog?.(`Connection ended: ${message}`);
        await this.finalize('error', message);
      }
      return;
    }

    if (!this.closed) {
      await this.finalize('sign_off');
    }
  }

  private async handleFunctionCall(connection: LiveConnectionLike, event: RawServerEvent): Promise<void> {
    const callId = typeof event.call_id === 'string' ? event.call_id : '';
    const name = typeof event.name === 'string' ? event.name : '';
    const args = typeof event.arguments === 'object' && event.arguments !== null ? event.arguments : {};
    if (name === '') return;

    this.deps.callbacks.onLog?.(`Tool call: ${name}`);

    if (name === END_CALL_TOOL_NAME) {
      const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'end_call';
      if (callId !== '') {
        await connection
          .send({
            event_type: 'function_result',
            call_id: callId,
            name,
            is_error: false,
            result: { ended: true, reason },
          } as never)
          .catch(() => undefined);
      }
      this.scheduleAutoClose('tool', reason);
      return;
    }

    if (callId === '') return;

    // A real tool call arrived — cancel any accidental sign-off auto-close so
    // Eevee can finish her work and report back.
    if (this.pendingAutoClose !== undefined && this.pendingAutoClose.source !== 'hang_up') {
      this.clearPendingAutoClose();
    }

    if (this.deps.onToolCall === undefined) {
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: true,
          result: { error: 'Local tool sidecar is not connected.' },
        } as never)
        .catch(() => undefined);
      return;
    }

    this.activeToolCalls += 1;
    this.deps.callbacks.onToolStart?.({ callId, name });
    let isError = false;
    try {
      const outcome = await this.deps.onToolCall({ callId, name, arguments: args });
      isError = outcome.isError === true;
      this.deps.callbacks.onResult?.({
        callId,
        sessionId: this.grant?.interactionId ?? '',
        name,
        output: outcome.result,
        scheduling: 'WHEN_IDLE',
      });
      if (this.closed) return;
      this.deps.callbacks.onActivity?.();
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: isError,
          result: outcome.result,
        } as never)
        .catch(() => undefined);
    } catch (error) {
      isError = true;
      if (this.closed) return;
      this.deps.callbacks.onActivity?.();
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: true,
          result: { error: error instanceof Error ? error.message : String(error) },
        } as never)
        .catch(() => undefined);
    } finally {
      this.activeToolCalls = Math.max(0, this.activeToolCalls - 1);
      this.deps.callbacks.onToolEnd?.({ callId, name, isError });
    }
  }

  /** Explicit teardown. Call on sign-off, silence timeout, user stop, or quit. */
  async complete(reason: LiveTeardownReason): Promise<void> {
    if (this.closed || this.completing) return;
    this.completing = true;
    this.clearPendingAutoClose();
    this.setState('closing', reason);

    try {
      if (this.connection !== undefined) {
        await Promise.race([
          this.connection.complete().catch(() => undefined),
          new Promise<void>((resolve) => globalThis.setTimeout(resolve, 600)),
        ]);
      }
    } finally {
      await this.finalize(reason);
    }
  }

  private async finalize(reason: LiveTeardownReason, detail?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.completing = false;
    this.activeToolCalls = 0;
    this.openModelTranscriptIds.clear();
    this.pendingUserTurnText.clear();
    this.deps.callbacks.onModelSpeakingChange?.(false);
    this.clearPendingAutoClose();

    const conn = this.connection;
    this.connection = undefined;
    try {
      conn?.detach();
    } catch {
      // Already closed.
    }

    const transport = this.transport;
    this.transport = undefined;
    try {
      transport?.close();
    } catch {
      // Already closed.
    }

    this.deps.audioElement.srcObject = null;

    const grant = this.grant;
    this.grant = undefined;
    if (grant !== undefined && this.deps.revokeGrant !== undefined) {
      void this.deps.revokeGrant({ interactionId: grant.interactionId, authToken: grant.authToken });
    }

    this.setState('closed', detail ?? reason);
  }
}
