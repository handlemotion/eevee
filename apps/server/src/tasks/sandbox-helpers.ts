/**
 * Prompt instructions and legacy Claude Code secret hook helpers for cloud tasks.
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
