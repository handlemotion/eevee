/**
 * OpenAI Realtime / GPT-Live WebRTC adapter implementing `LiveConnectionLike`.
 *
 * Connects directly from Electron renderer to OpenAI's GA WebRTC endpoint
 * (`POST https://api.openai.com/v1/realtime/calls`) using the short-lived
 * ephemeral client secret (`ek_...`) minted by the server, and translates
 * `oai-events` DataChannel JSON events into the wire events `LiveSession`
 * expects (transcripts, tool calls, `end_call`, and deferred results).
 */

import type { LiveInteractionGrant } from '../live/interactions.js';
import type { LiveConnectionLike } from './live-session.js';

export interface OpenAiRealtimeConnectOptions {
  ephemeralKey: string;
  mediaStream: MediaStream;
  audioElement: Pick<HTMLAudioElement, 'srcObject'>;
  fetchImpl?: typeof fetch;
}

export interface OpenAiLiveConnectOptions {
  mediaStream: MediaStream;
  audioElement: Pick<HTMLAudioElement, 'srcObject'>;
  exchangeSdp: (sdpOffer: string) => Promise<LiveInteractionGrant>;
  createPeerConnection?: () => RTCPeerConnection;
  transcriptFlushMs?: number;
  onLog?: (message: string) => void;
}

class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) return;
      yield next.value;
    }
  }
}

export async function connectOpenAiRealtime(
  opts: OpenAiRealtimeConnectOptions,
): Promise<{ connection: LiveConnectionLike; transport: { close(): void } }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const pc = new RTCPeerConnection();
  const queue = new AsyncEventQueue<Record<string, unknown>>();
  const activeModelTranscripts = new Set<string>();
  const activeUserTranscripts = new Set<string>();
  let audioEnabled = true;

  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? (event.track ? new MediaStream([event.track]) : null);
    if (stream) {
      opts.audioElement.srcObject = stream;
    }
  };

  for (const track of opts.mediaStream.getTracks()) {
    pc.addTrack(track, opts.mediaStream);
  }

  const dc = pc.createDataChannel('oai-events');

  dc.onopen = () => {
    queue.push({ event_type: 'interaction.connected' });
  };

  dc.onclose = () => {
    queue.close();
  };

  dc.onmessage = (msgEvent) => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(String(msgEvent.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'session.created' || type === 'session.updated') {
      queue.push({ event_type: 'interaction.connected' });
      return;
    }

    if (type === 'input_audio_buffer.speech_started') {
      const itemId = typeof ev.item_id === 'string' ? ev.item_id : `user_${Date.now()}`;
      if (!activeUserTranscripts.has(itemId)) {
        activeUserTranscripts.add(itemId);
        queue.push({
          event_type: 'output.transcript.start',
          source: 'user',
          transcript_id: itemId,
        });
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.delta') {
      const itemId = typeof ev.item_id === 'string' ? ev.item_id : 'user_turn';
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (!activeUserTranscripts.has(itemId)) {
        activeUserTranscripts.add(itemId);
        queue.push({ event_type: 'output.transcript.start', source: 'user', transcript_id: itemId });
      }
      if (delta) {
        queue.push({ event_type: 'output.transcript.delta', source: 'user', transcript_id: itemId, delta });
      }
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed') {
      const itemId = typeof ev.item_id === 'string' ? ev.item_id : 'user_turn';
      const transcript = typeof ev.transcript === 'string' ? ev.transcript : '';
      if (!activeUserTranscripts.has(itemId)) {
        activeUserTranscripts.add(itemId);
        queue.push({ event_type: 'output.transcript.start', source: 'user', transcript_id: itemId });
      }
      if (transcript) {
        queue.push({ event_type: 'output.transcript.delta', source: 'user', transcript_id: itemId, delta: transcript });
      }
      activeUserTranscripts.delete(itemId);
      queue.push({ event_type: 'output.transcript.stop', source: 'user', transcript_id: itemId });
      return;
    }

    if (type === 'response.output_audio_transcript.delta' || type === 'response.audio_transcript.delta') {
      const itemId = typeof ev.item_id === 'string' ? ev.item_id : typeof ev.response_id === 'string' ? ev.response_id : 'model_turn';
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (!activeModelTranscripts.has(itemId)) {
        activeModelTranscripts.add(itemId);
        queue.push({ event_type: 'output.transcript.start', source: 'model', transcript_id: itemId });
      }
      if (delta) {
        queue.push({ event_type: 'output.transcript.delta', source: 'model', transcript_id: itemId, delta });
      }
      return;
    }

    if (type === 'response.output_audio_transcript.done' || type === 'response.audio_transcript.done') {
      const itemId = typeof ev.item_id === 'string' ? ev.item_id : typeof ev.response_id === 'string' ? ev.response_id : 'model_turn';
      activeModelTranscripts.delete(itemId);
      queue.push({ event_type: 'output.transcript.stop', source: 'model', transcript_id: itemId });
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      const callId = typeof ev.call_id === 'string' ? ev.call_id : '';
      const name = typeof ev.name === 'string' ? ev.name : '';
      let parsedArgs: Record<string, unknown> = {};
      if (typeof ev.arguments === 'string' && ev.arguments.trim()) {
        try {
          const parsed = JSON.parse(ev.arguments) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
      }
      if (name) {
        queue.push({
          event_type: 'function_call',
          call_id: callId,
          name,
          arguments: parsedArgs,
        });
      }
      return;
    }

    if (type === 'error') {
      const errObj = ev.error && typeof ev.error === 'object' ? (ev.error as Record<string, unknown>) : {};
      queue.push({
        event_type: 'error',
        error: {
          code: errObj.code,
          message: typeof errObj.message === 'string' ? errObj.message : 'OpenAI Realtime error',
        },
      });
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  const sdpRes = await fetchImpl('https://api.openai.com/v1/realtime/calls', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.ephemeralKey}`,
      'Content-Type': 'application/sdp',
    },
    body: offer.sdp ?? '',
  });

  if (!sdpRes.ok) {
    const errText = await sdpRes.text().catch(() => '');
    pc.close();
    throw new Error(`OpenAI Realtime WebRTC SDP exchange failed (${sdpRes.status}): ${errText.slice(0, 220)}`);
  }

  const answerSdp = await sdpRes.text();
  await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

  const closeAll = () => {
    try {
      dc.close();
    } catch {
      // ignore
    }
    try {
      pc.close();
    } catch {
      // ignore
    }
    queue.close();
  };

  const sendDc = (payload: Record<string, unknown>) => {
    if (dc.readyState === 'open') {
      dc.send(JSON.stringify(payload));
    }
  };

  const connection: LiveConnectionLike = {
    transport: {
      setAudioEnabled(enabled: boolean) {
        audioEnabled = enabled;
        for (const track of opts.mediaStream.getAudioTracks()) {
          track.enabled = enabled;
        }
        return audioEnabled;
      },
    },
    receive() {
      return queue;
    },
    async send(rawEvent: never) {
      const ev = rawEvent as unknown as Record<string, unknown>;
      const eventType = typeof ev.event_type === 'string' ? ev.event_type : '';
      if (eventType === 'function_result' || typeof ev.call_id === 'string') {
        const callId = typeof ev.call_id === 'string' ? ev.call_id : '';
        const toolName = typeof ev.name === 'string' ? ev.name : '';
        const scheduling = typeof ev.scheduling === 'string' ? ev.scheduling : 'WHEN_IDLE';
        const output =
          typeof ev.result === 'string' ? ev.result : JSON.stringify(ev.result ?? { ok: true });
        if (callId) {
          sendDc({
            type: 'conversation.item.create',
            item: {
              type: 'function_call_output',
              call_id: callId,
              output,
            },
          });
          if (scheduling !== 'SILENT' && toolName !== 'end_call') {
            sendDc({ type: 'response.create' });
          }
        }
        return;
      }

      if (typeof ev.text === 'string' && ev.text.trim()) {
        sendDc({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: ev.text }],
          },
        });
        if (ev.input_mode !== 'silent') {
          sendDc({ type: 'response.create' });
        }
      }
    },
    async complete() {
      closeAll();
    },
    detach() {
      closeAll();
    },
  };

  return {
    connection,
    transport: { close: closeAll },
  };
}

async function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = 2_500,
  candidateGraceMs = 450,
): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(maxTimer);
      if (graceTimer !== undefined) globalThis.clearTimeout(graceTimer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };

    const maxTimer = globalThis.setTimeout(finish, timeoutMs);

    function onState(): void {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    }

    function onCandidate(event: RTCPeerConnectionIceEvent): void {
      if (!event.candidate) {
        finish();
        return;
      }
      if (graceTimer === undefined) {
        graceTimer = globalThis.setTimeout(finish, candidateGraceMs);
      }
    }

    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
    onState();
  });
}

function makeEventId(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

/**
 * OpenAI GPT-Live (`gpt-live-1.2`, `gpt-live-1`) WebRTC adapter.
 *
 * Connects via server-side SDP exchange (`POST /v1/live/sessions` on the server):
 *   1. Creates an `RTCPeerConnection`, attaches mic tracks, creates `oai-events` DataChannel.
 *   2. Generates an SDP offer and waits for ICE candidate gathering to complete.
 *   3. Calls `exchangeSdp(sdpOffer)` so the server posts to `https://api.openai.com/v1/live/sessions`.
 *   4. Applies the returned `transport.sdp` answer and translates GPT-Live `oai-events`
 *      (`session.started`, `session.input_transcript.delta`, `session.output_transcript.delta`,
 *      nested `response.event` function calls, and `session.closed`) into `LiveSession` wire events.
 */
export async function connectOpenAiLive(
  opts: OpenAiLiveConnectOptions,
): Promise<{ grant: LiveInteractionGrant; connection: LiveConnectionLike; transport: { close(): void } }> {
  const pc = opts.createPeerConnection ? opts.createPeerConnection() : new RTCPeerConnection();
  const queue = new AsyncEventQueue<Record<string, unknown>>();
  const flushMs = opts.transcriptFlushMs ?? 900;
  let audioEnabled = true;
  let closed = false;
  let sessionClosedResolve: (() => void) | undefined;

  let turnSeq = 0;
  const openTurns: Record<'user' | 'model', { id: string; timer: ReturnType<typeof setTimeout> } | undefined> = {
    user: undefined,
    model: undefined,
  };

  const flushTurn = (source: 'user' | 'model'): void => {
    const active = openTurns[source];
    if (!active) return;
    globalThis.clearTimeout(active.timer);
    openTurns[source] = undefined;
    queue.push({
      event_type: 'output.transcript.stop',
      source,
      transcript_id: active.id,
    });
  };

  const pushTranscriptDelta = (source: 'user' | 'model', delta: string): void => {
    if (!delta) return;
    let active = openTurns[source];
    if (!active) {
      turnSeq += 1;
      const id = `${source}_${turnSeq}`;
      queue.push({
        event_type: 'output.transcript.start',
        source,
        transcript_id: id,
      });
      active = {
        id,
        timer: globalThis.setTimeout(() => flushTurn(source), flushMs),
      };
      openTurns[source] = active;
    } else {
      globalThis.clearTimeout(active.timer);
      active.timer = globalThis.setTimeout(() => flushTurn(source), flushMs);
    }
    queue.push({
      event_type: 'output.transcript.delta',
      source,
      transcript_id: active.id,
      delta,
    });
  };

  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? (event.track ? new MediaStream([event.track]) : null);
    if (stream) {
      opts.audioElement.srcObject = stream;
    }
  };

  for (const track of opts.mediaStream.getTracks()) {
    pc.addTrack(track, opts.mediaStream);
  }

  const dc = pc.createDataChannel('oai-events');

  dc.onclose = () => {
    flushTurn('user');
    flushTurn('model');
    sessionClosedResolve?.();
    sessionClosedResolve = undefined;
    queue.close();
  };

  dc.onmessage = (msgEvent) => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(String(msgEvent.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'session.started' || type === 'session.updated') {
      queue.push({ event_type: 'interaction.connected' });
      return;
    }

    if (type === 'session.input_transcript.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (delta) {
        flushTurn('model');
        pushTranscriptDelta('user', delta);
      }
      return;
    }

    if (type === 'session.output_transcript.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (delta) {
        flushTurn('user');
        pushTranscriptDelta('model', delta);
      }
      return;
    }

    if (type === 'response.event') {
      const nested = ev.event && typeof ev.event === 'object' ? (ev.event as Record<string, unknown>) : undefined;
      if (nested?.type === 'response.output_item.done') {
        const item =
          nested.item && typeof nested.item === 'object' ? (nested.item as Record<string, unknown>) : undefined;
        if (item?.type === 'function_call') {
          const callId = typeof item.call_id === 'string' ? item.call_id : '';
          const name = typeof item.name === 'string' ? item.name : '';
          let parsedArgs: Record<string, unknown> = {};
          if (typeof item.arguments === 'string' && item.arguments.trim()) {
            try {
              const parsed = JSON.parse(item.arguments) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          }
          if (name) {
            queue.push({
              event_type: 'function_call',
              call_id: callId,
              name,
              arguments: parsedArgs,
            });
          }
        }
      }
      return;
    }

    if (type === 'session.closed') {
      flushTurn('user');
      flushTurn('model');
      sessionClosedResolve?.();
      sessionClosedResolve = undefined;
      queue.push({ event_type: 'interaction.completed' });
      queue.close();
      return;
    }

    if (type === 'error') {
      const errObj = ev.error && typeof ev.error === 'object' ? (ev.error as Record<string, unknown>) : {};
      const code = typeof errObj.code === 'string' ? errObj.code : undefined;
      const message = typeof errObj.message === 'string' ? errObj.message : 'OpenAI GPT-Live error';
      // Non-fatal Responses validation errors keep the live voice session open, but surface
      // the message so schema/tool configuration issues are visible instead of failing silently.
      if (code === 'responses_validation_failed') {
        opts.onLog?.(`GPT-Live backend tools warning (${code}): ${message}`);
        return;
      }
      queue.push({
        event_type: 'error',
        error: {
          code: errObj.code,
          message,
        },
      });
    }
  };

  let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined;

  const closeAll = () => {
    if (closed) return;
    closed = true;
    if (disconnectGraceTimer !== undefined) {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
    flushTurn('user');
    flushTurn('model');
    sessionClosedResolve?.();
    sessionClosedResolve = undefined;
    try {
      dc.close();
    } catch {
      // ignore
    }
    try {
      pc.close();
    } catch {
      // ignore
    }
    queue.close();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      if (disconnectGraceTimer !== undefined) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = undefined;
      }
      return;
    }
    if (pc.connectionState === 'disconnected') {
      if (disconnectGraceTimer === undefined) {
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = undefined;
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            closeAll();
          }
        }, 6_000);
      }
      return;
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      closeAll();
    }
  };

  let grant: LiveInteractionGrant;
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const sdpOffer = pc.localDescription?.sdp || offer.sdp || '';
    if (!sdpOffer.trim()) {
      throw new Error('Could not build WebRTC SDP offer for OpenAI GPT-Live.');
    }

    grant = await opts.exchangeSdp(sdpOffer);
    const sdpAnswer = grant.sdpAnswer ?? '';
    if (!sdpAnswer.trim()) {
      throw new Error('Server did not return an SDP answer for OpenAI GPT-Live.');
    }

    await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer });
  } catch (error) {
    closeAll();
    throw error;
  }

  const sendDc = (payload: Record<string, unknown>) => {
    if (dc.readyState === 'open') {
      dc.send(JSON.stringify(payload));
    }
  };

  const connection: LiveConnectionLike = {
    transport: {
      setAudioEnabled(enabled: boolean) {
        audioEnabled = enabled;
        for (const track of opts.mediaStream.getAudioTracks()) {
          track.enabled = enabled;
        }
        return audioEnabled;
      },
    },
    receive() {
      return queue;
    },
    async send(rawEvent: never) {
      const ev = rawEvent as unknown as Record<string, unknown>;
      const eventType = typeof ev.event_type === 'string' ? ev.event_type : '';
      if (eventType === 'function_result' || typeof ev.call_id === 'string') {
        const callId = typeof ev.call_id === 'string' ? ev.call_id : '';
        const toolName = typeof ev.name === 'string' ? ev.name : '';
        const scheduling = typeof ev.scheduling === 'string' ? ev.scheduling : 'WHEN_IDLE';
        const output =
          typeof ev.result === 'string' ? ev.result : JSON.stringify(ev.result ?? { ok: true });
        if (callId) {
          sendDc({
            type: 'response.item.create',
            event_id: makeEventId('tool_result'),
            item: {
              type: 'function_call_output',
              call_id: callId,
              output,
            },
          });
          if (scheduling !== 'SILENT' && toolName !== 'end_call') {
            sendDc({
              type: 'response.create',
              event_id: makeEventId('continue'),
            });
          }
        }
        return;
      }

      if (typeof ev.text === 'string' && ev.text.trim()) {
        sendDc({
          type: 'session.thinking.append',
          event_id: makeEventId('ctx'),
          delegation_id: null,
          content: ev.text,
        });
      }
    },
    async complete() {
      if (dc.readyState === 'open') {
        const closedPromise = new Promise<void>((resolve) => {
          sessionClosedResolve = resolve;
          globalThis.setTimeout(resolve, 500);
        });
        sendDc({ type: 'session.close' });
        await closedPromise;
      }
      closeAll();
    },
    detach() {
      closeAll();
    },
  };

  return {
    grant,
    connection,
    transport: { close: closeAll },
  };
}
