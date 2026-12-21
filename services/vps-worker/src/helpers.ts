import { TASK_ARTIFACT_MARKER, TASK_TITLE_MARKER, TASK_TODO_MARKER } from '@eevee/shared';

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
  console.error('Usage: eevee-artifact save --kind doc|table|image|file --title "..." [--summary "..."] [--id "..."] [--file /path | --content "..."]');
  process.exit(2);
}
let kind = 'doc', title = '', summary = '', id = '', filePath = '', content = '', mimeType = '';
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
}
if (!title) { console.error('--title is required'); process.exit(2); }
if (filePath) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (kind === 'image' || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) {
    kind = 'image';
    const mime = mimeType || (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.svg' ? 'image/svg+xml' : 'image/png');
    mimeType = mime;
    content = 'data:' + mime + ';base64,' + buf.toString('base64');
  } else {
    content = buf.toString('utf8');
  }
}
if (!content) { console.error('--content or --file is required'); process.exit(2); }
const MAX_LEN = 450000;
if (content.length > MAX_LEN) content = content.slice(0, MAX_LEN);
const payload = {
  id: id || crypto.randomBytes(6).toString('hex'),
  kind,
  title,
  ...(summary ? { summary } : {}),
  ...(mimeType ? { mimeType } : {}),
  content,
};
console.log(${JSON.stringify(TASK_ARTIFACT_MARKER)} + JSON.stringify(payload));
`;

/**
 * Task-scoped `eevee-vault` CLI.
 * Reads `<EEVEE_TASK_DIR>/vault.json` so vault secrets are isolated per task and deleted on exit.
 */
export const EEVEE_VAULT_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.EEVEE_TASK_DIR || path.join(process.env.HOME || '/root', '.eevee');
const file = path.join(dir, 'vault.json');
let data = { items: [] };
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const [cmd, name, field] = process.argv.slice(2);
if (cmd === 'list') {
  console.log(JSON.stringify(data.items.map((i) => ({ name: i.name, title: i.title, kind: i.kind, url: i.url, fields: Object.keys(i.values || {}) })), null, 2));
  process.exit(0);
}
const item = data.items.find((i) => i.name === name);
if (!item) { console.error('Vault item not found: ' + (name || '')); process.exit(1); }
if (cmd === 'get') {
  console.log(JSON.stringify({ name: item.name, title: item.title, kind: item.kind, url: item.url, values: item.values }, null, 2));
  process.exit(0);
}
if (cmd === 'field' && field) {
  if (!(field in (item.values || {}))) { console.error('Field not found: ' + field); process.exit(1); }
  process.stdout.write(String(item.values[field]));
  process.exit(0);
}
console.error('Usage: eevee-vault list | get <name> | field <name> <field>');
process.exit(2);
`;
