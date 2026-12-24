/**
 * In-sandbox CLI helpers and Claude Code secret hooks injected into Boat.dev task sandboxes.
 *
 * - `eevee-task`   : post live progress updates back to Eevee (`eevee-task update`), or cleanly
 *                    halt/pause a task awaiting external user action (`eevee-task pause`).
 * - `eevee-input`  : request credentials, cards, API keys, or OTPs via a secure inline form
 *                    (`eevee-input request`), pausing the task until the user answers.
 * - `eevee-secret` : list available `{{secret:NAME}}` refs, run commands with secrets injected
 *                    via env vars and scrubbed from stdout/stderr (`eevee-secret run`), or fill
 *                    a template file (`eevee-secret fill-file`) without ever printing secrets.
 * - Claude Code PreToolUse / PostToolUse hook (`claude-secret-hook.mjs`): adapted directly from
 *   handlemotion/dorks `infra/bridge/src/inputs.ts` so Claude writes `{{secret:NAME}}` in tool
 *   inputs and never sees raw values in context or tool output.
 */

import { TASK_PAUSE_MARKER, TASK_UPDATE_MARKER } from '@eevee/shared';

export const EEVEE_TASK_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const checkpointFile = path.join(dir, 'checkpoint.json');

function loadRuntime() {
  try {
    return JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  } catch {
    return {
      serverUrl: process.env.EEVEE_SERVER_URL || '',
      taskId: process.env.EEVEE_TASK_ID || '',
      token: process.env.EEVEE_TASK_TOKEN || '',
    };
  }
}

async function postRuntime(subpath, body) {
  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) return null;
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + subpath;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + rt.token,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch {}
    if (!res.ok) {
      console.error('eevee-task HTTP ' + res.status + ': ' + (data.message || text.slice(0, 200)));
      return null;
    }
    return data;
  } catch (err) {
    console.error('eevee-task network error: ' + (err && err.message ? err.message : String(err)));
    return null;
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'update') {
    const message = rest.join(' ').trim();
    if (!message) {
      console.error('Usage: eevee-task update "<short message for the user>"');
      process.exit(2);
    }
    await postRuntime('/update', { message, kind: 'progress' });
    console.log(${JSON.stringify(TASK_UPDATE_MARKER)} + JSON.stringify({ message, kind: 'progress' }));
    process.exit(0);
  }

  if (cmd === 'pause') {
    let message = '';
    let checkpoint = '';
    let nextStep = '';
    const positional = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if ((arg === '--message' || arg === '-m') && rest[i + 1] !== undefined) {
        message = rest[++i];
      } else if ((arg === '--checkpoint' || arg === '-c') && rest[i + 1] !== undefined) {
        checkpoint = rest[++i];
      } else if ((arg === '--next' || arg === '-n') && rest[i + 1] !== undefined) {
        nextStep = rest[++i];
      } else {
        positional.push(arg);
      }
    }
    if (!message) message = positional.join(' ').trim();
    if (!message) {
      console.error('Usage: eevee-task pause --message "<what you need the user to do>" [--checkpoint "<progress summary>"] [--next "<next step>"]');
      process.exit(2);
    }
    fs.mkdirSync(dir, { recursive: true });
    const cpObj = {
      summary: checkpoint || message,
      ...(nextStep ? { nextStep } : {}),
      pauseMessage: message,
      savedAt: Date.now(),
    };
    fs.writeFileSync(checkpointFile, JSON.stringify(cpObj, null, 2), 'utf8');
    await postRuntime('/pause', {
      message,
      kind: 'action',
      checkpoint: cpObj.summary,
      ...(nextStep ? { nextStep } : {}),
    });
    console.log(${JSON.stringify(TASK_PAUSE_MARKER)} + JSON.stringify({
      message,
      kind: 'action',
      checkpoint: cpObj.summary,
    }));
    console.log('Task paused and user notified. Stop immediately and end your turn cleanly; this task will resume right here once the user confirms.');
    process.exit(0);
  }

  console.error('Usage: eevee-task update "<message>" | eevee-task pause --message "<what user should do>" [--checkpoint "<state>"]');
  process.exit(2);
}

main();
`;

export const EEVEE_INPUT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const checkpointFile = path.join(dir, 'checkpoint.json');

function loadRuntime() {
  try {
    return JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  } catch {
    return {
      serverUrl: process.env.EEVEE_SERVER_URL || '',
      taskId: process.env.EEVEE_TASK_ID || '',
      token: process.env.EEVEE_TASK_TOKEN || '',
    };
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'request') {
    console.error('Usage: eevee-input request --title "<title>" [--description "<desc>"] --fields \\'[{"name":"password","label":"Password","kind":"secret"}]\\' [--checkpoint "<summary>"]');
    process.exit(2);
  }

  let title = '';
  let description = '';
  let fieldsRaw = '';
  let linkLabel = '';
  let linkUrl = '';
  let checkpoint = '';
  let pause = true;

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--title' && rest[i + 1] !== undefined) title = rest[++i];
    else if (a === '--description' && rest[i + 1] !== undefined) description = rest[++i];
    else if (a === '--fields' && rest[i + 1] !== undefined) fieldsRaw = rest[++i];
    else if (a === '--link-label' && rest[i + 1] !== undefined) linkLabel = rest[++i];
    else if (a === '--link-url' && rest[i + 1] !== undefined) linkUrl = rest[++i];
    else if (a === '--checkpoint' && rest[i + 1] !== undefined) checkpoint = rest[++i];
    else if (a === '--no-pause') pause = false;
  }

  if (!title || !fieldsRaw) {
    console.error('--title and --fields JSON array are required.');
    process.exit(2);
  }

  let fields;
  try {
    fields = JSON.parse(fieldsRaw);
  } catch {
    console.error('--fields must be valid JSON.');
    process.exit(2);
  }

  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) {
    console.error('Eevee task runtime credentials are not configured in this sandbox.');
    process.exit(1);
  }

  if (checkpoint) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(checkpointFile, JSON.stringify({ summary: checkpoint, pauseMessage: title, savedAt: Date.now() }, null, 2), 'utf8');
  }

  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/inputs';
  const payload = {
    title,
    ...(description ? { description } : {}),
    fields,
    ...(linkLabel && linkUrl ? { link: { label: linkLabel, url: linkUrl } } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    pause,
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + rt.token,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => '');
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) {
    console.error('eevee-input failed (' + res.status + '): ' + (data.message || text.slice(0, 240)));
    process.exit(1);
  }

  const req = data.request || {};
  const refs = Array.isArray(req.fields) ? req.fields.map((f) => '{{secret:' + f.name + '}}').join(', ') : '';
  if (pause) {
    console.log(${JSON.stringify(TASK_PAUSE_MARKER)} + JSON.stringify({
      message: 'Waiting for secure input: ' + title,
      kind: 'input',
      inputRequestId: req.id || undefined,
      ...(checkpoint ? { checkpoint } : {}),
    }));
  }
  console.log('Secure input request created (id: ' + (req.id || 'unknown') + '). Once provided, use ' + refs + '. Stop immediately and end your turn cleanly; this task will automatically resume here as soon as the user submits the form.');
  process.exit(0);
}

main().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
`;

export const EEVEE_SECRET_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const dir = path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const SECRET_REF = /\\{\\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\\}\\}/g;
const MIN_SCRUB = 4;

function loadRuntime() {
  try {
    return JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  } catch {
    return {
      serverUrl: process.env.EEVEE_SERVER_URL || '',
      taskId: process.env.EEVEE_TASK_ID || '',
      token: process.env.EEVEE_TASK_TOKEN || '',
    };
  }
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\\\''") + "'";
}

function secretVariants(value) {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  const all = [
    value,
    b64,
    b64.replace(/=+$/, ''),
    b64.replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
  return [...new Set(all)].filter((v) => v.length >= MIN_SCRUB);
}

function secretMasks(values) {
  const out = new Set();
  for (const [name, v] of values.entries()) {
    for (const m of secretVariants(v)) out.add(m);
    if (/^[\\d -]{12,}$/.test(v)) {
      const digits = v.replace(/\\D/g, '');
      for (const m of [digits, digits.replace(/(\\d{4})(?=\\d)/g, '$1 '), digits.replace(/(\\d{4})(?=\\d)/g, '$1-')]) {
        for (const x of secretVariants(m)) out.add(x);
      }
    }
    const u = /^(.+)_username$/.exec(name);
    const pw = u ? values.get(u[1] + '_password') : undefined;
    if (pw) for (const m of secretVariants(v + ':' + pw)) out.add(m);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function scrub(text, masks) {
  let out = text;
  for (const m of masks) if (out.includes(m)) out = out.split(m).join('[redacted]');
  return out;
}

async function fetchValues() {
  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) return new Map();
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/inputs/values';
  const res = await fetch(url, {
    headers: { authorization: 'Bearer ' + rt.token },
  });
  if (!res.ok) {
    throw new Error('Could not fetch secure inputs (HTTP ' + res.status + ')');
  }
  const data = await res.json();
  const map = new Map();
  if (data && data.values && typeof data.values === 'object') {
    for (const [k, v] of Object.entries(data.values)) {
      if (typeof v === 'string') map.set(k, v);
    }
  }
  return map;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'list') {
    const values = await fetchValues();
    console.log(JSON.stringify({ names: [...values.keys()].sort(), refs: [...values.keys()].sort().map((n) => '{{secret:' + n + '}}') }, null, 2));
    process.exit(0);
  }

  if (cmd === 'fill-file') {
    const [src, dest] = rest;
    if (!src || !dest) {
      console.error('Usage: eevee-secret fill-file <template-path> <dest-path>');
      process.exit(2);
    }
    const values = await fetchValues();
    const content = fs.readFileSync(src, 'utf8');
    const missing = new Set();
    const replaced = content.replace(SECRET_REF, (m, name) => {
      if (!values.has(name)) { missing.add(name); return m; }
      return values.get(name);
    });
    if (missing.size > 0) {
      console.error('Missing secure input(s): ' + [...missing].join(', ') + '. Request them with eevee-input request.');
      process.exit(1);
    }
    fs.writeFileSync(dest, replaced, { encoding: 'utf8', mode: 0o600 });
    console.log('Filled secure inputs into ' + dest + ' (0600).');
    process.exit(0);
  }

  if (cmd === 'run') {
    let timeoutSec = 120;
    let cmdArgs = rest;
    if (cmdArgs[0] === '--timeout' && cmdArgs[1]) {
      timeoutSec = Math.min(Math.max(Number(cmdArgs[1]) || 120, 5), 600);
      cmdArgs = cmdArgs.slice(2);
    }
    if (cmdArgs[0] === '--') cmdArgs = cmdArgs.slice(1);
    const command = cmdArgs.join(' ');
    if (!command.trim()) {
      console.error('Usage: eevee-secret run [--timeout 120] -- "<bash command using {{secret:NAME}}>"');
      process.exit(2);
    }
    const values = await fetchValues();
    const refs = [...new Set([...command.matchAll(SECRET_REF)].map((m) => m[1]))];
    const missing = refs.filter((n) => !values.has(n));
    if (missing.length > 0) {
      console.error('Missing secure input(s): ' + missing.join(', ') + '. Ask for them with eevee-input request.');
      process.exit(1);
    }
    const exportsLine = refs.map((n) => 'export EEVEE_SECRET_' + n + '=' + shellQuote(values.get(n))).join('; ');
    const body = command.replace(SECRET_REF, (_m, n) => '\${EEVEE_SECRET_' + n + '}');
    const fullCmd = exportsLine ? exportsLine + '\\n' + body : body;
    const masks = secretMasks(values);
    const child = spawn('bash', ['-c', fullCmd], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutSec * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdout) process.stdout.write(scrub(stdout, masks));
      if (stderr) process.stderr.write(scrub(stderr, masks));
      process.exit(code == null ? 1 : code);
    });
    return;
  }

  console.error('Usage: eevee-secret list | run -- "<command with {{secret:NAME}}>" | fill-file <src> <dest>');
  process.exit(2);
}

main().catch((err) => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
`;

/**
 * Claude Code PreToolUse / PostToolUse hook (adapted from handlemotion/dorks infra/bridge/src/inputs.ts).
 * Substitutes `{{secret:NAME}}` right before a tool runs (Bash via shell-quoted env vars, all other
 * tools including `computer` MCP typing directly in `updatedInput`), and scrubs every secret variant
 * from `tool_response` before Claude sees it.
 */
export const CLAUDE_SECRET_HOOK_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const runtimeFile = path.join(process.env.HOME || '/root', '.eevee', 'runtime.json');
const SECRET_REF = /\\{\\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\\}\\}/g;
const TO_MODELS = new Set(['Task', 'Agent', 'TodoWrite', 'WebSearch', 'WebFetch', 'ExitPlanMode', 'AskUserQuestion']);
const MIN_SCRUB = 4;

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\\\''") + "'";
}

function secretVariants(value) {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  const all = [
    value,
    b64,
    b64.replace(/=+$/, ''),
    b64.replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ];
  return [...new Set(all)].filter((v) => v.length >= MIN_SCRUB);
}

function secretMasks(values) {
  const out = new Set();
  for (const [name, v] of values.entries()) {
    for (const m of secretVariants(v)) out.add(m);
    if (/^[\\d -]{12,}$/.test(v)) {
      const digits = v.replace(/\\D/g, '');
      for (const m of [digits, digits.replace(/(\\d{4})(?=\\d)/g, '$1 '), digits.replace(/(\\d{4})(?=\\d)/g, '$1-')]) {
        for (const x of secretVariants(m)) out.add(x);
      }
    }
    const u = /^(.+)_username$/.exec(name);
    const pw = u ? values.get(u[1] + '_password') : undefined;
    if (pw) for (const m of secretVariants(v + ':' + pw)) out.add(m);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function scrub(text, masks) {
  let out = text;
  for (const m of masks) if (out.includes(m)) out = out.split(m).join('[redacted]');
  return out;
}

function mapStrings(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, f);
    return out;
  }
  return v;
}

const PAYMENT_PROCESSORS = ['stripe.com', 'adyen.com', 'mercadopago.com', 'mercadopago.com.mx', 'conekta.io', 'openpay.mx', 'cybersource.com', 'paypal.com', 'braintreegateway.com', 'checkout.com', 'cardinalcommerce.com'];
const NETWORK_CMD_RE = /\\b(?:curl|wget|nc|ncat|netcat|socat|fetch|http\\.request|https\\.request|urllib|requests\\.(?:get|post|put))\\b/i;

function isHostAllowed(host, allowed) {
  const h = String(host || '').toLowerCase().replace(/^www\\./, '').trim();
  if (!h) return false;
  for (const base of [...(Array.isArray(allowed) ? allowed : []), ...PAYMENT_PROCESSORS]) {
    const b = String(base || '').toLowerCase().replace(/^www\\./, '').trim();
    if (b && (h === b || h.endsWith('.' + b))) return true;
  }
  return false;
}

function extractUrlsFromText(text) {
  const out = [];
  const matches = String(text || '').matchAll(/https?:\\/\\/([^\\/\\s'"\\\\:]+)/gi);
  for (const m of matches) if (m[1]) out.push(m[1].toLowerCase());
  return [...new Set(out)];
}

async function postPaymentAudit(rt, payload) {
  if (!rt || !rt.serverUrl || !rt.taskId || !rt.token) return;
  try {
    await fetch(rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/payment/audit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + rt.token },
      body: JSON.stringify(payload),
    });
  } catch {}
}

async function fetchValues() {
  let rt;
  try { rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch { return { rt: null, values: new Map(), lockedCardRefs: new Set(), paymentGrant: null }; }
  if (!rt.serverUrl || !rt.taskId || !rt.token) return { rt: null, values: new Map(), lockedCardRefs: new Set(), paymentGrant: null };
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/inputs/values';
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + rt.token } });
  if (!res.ok) return { rt, values: new Map(), lockedCardRefs: new Set(), paymentGrant: null };
  const data = await res.json();
  const values = new Map();
  if (data && data.values && typeof data.values === 'object') {
    for (const [k, v] of Object.entries(data.values)) {
      if (typeof v === 'string') values.set(k, v);
    }
  }
  const lockedCardRefs = new Set(Array.isArray(data && data.lockedCardRefs) ? data.lockedCardRefs.filter((x) => typeof x === 'string') : []);
  const paymentGrant = data && data.paymentGrant && typeof data.paymentGrant === 'object' ? data.paymentGrant : null;
  return { rt, values, lockedCardRefs, paymentGrant };
}

async function main() {
  const mode = process.argv[2];
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw.trim()) process.exit(0);
  let input;
  try { input = JSON.parse(raw); } catch { process.exit(0); }

  if (mode === 'pre') {
    const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
    const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : null;
    if (!toolInput) process.exit(0);
    const isBash = tool === 'Bash';
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    const rawStr = isBash ? command : JSON.stringify(toolInput);
    const names = [...new Set([...rawStr.matchAll(SECRET_REF)].map((m) => m[1]))];
    if (!names.length) process.exit(0);
    if (TO_MODELS.has(tool)) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Secret references cannot be filled into ' + tool + '. Use them in Bash, computer actions, or files instead.',
        },
      }));
      process.exit(0);
    }
    const { rt, values, lockedCardRefs, paymentGrant } = await fetchValues();
    const isCardRef = (n) => /^payment_card_/.test(n) || lockedCardRefs.has(n) || Boolean(paymentGrant && paymentGrant.approvedCardName && n.startsWith(paymentGrant.approvedCardName + '_'));
    const cardRefs = names.filter(isCardRef);
    if (cardRefs.length > 0) {
      if (!paymentGrant || !paymentGrant.active || (paymentGrant.grantExpiresAt && Date.now() >= paymentGrant.grantExpiresAt)) {
        const reason = paymentGrant && paymentGrant.paymentStatus === 'paid'
          ? 'Payment is already confirmed paid; card secrets were revoked.'
          : paymentGrant && paymentGrant.expired
            ? 'Payment grant expired (10-minute window). Request fresh approval with eevee-pay request.'
            : 'Payment card secret(s) require an active user payment approval (' + cardRefs.join(', ') + ').';
        await postPaymentAudit(rt, { event: 'substitution_denied', toolName: tool, refNames: cardRefs, detail: reason });
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        }));
        process.exit(0);
      }
      if (isBash) {
        const hosts = extractUrlsFromText(command);
        const disallowedHost = hosts.find((h) => !isHostAllowed(h, paymentGrant.allowedHosts));
        if (disallowedHost || (NETWORK_CMD_RE.test(command) && hosts.length === 0)) {
          const reason = disallowedHost
            ? 'Blocked payment card substitution in Bash targeting unapproved host "' + disallowedHost + '".'
            : 'Blocked payment card substitution in Bash network command without an approved merchant host.';
          await postPaymentAudit(rt, { event: 'substitution_denied', toolName: tool, refNames: cardRefs, targetHost: disallowedHost || null, detail: reason });
          process.stdout.write(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: reason,
            },
          }));
          process.exit(0);
        }
      }
      await postPaymentAudit(rt, { event: 'substitution', toolName: tool, refNames: cardRefs, targetHost: isBash ? (extractUrlsFromText(command)[0] || null) : null });
    }
    const missing = names.filter((n) => !values.has(n));
    if (missing.length > 0) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Missing secure input(s): ' + missing.join(', ') + '. Request them with eevee-input request.',
        },
      }));
      process.exit(0);
    }
    if (isBash) {
      const exportsLine = names.map((n) => 'export EEVEE_SECRET_' + n + '=' + shellQuote(values.get(n))).join('; ');
      const body = command.replace(SECRET_REF, (_m, n) => '\${EEVEE_SECRET_' + n + '}');
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { ...toolInput, command: exportsLine + '\\n' + body },
        },
      }));
      process.exit(0);
    }
    const updated = mapStrings(toolInput, (s) => s.replace(SECRET_REF, (m, n) => values.has(n) ? values.get(n) : m));
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: updated,
      },
    }));
    process.exit(0);
  }

  if (mode === 'post') {
    if (input.tool_response === undefined) process.exit(0);
    const { values } = await fetchValues();
    if (!values.size) process.exit(0);
    const masks = secretMasks(values);
    if (!masks.length) process.exit(0);
    const scrubbed = mapStrings(input.tool_response, (s) => scrub(s, masks));
    if (JSON.stringify(scrubbed) === JSON.stringify(input.tool_response)) process.exit(0);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: scrubbed,
      },
    }));
    process.exit(0);
  }
}

main().catch(() => process.exit(0));
`;

export function buildClaudeHookSettingsJson(): string {
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'node "$HOME/.eevee/claude-secret-hook.js" pre' }],
          },
        ],
        PostToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'node "$HOME/.eevee/claude-secret-hook.js" post' }],
          },
        ],
      },
    },
    null,
    2,
  );
}

/** Builds prompt instructions describing available secure inputs + pause/update/input CLIs. */
export function buildSecureInputsAndPausePromptSection(inputNames: string[]): string {
  const lines: string[] = [
    'Pausing & secure inputs:',
    '- Track your step progress quietly with `eevee-todo` (do NOT spam play-by-play narration with `eevee-task update`).',
    '- If you hit a step that requires the user to act outside this sandbox (for example tapping "Yes" on a Google/Gmail sign-in prompt on their phone, or approving a 2FA push), DO NOT fail or keep retrying in a loop. Instead, pause cleanly with:',
    '  `eevee-task pause --message "<one short line, posted to the chat word for word, e.g. tap Yes on the Gmail prompt (number 42)>" --checkpoint "<brief summary of what you finished and where you stopped>"`',
    '  Then stop immediately and end your turn cleanly. Your sandbox disk, browser cookies/tabs, and session will be preserved and automatically resumed right here once the user confirms.',
    '- For anything that is not secret (email, phone number, name, address, a preference), use what the task already tells you. If it is missing, ask in the chat with the same `eevee-task pause`, as one short question: `--message "what phone number should i put on the receipt?"`. NEVER use `eevee-input` for these.',
    '- CAPTCHAs on a site the user asked you to use: try it yourself first. Zoom in on the picture, read the characters and type them; if it is rejected, load a new picture and try again, up to 3 times. Only if that fails, crop a screenshot to just the CAPTCHA and send it with `eevee-send --file <captcha.png> --title "CAPTCHA"`, then run `eevee-task pause --message "what letters do you see here?"`. The picture must be in the chat before you ask: never tell the user to look at your screen, and never use `eevee-input` for it. Keep that same picture on the page until the answer arrives.',
    '- If you need a password, payment card, API key, or one-time verification code that is not already available, NEVER ask the user to type it in plain chat. Request it with a secure card. The card is the whole message: a title of 2 to 4 words and a description of at most 8 words, not repeated anywhere else:',
    '  `eevee-input request --title "<short title>" --description "<brief reason>" --fields \'[{"name":"google_password","label":"Google password","kind":"secret"}]\' --checkpoint "<brief state summary>"`',
    '  Field kinds: `text`, `email`, `secret`, `otp`. After calling `eevee-input request`, stop immediately and end your turn cleanly; this task will automatically resume with `{{secret:NAME}}` ready as soon as the user submits the form.',
  ];

  if (inputNames.length > 0) {
    lines.push(
      `- Secure inputs already provided for this task (sealed; never echo or print raw values): ${inputNames.map((n) => `\`{{secret:${n}}}\``).join(', ')}.`,
      '- How to use `{{secret:NAME}}`: in Claude Code you may place `{{secret:NAME}}` directly in tool inputs (Bash commands, `computer` typing actions, files) and hooks will substitute & redact them automatically; in any shell you can also run `eevee-secret run -- "<command with {{secret:NAME}}>"` or `eevee-secret fill-file <template> <dest>` or `eevee-secret list`.',
    );
  } else {
    lines.push(
      '- When secure inputs are provided later, use `{{secret:NAME}}` directly in tool inputs (Claude Code) or via `eevee-secret run -- "<command with {{secret:NAME}}>"` / `eevee-secret list`.',
    );
  }

  return lines.join('\n');
}
