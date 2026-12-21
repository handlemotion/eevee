/**
 * OpenAI Realtime / GPT-Live WebRTC adapter implementing `LiveConnectionLike`.
 *
 * Connects directly from Electron renderer to OpenAI's GA WebRTC endpoint
 * (`POST https://api.openai.com/v1/realtime/calls`) using the short-lived
 * ephemeral client secret (`ek_...`) minted by the server, and translates
 * `oai-events` DataChannel JSON events into the wire events `LiveSession`
 * expects (transcripts, tool calls, `end_call`, and deferred results).
 */

import type { LiveConnectionLike } from './live-session.js';

export interface OpenAiRealtimeConnectOptions {
  ephemeralKey: string;
  mediaStream: MediaStream;
  audioElement: Pick<HTMLAudioElement, 'srcObject'>;
  fetchImpl?: typeof fetch;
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
    const stream = event.streams[0];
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
          if (scheduling !== 'SILENT') {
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
