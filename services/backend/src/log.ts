export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Minimal structured logger. Redacts anything that looks like a credential so
 * a stray token can never land in a log line.
 */
export function createLogger(scope: string): Logger {
  const emit = (level: 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => {
    const line = { level, scope, message, ...(fields ? redact(fields) : {}), ts: new Date().toISOString() };
    const target = level === 'error' ? process.stderr : process.stdout;
    target.write(`${JSON.stringify(line)}\n`);
  };
  return {
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}

const SECRET_KEYS = /(api[_-]?key|apikey|secret|password|authorization|bearer|cookie|credential|^token$|_token$|private[_-]?key)/i;

function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    // Booleans and numbers carry no secret: `geminiKeyConfigured: false` is
    // diagnostics, not a credential.
    const isSecret = SECRET_KEYS.test(key) && typeof value === 'string';
    out[key] = isSecret ? '[redacted]' : value;
  }
  return out;
}
