import { homedir } from 'node:os';
import { inspect } from 'node:util';

/**
 * Debug info the user can copy with one shortcut and paste to whoever is helping.
 * It leaves the app through the clipboard, so everything in it is redacted, and call
 * transcripts, chat text and memories must never be recorded here.
 */

const MAX_ENTRIES = 300;
const MAX_ENTRY_CHARS = 600;

export type DebugLogLevel = 'info' | 'warn' | 'error';

export interface DebugLogEntry {
  at: number;
  level: DebugLogLevel;
  source: string;
  message: string;
}

export type DebugSection = readonly [title: string, fields: Record<string, unknown>];

export function redactDebugText(text: string, home: string = homedir()): string {
  let out = text;
  if (home.length > 1) {
    // Windows paths also appear with forward or escaped slashes.
    for (const variant of new Set([home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')])) {
      out = out.replaceAll(variant, '~');
    }
  }
  return out
    .replace(/\bBearer\s+[^\s"',]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|ek|pk|rk|ghp|gho|ghs|xox[a-z])[-_][\w-]{8,}/g, '[redacted key]')
    .replace(/\bgithub_pat_\w+/g, '[redacted key]')
    .replace(/\bAIza[\w-]{10,}/g, '[redacted key]')
    .replace(/\bauth_tokens\/[\w-]+/g, '[redacted token]')
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/g, '[redacted token]')
    .replace(
      /(["']?\b(?:api[-_]?key|token|access_token|refresh_token|auth_?token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!Bearer \[)[^\s"',}&]+/gi,
      '$1[redacted]',
    )
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/(https?:\/\/[^\s?#"')]+)[?#][^\s"')]*/gi, '$1?[redacted]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]');
}

function formatLogValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return (value.stack ?? `${value.name}: ${value.message}`).split('\n').slice(0, 4).join('\n');
  return inspect(value, { depth: 2, breakLength: Infinity });
}

/** The most recent log lines, in memory only. */
export class DebugLog {
  private readonly entries: DebugLogEntry[] = [];

  record(level: DebugLogLevel, source: string, ...values: unknown[]): void {
    // Redact before cutting, so a cut can never leave half a secret unrecognized.
    const message = redactDebugText(values.map(formatLogValue).join(' ')).slice(0, MAX_ENTRY_CHARS);
    this.entries.push({ at: Date.now(), level, source, message });
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  list(): readonly DebugLogEntry[] {
    return this.entries;
  }

  /** Also records everything the main process prints. */
  captureConsole(target: Pick<Console, 'log' | 'warn' | 'error'> = console): void {
    for (const [method, level] of [['log', 'info'], ['warn', 'warn'], ['error', 'error']] as const) {
      const original = target[method].bind(target);
      target[method] = (...values: unknown[]) => {
        this.record(level, 'main', ...values);
        original(...values);
      };
    }
  }
}

export function formatDebugInfo(
  sections: readonly DebugSection[],
  logs: readonly DebugLogEntry[],
  now: Date = new Date(),
): string {
  const lines = ['Eevee debug info', now.toISOString()];
  for (const [title, fields] of sections) {
    lines.push('', `## ${title}`);
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined || value === '') continue;
      lines.push(`${name}: ${redactDebugText(String(value))}`);
    }
  }
  lines.push('', `## Logs (last ${logs.length})`);
  if (logs.length === 0) lines.push('None');
  for (const entry of logs) {
    lines.push(`${new Date(entry.at).toISOString().slice(11, 23)} ${entry.level} [${entry.source}] ${entry.message}`);
  }
  return lines.join('\n');
}
