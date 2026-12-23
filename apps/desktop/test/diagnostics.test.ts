import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DebugLog, formatDebugInfo, redactDebugText } from '../src/diagnostics.js';

test('redactDebugText removes secrets, emails, URL queries and the home folder', () => {
  const cases: Array<[string, string]> = [
    ['Authorization: Bearer abc.def-123', 'Bearer [redacted]'],
    ['key sk-proj-abcdefgh12345', 'key [redacted key]'],
    ['key AIzaSyA1234567890abc', 'key [redacted key]'],
    ['{"token":"s3cr3tvalue","ok":true}', '{"token":"[redacted]","ok":true}'],
    ['sent to ana@example.com', 'sent to [email]'],
    ['GET https://eevee.work/cb?code=s3cr3tvalue failed', 'GET https://eevee.work/cb?[redacted] failed'],
  ];
  for (const [input, expected] of cases) assert.ok(redactDebugText(input).endsWith(expected), redactDebugText(input));

  assert.equal(redactDebugText('C:\\Users\\Ana\\app.log C:/Users/Ana/x', 'C:\\Users\\Ana'), '~\\app.log ~/x');
  const reason = 'Could not create OpenAI GPT-Live session (429): Quota exceeded';
  assert.equal(redactDebugText(reason), reason);
});

test('DebugLog captures console output, still prints it, and keeps only recent lines', () => {
  const printed: unknown[][] = [];
  const target = {
    log: (...v: unknown[]) => void printed.push(v),
    warn: (...v: unknown[]) => void printed.push(v),
    error: (...v: unknown[]) => void printed.push(v),
  };
  const log = new DebugLog();
  log.captureConsole(target);
  target.error('call failed:', new Error('no mic'));
  assert.equal(printed.length, 1);
  assert.equal(log.list()[0]!.level, 'error');
  assert.match(log.list()[0]!.message, /call failed: Error: no mic/);

  for (let i = 0; i < 400; i += 1) target.log(`line ${i}`);
  assert.equal(log.list().length, 300);
  assert.equal(log.list().at(-1)!.message, 'line 399');

  // A secret that crosses the length limit is still redacted.
  log.record('info', 'app', `${'x'.repeat(590)} sk-proj-abcdefgh12345`);
  assert.doesNotMatch(log.list().at(-1)!.message, /sk-proj/);
});

test('formatDebugInfo lists sections and logs, and skips empty fields', () => {
  const text = formatDebugInfo(
    [['Voice', { Model: 'gpt-live-1.2', 'Last error': undefined }]],
    [{ at: 0, level: 'info', source: 'app', message: 'Connected' }],
    new Date(0),
  );
  assert.equal(
    text,
    'Eevee debug info\n1970-01-01T00:00:00.000Z\n\n## Voice\nModel: gpt-live-1.2\n\n## Logs (last 1)\n00:00:00.000 info [app] Connected',
  );
});

test('call transcripts stay out of the debug log', () => {
  const renderer = readFileSync(new URL('../src/renderer/main.ts', import.meta.url), 'utf8');
  assert.match(renderer, /'You' : 'Granola'\}: \$\{text\}`, \{ private: true \}\)/);
});
