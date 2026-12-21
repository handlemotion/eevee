// One dictation lifecycle, from mic press to Accept or Cancel (adapted from handlemotion/dorks).
// Pure state machine (no React, no DOM) so unit tests can drive it with fakes.
import type { DictationGrant } from '@eevee/shared';

export interface DictationEvents {
  /** Current interim guess: replaces the previous guess. */
  interim(text: string): void;
  /** Finalized segment: replaces the interim guess and appends. */
  final(text: string): void;
  /** Stream ended unexpectedly (`limit` on session cap, `lost` otherwise). */
  closed(why: 'limit' | 'lost'): void;
}

export interface DictationStream {
  /** 16 kHz mono 16-bit PCM (~100 ms per call). */
  send(pcm: Int16Array): void;
  /** Signals end of audio so the provider flushes its final transcript. */
  finish(): void;
  close(): void;
  level?(): number;
}

export interface DictationTransport {
  open(grant: DictationGrant, on: DictationEvents): Promise<DictationStream>;
}

export interface Microphone {
  start(onAudio: (pcm: Int16Array) => void): Promise<void>;
  level(): number;
  stop(): void;
}

export type DictationProblem =
  | 'denied'
  | 'no-microphone'
  | 'unsupported'
  | 'not-connected'
  | 'unavailable';

export class DictationFailed extends Error {
  constructor(
    readonly problem: DictationProblem,
    message: string,
  ) {
    super(message);
    this.name = 'DictationFailed';
  }
}

export type DictationOutcome =
  | { kind: 'accepted'; text: string; caret: number; notice?: string }
  | { kind: 'cancelled' }
  | { kind: 'failed'; problem: DictationProblem; message: string };

export interface DictationControls {
  accept(): void;
  cancel(): void;
  level(): number;
}

/** After Accept, how long to wait for an in-flight interim segment to finalize. */
export const SETTLE_MS = 2000;
/** After Accept with no interim segment, brief wait for any trailing word. */
export const QUIET_MS = 300;
/** Auto-accept this long before grant expiry so final words still arrive. */
export const EXPIRY_MARGIN_MS = 5000;
/** Audio chunks buffered while the stream opens (~10 s) so first words are not clipped. */
const MAX_QUEUED = 100;

export function limitNotice(grant?: Pick<DictationGrant, 'maxSeconds'>): string {
  const seconds = grant?.maxSeconds ?? 600;
  const minutes = Math.round(seconds / 60);
  return `Dictation stops after ${seconds < 60 ? `${seconds} seconds` : minutes === 1 ? 'a minute' : `${minutes} minutes`}. Start it again to keep going.`;
}
export const LIMIT_NOTICE = limitNotice();
export const LOST_NOTICE =
  'Dictation stopped: the connection was lost. What you said so far is in the box.';
const START_FAILED = 'Dictation could not start. Try again in a moment.';

/** Inserts spoken segments at the caret with clean spacing. */
export function composeDictation(
  before: string,
  spoken: readonly string[],
  after: string,
): { text: string; caret: number } {
  const said = spoken
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ');
  if (!said) return { text: before + after, caret: before.length };
  const head = before + (before && !/\s$/.test(before) ? ' ' : '') + said;
  return {
    text: head + (after && !/^[\s.,;:!?)\]}]/.test(after) ? ' ' : '') + after,
    caret: head.length,
  };
}

export function startDictation(o: {
  before: string;
  after: string;
  microphone: Microphone | null;
  grant: () => Promise<DictationGrant>;
  transport: (grant: DictationGrant) => Promise<DictationTransport> | DictationTransport;
  onText: (text: string) => void;
  onListening?: () => void;
  onEnd: (outcome: DictationOutcome) => void;
  now?: () => number;
}): DictationControls {
  const now = o.now ?? Date.now;
  let phase: 'starting' | 'listening' | 'finishing' | 'over' = 'starting';
  let stream: DictationStream | undefined;
  let queued: Int16Array[] = [];
  const finals: string[] = [];
  let interim = '';
  let acceptAsked = false;
  let notice: string | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let granted: DictationGrant | undefined;

  const over = () => phase === 'over';
  const composed = () => composeDictation(o.before, [...finals, interim], o.after);
  const render = () => o.onText(composed().text);

  const end = (outcome: DictationOutcome) => {
    if (phase === 'over') return;
    phase = 'over';
    clearTimeout(settle);
    clearTimeout(expiry);
    queued = [];
    o.microphone?.stop();
    stream?.close();
    o.onEnd(outcome);
  };

  const keep = () => end({ kind: 'accepted', ...composed(), ...(notice ? { notice } : {}) });

  const settleIn = (ms: number) => {
    clearTimeout(settle);
    settle = setTimeout(keep, ms);
  };

  const events: DictationEvents = {
    interim(text) {
      if (phase === 'over') return;
      interim = text.trim();
      render();
      if (phase === 'finishing') settleIn(SETTLE_MS);
    },
    final(text) {
      if (phase === 'over') return;
      if (text.trim()) finals.push(text.trim());
      interim = '';
      render();
      if (phase === 'finishing') settleIn(QUIET_MS);
    },
    closed(why) {
      if (phase === 'over') return;
      if (phase !== 'finishing') notice = why === 'limit' ? limitNotice(granted) : LOST_NOTICE;
      keep();
    },
  };

  const onAudio = (pcm: Int16Array) => {
    if (phase === 'over') return;
    if (stream) return stream.send(pcm);
    queued.push(pcm);
    if (queued.length > MAX_QUEUED) queued.shift();
  };

  const finish = () => {
    if (phase !== 'listening') return;
    phase = 'finishing';
    o.microphone?.stop();
    stream!.finish();
    settleIn(interim ? SETTLE_MS : QUIET_MS);
  };

  const open = async (): Promise<DictationStream> => {
    for (let attempt = 0; ; attempt++) {
      const grant = await o.grant();
      try {
        if (now() >= grant.startBy) throw new Error('the grant ran out before the stream opened');
        const opened = await (await o.transport(grant)).open(grant, events);
        granted = grant;
        clearTimeout(expiry);
        expiry = setTimeout(
          () => {
            notice = limitNotice(grant);
            finish();
          },
          Math.max(0, grant.expiresAt - now() - EXPIRY_MARGIN_MS),
        );
        return opened;
      } catch (e) {
        if (attempt > 0 || e instanceof DictationFailed || over()) throw e;
      }
    }
  };

  void (async () => {
    try {
      await o.microphone?.start(onAudio);
      if (over()) return o.microphone?.stop();
      const opened = await open();
      if (over()) {
        opened.close();
        return;
      }
      stream = opened;
      phase = 'listening';
      for (const pcm of queued) opened.send(pcm);
      queued = [];
      o.onListening?.();
      if (acceptAsked) finish();
    } catch (e) {
      clearTimeout(expiry);
      o.onText(o.before + o.after);
      end(
        e instanceof DictationFailed
          ? { kind: 'failed', problem: e.problem, message: e.message }
          : { kind: 'failed', problem: 'unavailable', message: START_FAILED },
      );
    }
  })();

  return {
    accept() {
      if (phase === 'starting') acceptAsked = true;
      else finish();
    },
    cancel() {
      if (phase === 'over') return;
      o.onText(o.before + o.after);
      end({ kind: 'cancelled' });
    },
    level: () => (phase === 'over' ? 0 : (stream?.level?.() ?? o.microphone?.level() ?? 0)),
  };
}
