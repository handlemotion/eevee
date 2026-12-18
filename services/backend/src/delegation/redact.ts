/**
 * Secret redaction for anything that leaves the task runner.
 *
 * A provider key goes into the sandbox through the environment only. It must
 * never appear in a command string, in a log line, or in an error that gets
 * read back into the conversation, so everything that leaves this layer passes
 * through here first.
 */

export const REDACTED = '[redacted]';

/** Replaces every occurrence of each secret value in `text`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === undefined || secret.length < 4) continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** Redacts every string value in a shallow log payload. */
export function redactRecord(
  record: Record<string, unknown>,
  secrets: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = typeof value === 'string' ? redactSecrets(value, secrets) : value;
  }
  return out;
}
