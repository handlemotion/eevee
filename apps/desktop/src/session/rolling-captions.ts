/**
 * Rolling Captions for full-duplex overlapping transcripts.
 *
 * Follows Google's Gemini Live Duplex 1 rolling-captions pattern:
 * - Keys concurrent transcript streams by `transcript_id` and `source`
 *   (`"user"` or `"model"`).
 * - Ignores interim deltas for finalized text (while optionally tracking
 *   the active utterance for sign-off detection).
 * - Keeps a compact 3-row window so overlapping backchannels and barge-ins
 *   stay readable in a small macOS menu-bar popover.
 */

export type CaptionSpeaker = 'user' | 'model';

export interface CaptionRow {
  id: number;
  source: CaptionSpeaker;
  text: string;
}

export interface TranscriptWireEvent {
  event_type: string;
  transcript_id?: string;
  source?: string;
  transcription_type?: string;
  text?: string;
}

export interface RollingCaptionsResult {
  rows: CaptionRow[];
  completedTurn?: {
    source: CaptionSpeaker;
    text: string;
  };
}

const MAX_ROWS = 3;
const SILENCE_SPLIT_MS = 900;
const MAX_WORDS_PER_ROW = 13;

export class RollingCaptions {
  private readonly openStreams = new Map<string, { source: CaptionSpeaker; parts: string[] }>();
  private readonly lastUpdatedBySpeaker = new Map<CaptionSpeaker, { rowId: number; timestamp: number }>();
  private readonly rows: CaptionRow[] = [];
  private nextRowId = 1;

  snapshot(): CaptionRow[] {
    return this.rows.map((row) => ({ ...row }));
  }

  clear(): void {
    this.openStreams.clear();
    this.lastUpdatedBySpeaker.clear();
    this.rows.length = 0;
  }

  handleEvent(event: TranscriptWireEvent, now = Date.now()): RollingCaptionsResult {
    const id = event.transcript_id ?? '';
    if (event.event_type === 'output.transcript.start' && id !== '') {
      const source: CaptionSpeaker = event.source === 'user' ? 'user' : 'model';
      this.openStreams.set(id, { source, parts: [] });
      return { rows: this.snapshot() };
    }

    if (
      event.event_type === 'output.transcript.delta' &&
      event.transcription_type !== 'interim' &&
      typeof event.text === 'string' &&
      event.text.length > 0
    ) {
      const stream = this.openStreams.get(id);
      const source: CaptionSpeaker = stream?.source ?? (event.source === 'user' ? 'user' : 'model');
      if (stream !== undefined) {
        stream.parts.push(event.text);
      }
      this.appendText(source, event.text, now);
      return { rows: this.snapshot() };
    }

    if (event.event_type === 'output.transcript.stop' && id !== '') {
      const stream = this.openStreams.get(id);
      this.openStreams.delete(id);
      if (stream !== undefined) {
        const text = stream.parts.join('').trim();
        if (text !== '') {
          return {
            rows: this.snapshot(),
            completedTurn: { source: stream.source, text },
          };
        }
      }
      return { rows: this.snapshot() };
    }

    return { rows: this.snapshot() };
  }

  private appendText(source: CaptionSpeaker, text: string, now: number): void {
    const prev = this.lastUpdatedBySpeaker.get(source);
    const existingRow = prev !== undefined ? this.rows.find((row) => row.id === prev.rowId) : undefined;
    const wordCount =
      existingRow !== undefined
        ? existingRow.text
            .trim()
            .split(/\s+/)
            .filter(Boolean).length
        : 0;

    if (
      existingRow !== undefined &&
      prev !== undefined &&
      now - prev.timestamp < SILENCE_SPLIT_MS &&
      wordCount < MAX_WORDS_PER_ROW
    ) {
      existingRow.text += text;
      this.lastUpdatedBySpeaker.set(source, { rowId: existingRow.id, timestamp: now });
      return;
    }

    const trimmed = text.trimStart();
    if (trimmed === '') return;

    const row: CaptionRow = {
      id: this.nextRowId++,
      source,
      text: trimmed,
    };
    this.rows.push(row);
    while (this.rows.length > MAX_ROWS) {
      this.rows.shift();
    }
    this.lastUpdatedBySpeaker.set(source, { rowId: row.id, timestamp: now });
  }
}
