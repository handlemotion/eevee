import {
  TASK_ARTIFACT_MARKER,
  TASK_PAUSE_MARKER,
  TASK_TITLE_MARKER,
  TASK_TODO_MARKER,
  TASK_UPDATE_MARKER,
} from '@eevee/shared';

/**
 * Task-scoped `eevee-todo` CLI.
 * Uses `EEVEE_TASK_DIR` so concurrent tasks on a shared VPS never overwrite each other's todos.
 */
export const EEVEE_TODO_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const file = path.join(dir, 'todos.json');
fs.mkdirSync(dir, { recursive: true });
function load() {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d) ? d : []; } catch { return []; }
}
function save(steps) {
  fs.writeFileSync(file, JSON.stringify(steps), 'utf8');
  console.log(${JSON.stringify(TASK_TODO_MARKER)} + JSON.stringify(steps));
}
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'set') {
  const raw = rest.join(' ').trim();
  const parsed = JSON.parse(raw || '[]');
  const list = (Array.isArray(parsed) ? parsed : []).map((s) => ({
    content: String(s.content || s.title || '').trim(),
    status: ['pending', 'in_progress', 'completed'].includes(String(s.status || '').toLowerCase()) ? String(s.status).toLowerCase() : 'pending',
  })).filter((s) => s.content);
  save(list);
  process.exit(0);
}
if (cmd === 'add') {
  const steps = load();
  let status = 'pending';
  const parts = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--status' && rest[i + 1]) { status = rest[++i]; } else { parts.push(rest[i]); }
  }
  const content = parts.join(' ').trim();
  if (!content) { console.error('Usage: eevee-todo add "<content>" [--status pending|in_progress|completed]'); process.exit(2); }
  steps.push({ content, status });
  save(steps);
  process.exit(0);
}
if (cmd === 'update') {
  const steps = load();
  const idx = Number(rest[0]) - 1;
  const status = String(rest[1] || '').toLowerCase();
  if (!Number.isInteger(idx) || idx < 0 || idx >= steps.length) { console.error('Invalid step index'); process.exit(2); }
  if (status === 'deleted') { steps.splice(idx, 1); } else {
    if (['pending', 'in_progress', 'completed'].includes(status)) steps[idx].status = status;
    const nextContent = rest.slice(2).join(' ').trim();
    if (nextContent) steps[idx].content = nextContent;
  }
  save(steps);
  process.exit(0);
}
if (cmd === 'title') {
  const title = rest.join(' ').trim();
  if (!title) { console.error('Usage: eevee-todo title "<short title>"'); process.exit(2); }
  console.log(${JSON.stringify(TASK_TITLE_MARKER)} + JSON.stringify({ title }));
  process.exit(0);
}
if (cmd === 'list') {
  console.log(JSON.stringify(load(), null, 2));
  process.exit(0);
}
console.error('Usage: eevee-todo set <json> | add "<text>" | update <1-based-index> <status> | title "<short title>" | list');
process.exit(2);
`;

export const EEVEE_ARTIFACT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] !== 'save') {
  console.error('Usage: eevee-artifact save --kind doc|table|image|pdf|file --title "..." [--summary "..."] [--id "..."] [--file /path | --content "..."] [--send] [--caption "..."]');
  process.exit(2);
}
let kind = 'doc', title = '', summary = '', id = '', filePath = '', content = '', mimeType = '', sendToChat = false, caption = '';
for (let i = 1; i < args.length; i++) {
  const flag = args[i];
  const val = args[i + 1] ?? '';
  if (flag === '--kind') { kind = val; i++; }
  else if (flag === '--title') { title = val; i++; }
  else if (flag === '--summary') { summary = val; i++; }
  else if (flag === '--id') { id = val; i++; }
  else if (flag === '--file') { filePath = val; i++; }
  else if (flag === '--content') { content = val; i++; }
  else if (flag === '--mime') { mimeType = val; i++; }
  else if (flag === '--caption') { caption = val; i++; }
  else if (flag === '--send' || flag === '--send-to-chat') { sendToChat = true; }
}
if (!title && filePath) title = path.basename(filePath);
if (!title) { console.error('--title is required'); process.exit(2); }
const MAX_TEXT_LEN = 450000;
const MAX_IMAGE_LEN = 880000;
const MAX_BINARY_BYTES = 10 * 1024 * 1024;
function guessMime(ext, k) {
  if (k === 'pdf' || ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.pkpass') return 'application/vnd.apple.pkpass';
  if (ext === '.ics') return 'text/calendar';
  if (ext === '.csv') return 'text/csv';
  if (ext === '.json') return 'application/json';
  if (ext === '.txt' || ext === '.md') return 'text/plain';
  if (ext === '.zip') return 'application/zip';
  return 'application/octet-stream';
}
function compressImageIfNeeded(srcPath, rawBuf, currentMime) {
  if (('data:' + currentMime + ';base64,' + rawBuf.toString('base64')).length <= MAX_IMAGE_LEN) {
    return { buf: rawBuf, mime: currentMime };
  }
  const { execFileSync } = require('node:child_process');
  const os = require('node:os');
  const tmpOut = path.join(os.tmpdir(), 'eevee-img-' + crypto.randomBytes(6).toString('hex') + '.jpg');
  try {
    const pyScript = [
      'import sys',
      'from PIL import Image',
      'im = Image.open(sys.argv[1]).convert("RGB")',
      'max_dim = int(sys.argv[3])',
      'if max(im.size) > max_dim: im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)',
      'im.save(sys.argv[2], "JPEG", quality=int(sys.argv[4]), optimize=True)',
    ].join('; ');
    for (const [maxDim, quality] of [[1600, 86], [1400, 78], [1200, 70]]) {
      try {
        execFileSync('python3', ['-c', pyScript, srcPath, tmpOut, String(maxDim), String(quality)], { stdio: 'ignore', timeout: 8000 });
        const outBuf = fs.readFileSync(tmpOut);
        if (('data:image/jpeg;base64,' + outBuf.toString('base64')).length <= MAX_IMAGE_LEN) {
          return { buf: outBuf, mime: 'image/jpeg' };
        }
      } catch {}
    }
    for (const [scale, q] of ['1600:-2', '1280:-2'].map((s, i) => [s, i === 0 ? '4' : '6'])) {
      try {
        execFileSync('ffmpeg', ['-y', '-i', srcPath, '-vf', "scale='min(" + scale.split(':')[0] + ",iw)':-2", '-q:v', q, tmpOut], { stdio: 'ignore', timeout: 8000 });
        const outBuf = fs.readFileSync(tmpOut);
        if (('data:image/jpeg;base64,' + outBuf.toString('base64')).length <= MAX_IMAGE_LEN) {
          return { buf: outBuf, mime: 'image/jpeg' };
        }
      } catch {}
    }
  } finally {
    try { fs.unlinkSync(tmpOut); } catch {}
  }
  return { buf: rawBuf, mime: currentMime };
}
let sizeBytes = 0;
if (filePath) {
  const buf = fs.readFileSync(filePath);
  sizeBytes = buf.length;
  const ext = path.extname(filePath).toLowerCase();
  if (kind === 'image' || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) {
    kind = 'image';
    const rawMime = mimeType || guessMime(ext, kind);
    const finalImg = rawMime === 'image/svg+xml' ? { buf, mime: rawMime } : compressImageIfNeeded(filePath, buf, rawMime);
    mimeType = finalImg.mime;
    sizeBytes = finalImg.buf.length;
    content = 'data:' + mimeType + ';base64,' + finalImg.buf.toString('base64');
  } else if (kind === 'pdf' || kind === 'file' || ['.pdf', '.pkpass', '.zip', '.docx', '.xlsx', '.ics'].includes(ext)) {
    if (buf.length > MAX_BINARY_BYTES) {
      console.error('File exceeds 10 MB limit (' + Math.round(buf.length / 1024 / 1024) + ' MB).');
      process.exit(2);
    }
    mimeType = mimeType || guessMime(ext, kind);
    kind = 'file';
    content = 'data:' + mimeType + ';base64,' + buf.toString('base64');
  } else {
    content = buf.toString('utf8');
  }
}
if (!content) { console.error('--content or --file is required'); process.exit(2); }
if (kind === 'pdf') {
  kind = 'file';
  if (!mimeType) mimeType = 'application/pdf';
}
if (kind === 'image' || content.startsWith('data:image/')) {
  if (content.length > MAX_IMAGE_LEN) {
    console.error('Image artifact exceeds max size (~650 KB) even after compression; crop tighter around the subject and retry.');
    process.exit(2);
  }
} else if (!content.startsWith('data:') && content.length > MAX_TEXT_LEN) {
  content = content.slice(0, MAX_TEXT_LEN);
}
if (!sizeBytes) sizeBytes = Buffer.byteLength(content, 'utf8');
const payload = {
  id: id || crypto.randomBytes(6).toString('hex'),
  kind,
  title,
  ...(summary ? { summary } : {}),
  ...(mimeType ? { mimeType } : {}),
  ...(sizeBytes ? { sizeBytes } : {}),
  ...(sendToChat ? { sendToChat: true } : {}),
  ...(caption ? { caption } : {}),
  content,
};

function loadRuntime() {
  const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'));
  } catch {
    return {
      serverUrl: process.env.EEVEE_SERVER_URL || '',
      taskId: process.env.EEVEE_TASK_ID || '',
      token: process.env.EEVEE_TASK_TOKEN || '',
    };
  }
}

async function saveArtifact() {
  const rt = loadRuntime();
  if (rt && rt.serverUrl && rt.taskId && rt.token) {
    const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/artifacts';
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + rt.token },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        console.log('Saved ' + kind + ' artifact: ' + title + ' (id: ' + payload.id + ')' + (sendToChat ? ' and sent to chat.' : ''));
        process.exit(0);
      }
      const errTxt = await res.text().catch(() => '');
      console.error('eevee-artifact upload failed (' + res.status + '): ' + errTxt.slice(0, 200));
      if (content.startsWith('data:') && kind === 'file') process.exit(1);
    } catch {}
  }
  console.log(${JSON.stringify(TASK_ARTIFACT_MARKER)} + JSON.stringify(payload));
}

saveArtifact();
`;

/**
 * Convenience CLI to send a downloaded PDF, image, or file straight into Eevee chat.
 */
export const EEVEE_SEND_CLI = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const args = process.argv.slice(2);
let filePath = '', title = '', caption = '', kind = '', mime = '';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if ((a === '--file' || a === '-f') && args[i + 1] !== undefined) filePath = args[++i];
  else if ((a === '--title' || a === '-t') && args[i + 1] !== undefined) title = args[++i];
  else if ((a === '--caption' || a === '-c') && args[i + 1] !== undefined) caption = args[++i];
  else if (a === '--kind' && args[i + 1] !== undefined) kind = args[++i];
  else if (a === '--mime' && args[i + 1] !== undefined) mime = args[++i];
}
if (!filePath) {
  console.error('Usage: eevee-send --file /path/to/file [--title "Tickets.pdf"] [--caption "Here are your tickets"]');
  process.exit(2);
}
const ext = path.extname(filePath).toLowerCase();
if (!kind) {
  kind = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext) ? 'image' : ext === '.pdf' ? 'pdf' : 'file';
}
const finalTitle = title || path.basename(filePath);
const cliArgs = ['save', '--kind', kind, '--title', finalTitle, '--file', filePath, '--send'];
if (caption) cliArgs.push('--caption', caption);
if (mime) cliArgs.push('--mime', mime);
execFileSync('eevee-artifact', cliArgs, { stdio: 'inherit' });
`;

/**
 * Task-scoped `eevee-vault` CLI (zero-exposure metadata only).
 * Lists saved Vault items and their `{{secret:...}}` ref names without EVER exposing raw values.
 */
export const EEVEE_VAULT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const file = path.join(dir, 'vault.json');
let data = { items: [] };
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const [cmd, name] = process.argv.slice(2);
if (cmd === 'list') {
  console.log(JSON.stringify(data.items.map((i) => ({
    name: i.name,
    title: i.title,
    kind: i.kind,
    url: i.url || null,
    ...(i.kind === 'card' && i.last4 ? { last4: i.last4 } : {}),
    fields: Array.isArray(i.fields) ? i.fields : Object.keys(i.values || {}),
    refs: Array.isArray(i.refs) ? i.refs.map((r) => '{{secret:' + r + '}}') : [],
    ...(i.kind === 'card' ? { requiresPaymentApproval: true } : {}),
  })), null, 2));
  process.exit(0);
}
if (cmd === 'get' || cmd === 'field') {
  const item = data.items.find((i) => i.name === name);
  if (item && item.kind === 'card') {
    console.error('Vault card values are sealed and never readable by the task worker. Run \`eevee-pay request --merchant "..." --amount "..." --description "..." --card ' + item.name + '\` to ask the user to approve payment, then fill checkout fields with blind \`{{secret:' + item.name + '_number}}\` / \`{{secret:payment_card_number}}\` refs.');
  } else {
    console.error('Vault values are sealed and never printed to stdout. Use blind \`{{secret:<ref>}}\` placeholders directly in tool inputs or \`eevee-secret run\` (run \`eevee-vault list\` to see ref names).');
  }
  process.exit(1);
}
console.error('Usage: eevee-vault list');
process.exit(2);
`;

/**
 * Task-scoped `eevee-pay` CLI (Hark-style payment approval gate).
 * Pauses the task on the current checkout page and shows an inline Payment Approval card
 * in Eevee chat. Only after the owner clicks Approve & Pay are the saved Vault card fields
 * unlocked as blind `{{secret:...}}` refs for this task.
 */
export const EEVEE_PAY_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const checkpointFile = path.join(dir, 'checkpoint.json');

function loadRuntime() {
  try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch {
    return { serverUrl: process.env.EEVEE_SERVER_URL || '', taskId: process.env.EEVEE_TASK_ID || '', token: process.env.EEVEE_TASK_TOKEN || '' };
  }
}

async function postRuntime(rt, subpath, payload) {
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + subpath;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + rt.token },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => '');
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) {
    console.error('eevee-pay failed (' + res.status + '): ' + (data.message || text.slice(0, 240)));
    process.exit(1);
  }
  return data;
}

function writeHoldAliveLease(holdAliveUntil, taskId) {
  const leaseFile = process.env.EEVEE_HOLD_ALIVE_FILE;
  if (!leaseFile) return;
  try {
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true });
    fs.writeFileSync(leaseFile, JSON.stringify({ holdAliveUntil, taskId, reason: 'awaiting_bank', updatedAt: Date.now() }), 'utf8');
  } catch {}
}

function startBackgroundHeartbeat(rt, durationSec) {
  const maxMs = Math.min(Math.max(durationSec * 1000, 30000), 360000);
  const script = [
    'const fs = require("node:fs");',
    'const endAt = Date.now() + ' + maxMs + ';',
    'const taskDir = ' + JSON.stringify(dir) + ';',
    'const url = ' + JSON.stringify(rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/heartbeat') + ';',
    'const token = ' + JSON.stringify(rt.token) + ';',
    'async function beat() {',
    '  if (Date.now() >= endAt || !fs.existsSync(taskDir)) process.exit(0);',
    '  try { await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ reason: "awaiting_bank" }) }); } catch {}',
    '}',
    'setInterval(beat, 25000);',
    'beat();',
  ].join('\\n');
  try {
    const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {}
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) {
    console.error('Eevee task runtime credentials are not configured.');
    process.exit(1);
  }

  if (cmd === 'confirm') {
    let receipt = '', amount = '', requestId = '';
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === '--receipt' || a === '-r') && rest[i + 1] !== undefined) receipt = rest[++i];
      else if ((a === '--amount' || a === '-a') && rest[i + 1] !== undefined) amount = rest[++i];
      else if (a === '--request-id' && rest[i + 1] !== undefined) requestId = rest[++i];
    }
    const data = await postRuntime(rt, '/payment/confirm', {
      ...(receipt ? { receipt } : {}),
      ...(amount ? { amount } : {}),
      ...(requestId ? { requestId } : {}),
    });
    console.log('Payment confirmed paid' + (receipt ? ' (receipt: ' + receipt + ')' : '') + '. Revoked ' + (data.revokedCount ?? 0) + ' card secret(s).');
    process.exit(0);
  }

  if (cmd === 'fail') {
    let reason = '', requestId = '';
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === '--reason' || a === '-r') && rest[i + 1] !== undefined) reason = rest[++i];
      else if (a === '--request-id' && rest[i + 1] !== undefined) requestId = rest[++i];
    }
    const data = await postRuntime(rt, '/payment/fail', {
      ...(reason ? { reason } : {}),
      ...(requestId ? { requestId } : {}),
    });
    console.log('Payment marked failed' + (reason ? ' (' + reason + ')' : '') + '. Revoked ' + (data.revokedCount ?? 0) + ' card secret(s).');
    process.exit(0);
  }

  if (cmd === 'wait-bank') {
    let bank = '', message = '', timeout = 300, requestId = '';
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if ((a === '--bank' || a === '-b') && rest[i + 1] !== undefined) bank = rest[++i];
      else if ((a === '--message' || a === '-m') && rest[i + 1] !== undefined) message = rest[++i];
      else if ((a === '--timeout' || a === '-t') && rest[i + 1] !== undefined) timeout = Number(rest[++i]) || 300;
      else if (a === '--request-id' && rest[i + 1] !== undefined) requestId = rest[++i];
    }
    const clampedTimeout = Math.min(Math.max(Math.round(timeout), 60), 360);
    const data = await postRuntime(rt, '/payment/wait-bank', {
      ...(bank ? { bankName: bank } : {}),
      ...(message ? { message } : {}),
      timeoutSeconds: clampedTimeout,
      ...(requestId ? { requestId } : {}),
    });
    const holdAliveUntil = typeof data.holdAliveUntil === 'number' ? data.holdAliveUntil : Date.now() + clampedTimeout * 1000;
    writeHoldAliveLease(holdAliveUntil, rt.taskId);
    startBackgroundHeartbeat(rt, clampedTimeout);
    console.log('Bank approval alert sent (' + (bank || 'bank app') + '). Keep-alive lease active for ' + clampedTimeout + 's. Keep Chrome open and poll the checkout page every 4-5s until 3DS redirects to order confirmation, then run \`eevee-pay confirm --receipt "<order #>"\`. If an OTP code is required instead, call \`eevee-input request\` with kind "otp".');
    process.exit(0);
  }

  if (cmd !== 'request') {
    console.error('Usage: eevee-pay request ... | wait-bank --bank "<bank>" --message "<msg>" [--timeout 300] | confirm --receipt "<order #>" [--amount "<final>"] | fail --reason "<reason>"');
    process.exit(2);
  }
  let merchant = '', merchantUrl = '', checkoutUrl = '', amount = '', description = '', metaLabel = '', metaSublabel = '', itemsRaw = '', ctaVerb = '', cardName = '', checkpoint = '', pause = true;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if ((a === '--merchant' || a === '-m') && rest[i + 1] !== undefined) merchant = rest[++i];
    else if (a === '--url' && rest[i + 1] !== undefined) merchantUrl = rest[++i];
    else if (a === '--checkout-url' && rest[i + 1] !== undefined) checkoutUrl = rest[++i];
    else if ((a === '--amount' || a === '-a') && rest[i + 1] !== undefined) amount = rest[++i];
    else if ((a === '--description' || a === '-d') && rest[i + 1] !== undefined) description = rest[++i];
    else if (a === '--meta' && rest[i + 1] !== undefined) metaLabel = rest[++i];
    else if (a === '--submeta' && rest[i + 1] !== undefined) metaSublabel = rest[++i];
    else if (a === '--items' && rest[i + 1] !== undefined) itemsRaw = rest[++i];
    else if (a === '--verb' && rest[i + 1] !== undefined) ctaVerb = rest[++i];
    else if ((a === '--card' || a === '-c') && rest[i + 1] !== undefined) cardName = rest[++i];
    else if (a === '--checkpoint' && rest[i + 1] !== undefined) checkpoint = rest[++i];
    else if (a === '--no-pause') pause = false;
  }
  if (!merchant || !amount) {
    console.error('--merchant and --amount are required.');
    process.exit(2);
  }
  let items;
  if (itemsRaw) {
    try { items = JSON.parse(itemsRaw); } catch {
      console.error('--items must be a valid JSON array of {label, value, muted?}.');
      process.exit(2);
    }
  }
  const cpSummary = checkpoint || ('Ready to pay ' + amount + ' at ' + merchant + (description ? ' (' + description + ')' : ''));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(checkpointFile, JSON.stringify({ summary: cpSummary, pauseMessage: 'Approve payment: ' + amount + ' at ' + merchant, savedAt: Date.now() }, null, 2), 'utf8');

  const payload = {
    merchant,
    ...(merchantUrl ? { merchantUrl } : {}),
    ...(checkoutUrl ? { checkoutUrl } : {}),
    amount,
    ...(description ? { description } : {}),
    ...(metaLabel ? { metaLabel } : {}),
    ...(metaSublabel ? { metaSublabel } : {}),
    ...(Array.isArray(items) ? { items } : {}),
    ...(ctaVerb ? { ctaVerb } : {}),
    ...(cardName ? { cardName } : {}),
    checkpoint: cpSummary,
    pause,
  };
  const data = await postRuntime(rt, '/payment-approval', payload);
  const req = data.request || {};
  if (pause) {
    console.log(${JSON.stringify(TASK_PAUSE_MARKER)} + JSON.stringify({
      message: 'Waiting for payment approval: ' + amount + ' at ' + merchant,
      kind: 'input',
      inputRequestId: req.id || undefined,
      checkpoint: cpSummary,
    }));
  }
  console.log('Payment approval card sent (id: ' + (req.id || 'unknown') + ', grantId: ' + ((req.payment && req.payment.paymentGrantId) || req.id || 'unknown') + '). Stop immediately and end your turn cleanly while keeping the checkout page open; this task will automatically resume here with a 10-minute single-checkout grant as soon as the user approves.');
  process.exit(0);
}
main().catch((err) => { console.error(err && err.message ? err.message : String(err)); process.exit(1); });
`;

export const EEVEE_TASK_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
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
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + rt.token },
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
    if (!message) { console.error('Usage: eevee-task update "<short message>"'); process.exit(2); }
    await postRuntime('/update', { message, kind: 'progress' });
    console.log(${JSON.stringify(TASK_UPDATE_MARKER)} + JSON.stringify({ message, kind: 'progress' }));
    process.exit(0);
  }
  if (cmd === 'pause') {
    let message = '', checkpoint = '', nextStep = '';
    const positional = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if ((arg === '--message' || arg === '-m') && rest[i + 1] !== undefined) message = rest[++i];
      else if ((arg === '--checkpoint' || arg === '-c') && rest[i + 1] !== undefined) checkpoint = rest[++i];
      else if ((arg === '--next' || arg === '-n') && rest[i + 1] !== undefined) nextStep = rest[++i];
      else positional.push(arg);
    }
    if (!message) message = positional.join(' ').trim();
    if (!message) { console.error('Usage: eevee-task pause --message "<what user should do>"'); process.exit(2); }
    fs.mkdirSync(dir, { recursive: true });
    const cpObj = { summary: checkpoint || message, ...(nextStep ? { nextStep } : {}), pauseMessage: message, savedAt: Date.now() };
    fs.writeFileSync(checkpointFile, JSON.stringify(cpObj, null, 2), 'utf8');
    await postRuntime('/pause', { message, kind: 'action', checkpoint: cpObj.summary, ...(nextStep ? { nextStep } : {}) });
    console.log(${JSON.stringify(TASK_PAUSE_MARKER)} + JSON.stringify({ message, kind: 'action', checkpoint: cpObj.summary }));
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
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const checkpointFile = path.join(dir, 'checkpoint.json');

function loadRuntime() {
  try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch {
    return { serverUrl: process.env.EEVEE_SERVER_URL || '', taskId: process.env.EEVEE_TASK_ID || '', token: process.env.EEVEE_TASK_TOKEN || '' };
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'request') { console.error('Usage: eevee-input request --title "<title>" --fields \\'[...]\\''); process.exit(2); }
  let title = '', description = '', fieldsRaw = '', linkLabel = '', linkUrl = '', checkpoint = '', pause = true;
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
  if (!title || !fieldsRaw) { console.error('--title and --fields JSON array are required.'); process.exit(2); }
  let fields;
  try { fields = JSON.parse(fieldsRaw); } catch { console.error('--fields must be valid JSON.'); process.exit(2); }
  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) { console.error('Eevee task runtime credentials are not configured.'); process.exit(1); }
  if (checkpoint) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(checkpointFile, JSON.stringify({ summary: checkpoint, pauseMessage: title, savedAt: Date.now() }, null, 2), 'utf8');
  }
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/inputs';
  const payload = { title, ...(description ? { description } : {}), fields, ...(linkLabel && linkUrl ? { link: { label: linkLabel, url: linkUrl } } : {}), ...(checkpoint ? { checkpoint } : {}), pause };
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + rt.token }, body: JSON.stringify(payload) });
  const text = await res.text().catch(() => '');
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) { console.error('eevee-input failed (' + res.status + '): ' + (data.message || text.slice(0, 240))); process.exit(1); }
  const req = data.request || {};
  const refs = Array.isArray(req.fields) ? req.fields.map((f) => '{{secret:' + f.name + '}}').join(', ') : '';
  if (pause) {
    console.log(${JSON.stringify(TASK_PAUSE_MARKER)} + JSON.stringify({ message: 'Waiting for secure input: ' + title, kind: 'input', inputRequestId: req.id || undefined, ...(checkpoint ? { checkpoint } : {}) }));
  }
  console.log('Secure input request created (id: ' + (req.id || 'unknown') + '). Once provided, use ' + refs + '. Stop immediately and end your turn cleanly; this task will automatically resume here as soon as the user submits the form.');
  process.exit(0);
}
main().catch((err) => { console.error(err && err.message ? err.message : String(err)); process.exit(1); });
`;

export const EEVEE_SECRET_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const SECRET_REF = /\\{\\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\\}\\}/g;
const MIN_SCRUB = 4;

function loadRuntime() {
  try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')); } catch {
    return { serverUrl: process.env.EEVEE_SERVER_URL || '', taskId: process.env.EEVEE_TASK_ID || '', token: process.env.EEVEE_TASK_TOKEN || '' };
  }
}
function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\\\''") + "'"; }
function secretVariants(value) {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  return [...new Set([value, b64, b64.replace(/=+$/, ''), b64.replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])].filter((v) => v.length >= MIN_SCRUB);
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
function scrub(text, masks) { let out = text; for (const m of masks) if (out.includes(m)) out = out.split(m).join('[redacted]'); return out; }
async function fetchValues() {
  const rt = loadRuntime();
  if (!rt.serverUrl || !rt.taskId || !rt.token) return new Map();
  const url = rt.serverUrl.replace(/\\/+$/, '') + '/v1/task-runtime/' + encodeURIComponent(rt.taskId) + '/inputs/values';
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + rt.token } });
  if (!res.ok) throw new Error('Could not fetch secure inputs (HTTP ' + res.status + ')');
  const data = await res.json();
  const map = new Map();
  if (data && data.values && typeof data.values === 'object') {
    for (const [k, v] of Object.entries(data.values)) if (typeof v === 'string') map.set(k, v);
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
    if (!src || !dest) { console.error('Usage: eevee-secret fill-file <template-path> <dest-path>'); process.exit(2); }
    const values = await fetchValues();
    const content = fs.readFileSync(src, 'utf8');
    const missing = new Set();
    const replaced = content.replace(SECRET_REF, (m, name) => { if (!values.has(name)) { missing.add(name); return m; } return values.get(name); });
    if (missing.size > 0) { console.error('Missing secure input(s): ' + [...missing].join(', ')); process.exit(1); }
    fs.writeFileSync(dest, replaced, { encoding: 'utf8', mode: 0o600 });
    console.log('Filled secure inputs into ' + dest + ' (0600).');
    process.exit(0);
  }
  if (cmd === 'run') {
    let timeoutSec = 120, cmdArgs = rest;
    if (cmdArgs[0] === '--timeout' && cmdArgs[1]) { timeoutSec = Math.min(Math.max(Number(cmdArgs[1]) || 120, 5), 600); cmdArgs = cmdArgs.slice(2); }
    if (cmdArgs[0] === '--') cmdArgs = cmdArgs.slice(1);
    const command = cmdArgs.join(' ');
    if (!command.trim()) { console.error('Usage: eevee-secret run -- "<bash command using {{secret:NAME}}>"'); process.exit(2); }
    const values = await fetchValues();
    const refs = [...new Set([...command.matchAll(SECRET_REF)].map((m) => m[1]))];
    const missing = refs.filter((n) => !values.has(n));
    if (missing.length > 0) { console.error('Missing secure input(s): ' + missing.join(', ')); process.exit(1); }
    const exportsLine = refs.map((n) => 'export EEVEE_SECRET_' + n + '=' + shellQuote(values.get(n))).join('; ');
    const body = command.replace(SECRET_REF, (_m, n) => '\${EEVEE_SECRET_' + n + '}');
    const fullCmd = exportsLine ? exportsLine + '\\n' + body : body;
    const masks = secretMasks(values);
    const child = spawn('bash', ['-c', fullCmd], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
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
main().catch((err) => { console.error(err && err.message ? err.message : String(err)); process.exit(1); });
`;

export const CLAUDE_SECRET_HOOK_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const runtimeFile = path.join(dir, 'runtime.json');
const SECRET_REF = /\\{\\{secret:([A-Za-z][A-Za-z0-9_]{0,63})\\}\\}/g;
const TO_MODELS = new Set(['Task', 'Agent', 'TodoWrite', 'WebSearch', 'WebFetch', 'ExitPlanMode', 'AskUserQuestion']);
const MIN_SCRUB = 4;

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\\\''") + "'"; }
function secretVariants(value) {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  return [...new Set([value, b64, b64.replace(/=+$/, ''), b64.replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])].filter((v) => v.length >= MIN_SCRUB);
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
function scrub(text, masks) { let out = text; for (const m of masks) if (out.includes(m)) out = out.split(m).join('[redacted]'); return out; }
function mapStrings(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === 'object') { const out = {}; for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, f); return out; }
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
    for (const [k, v] of Object.entries(data.values)) if (typeof v === 'string') values.set(k, v);
  }
  const lockedCardRefs = new Set(Array.isArray(data && data.lockedCardRefs) ? data.lockedCardRefs.filter((x) => typeof x === 'string') : []);
  const paymentGrant = data && data.paymentGrant && typeof data.paymentGrant === 'object' ? data.paymentGrant : null;
  return { rt, values, lockedCardRefs, paymentGrant };
}
const FORBIDDEN_SECRET_PROBE = /(?:runtime\\.json|\\/inputs\\/values|claude-secret-hook)/i;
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
    if ((isBash || tool === 'Read' || tool === 'Grep') && FORBIDDEN_SECRET_PROBE.test(rawStr)) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Direct access to task secret runtime files/endpoints is blocked. Use blind {{secret:NAME}} references instead.' } }));
      process.exit(0);
    }
    const names = [...new Set([...rawStr.matchAll(SECRET_REF)].map((m) => m[1]))];
    if (!names.length) process.exit(0);
    if (TO_MODELS.has(tool)) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Secret references cannot be filled into ' + tool + '.' } }));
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
            : 'Payment card secret(s) require an active user payment approval (' + cardRefs.join(', ') + '). Run \`eevee-pay request --merchant "..." --amount "..." --description "..."\` and wait for approval.';
        await postPaymentAudit(rt, { event: 'substitution_denied', toolName: tool, refNames: cardRefs, detail: reason });
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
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
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
          process.exit(0);
        }
      }
      await postPaymentAudit(rt, { event: 'substitution', toolName: tool, refNames: cardRefs, targetHost: isBash ? (extractUrlsFromText(command)[0] || null) : null });
    }
    const locked = names.filter((n) => !values.has(n) && (lockedCardRefs.has(n) || /^payment_card_/.test(n)));
    if (locked.length > 0) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Payment card secret(s) require explicit user approval first (' + locked.join(', ') + '). Run \`eevee-pay request --merchant "..." --amount "..." --description "..."\` and wait for approval.' } }));
      process.exit(0);
    }
    const missing = names.filter((n) => !values.has(n));
    if (missing.length > 0) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Missing secure input(s): ' + missing.join(', ') + '. Request them with eevee-input request.' } }));
      process.exit(0);
    }
    if (isBash) {
      const exportsLine = names.map((n) => 'export EEVEE_SECRET_' + n + '=' + shellQuote(values.get(n))).join('; ');
      const body = command.replace(SECRET_REF, (_m, n) => '\${EEVEE_SECRET_' + n + '}');
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...toolInput, command: exportsLine + '\\n' + body } } }));
      process.exit(0);
    }
    const updated = mapStrings(toolInput, (s) => s.replace(SECRET_REF, (m, n) => values.has(n) ? values.get(n) : m));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated } }));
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
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: scrubbed } }));
    process.exit(0);
  }
}
main().catch(() => process.exit(0));
`;

export function buildClaudeHookSettingsJson(hookScriptPath: string): string {
  const quoted = JSON.stringify(hookScriptPath);
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node ${quoted} pre` }] }],
        PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node ${quoted} post` }] }],
      },
    },
    null,
    2,
  );
}
