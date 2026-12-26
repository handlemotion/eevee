/**
 * A started task shows its own pill in the chat, so "on it, checking seats now." under it says
 * nothing new. The model is told to answer [NO_REPLY] then; this drops the ack when it sends one anyway.
 */

import { isNoReplySentinel } from './constants.js';

const ACK_MAX_CHARS = 80;
/** Enough characters to tell an ack or the sentinel from the start of a real answer. */
const ACK_START_CHARS = 14;
const ACK_START =
  /^(?:(?:ok(?:ay)?|sure|got it|perfect|great|listo|va|dale|claro|perfecto)[,.!]?\s+)?(?:on it\b|checking\b|looking (?:into|up|for)\b|pulling (?:up|that|the)\b|starting (?:that|on|now)\b|en eso\b|voy a\b|checando\b|revisando\b|buscando\b)/i;

/** One short sentence that only says the work has started. */
export function isTaskAck(text: string): boolean {
  const clean = text.trim();
  return clean.length <= ACK_MAX_CHARS && !/[?\n]|[.!]\s+\S/.test(clean) && ACK_START.test(clean);
}

/** The reply as the user should see it once a task started in this turn. */
export function withoutTaskAck(reply: string): string {
  return isNoReplySentinel(reply) || isTaskAck(reply) ? '' : reply;
}

/** Holds back the start of a streamed reply while it could still be an ack, and passes the rest through. */
export class TaskAckFilter {
  private held = '';
  private open = false;

  constructor(private readonly emit: (delta: string) => void) {}

  push(delta: string): void {
    if (this.open) {
      this.emit(delta);
      return;
    }
    this.held += delta;
    const text = this.held.trim();
    if (text.length < ACK_START_CHARS || isTaskAck(text) || isNoReplySentinel(text)) return;
    this.release();
  }

  /** A task is being started: an ack written before it is dropped, and the text after it is held again. */
  taskRequested(): void {
    if (withoutTaskAck(this.held)) this.release();
    this.held = '';
    this.open = false;
  }

  flush(taskStarted: boolean): void {
    if (taskStarted) this.held = withoutTaskAck(this.held);
    else if (isNoReplySentinel(this.held)) this.held = '';
    this.release();
  }

  private release(): void {
    if (this.held) this.emit(this.held);
    this.held = '';
    this.open = true;
  }
}
