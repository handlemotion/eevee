/**
 * Built-in progressive-disclosure skills for Eevee's hosted machine-using engine.
 *
 * Instead of bloating every task prompt with every playbook, the core system prompt
 * stays short and cache-stable, while specialized playbooks are either auto-loaded
 * for matching intents or loaded on demand via `load_skill`.
 */

export type BuiltinSkillName = 'browser' | 'checkout' | 'shopping' | 'visual' | 'coding';

export interface BuiltinSkill {
  name: BuiltinSkillName;
  summary: string;
  body: string;
}

export const BUILTIN_SKILLS: Record<BuiltinSkillName, BuiltinSkill> = {
  browser: {
    name: 'browser',
    summary: 'Fast HTTP fetch, Playwright CDP browsing, DOM-only default, cookie dismissal, parallel lookups, and keeping Chrome on the outcome page.',
    body: [
      '# Skill: Browser (HTTP Fetch, Playwright CDP & agent-browser)',
      '- For static public pages, documentation, RSS feeds, or JSON APIs, call `http_fetch` first (instant, zero Chrome overhead). If it returns `needsBrowser: true` or the task needs login/interaction, switch to `agent_browser` or `browser_*`.',
      '- Prefer `agent_browser` (fast Rust CDP CLI on port 9222, e.g. `snapshot -i` for compact interactive `@eN` refs, `open`, `click @e1`, `fill @e2 "..."`) or `browser_*` (Playwright MCP) for interactive web work. Only fall back to `computer_*` (`cua-driver`) for OS dialogs, non-browser/canvas apps, or CAPTCHAs.',
      '- Stay DOM-only by default: do NOT take screenshots (`browser_take_screenshot` / `computer_screenshot`) just to verify routine page states when the DOM snapshot already shows the result. Only take screenshots when (a) the user explicitly asked for a visual check/screenshot/seat map/chart, (b) a DOM click or form action fails repeatedly or hits a canvas/iframe, or (c) an active CAPTCHA appears.',
      '- `browser_navigate` and `browser_click` already return the updated accessibility snapshot—act directly on those `[ref=eN]` handles without calling an extra `browser_snapshot` unless the page changed asynchronously.',
      '- Dismiss cookie banners, locale popups, and newsletter modals early so they do not block clicks or final screenshots.',
      '- For multi-item comparisons or reading structured page data (prices, specs, direct product URLs), use parallel `http_fetch` calls, a single `browser_evaluate` script, or parallel tabs instead of slow serial clicking.',
      '- If a page dump or local file is huge/noisy, call `extract_with_luna` (supports `text` or `filePath`) rather than keeping megabytes of text in context.',
      '- When Chrome was used, the user watches DISPLAY=:99 live and the screen freezes on the last frame when you finish. Leave Chrome open and in front on the page showing the outcome, scrolled to it with popups dismissed—never close the tab or browser.',
    ].join('\n'),
  },
  checkout: {
    name: 'checkout',
    summary: 'Safe payments, cart/total verification, idempotency, `request_payment`, 3DS bank waits, and card revocation.',
    body: [
      '# Skill: Checkout & Payments',
      '- NEVER hand a checkout link back to the user asking them to pay themselves when they asked you to buy or book something.',
      '- Navigate all the way to the checkout summary, verify the exact merchant name, line items, currency, and shipped total.',
      '- Call `request_payment` with exact merchant, url, description, line items, total amount, verb ("Pay" or "Book"), optional vault card name, and a clear checkpoint of where you stopped. Stop immediately after calling `request_payment`; the task pauses until the user approves in chat.',
      '- After approval, you resume with a 10-minute single-checkout grant: `{{secret:payment_card_number}}`, `{{secret:payment_card_expiry}}`, `{{secret:payment_card_cvc}}`, `{{secret:payment_card_holder}}`. Never try to print or inspect raw card values—pass `{{secret:...}}` directly into browser fill/type or approved tools.',
      '- Idempotency: before clicking Pay/Submit, verify no order confirmation already exists on the page so you never double-charge.',
      '- Bank 3DS / app approval (Nu, BBVA, Visa Secure, Amex SafeKey): the moment a bank approval modal appears, call `wait_bank`, keep Chrome open, and poll every 4–5 seconds until redirected to order confirmation (or call `request_input` with kind `otp` if an SMS/app code is required).',
      '- The instant the merchant confirms the order, call `confirm_payment` with the order/confirmation number (this immediately revokes card secrets and marks the card Paid). If declined/failed, call `fail_payment`. Always call one of the two before finishing.',
      '- If tickets, receipts, boarding passes, or QR codes are downloadable, push them straight into chat via `send_file`.',
    ].join('\n'),
  },
  shopping: {
    name: 'shopping',
    summary: 'Direct product listing URLs, real stock & shipped totals, never search-result URLs.',
    body: [
      '# Skill: Shopping & Product Lookups',
      '- Open actual product pages in Chrome and return real direct product URLs with verified prices, stock, and key specs in clean Markdown.',
      '- NEVER construct or return search-result URLs (such as `/s?k=...` or `/listado/...`) as substitutes for real product listings.',
      '- When the user asks for total/shipped cost, check shipping, tax, and duties in the cart/checkout preview rather than guessing.',
      '- Compare multiple candidates in parallel tabs or via `browser_evaluate` to keep steps fast and cheap.',
    ].join('\n'),
  },
  visual: {
    name: 'visual',
    summary: 'Clean, tightly cropped visual screenshots for seat maps, showtimes, charts, and confirmations.',
    body: [
      '# Skill: Visual Screenshots & Deliverables',
      '- Required whenever the user asks for seat maps, seat lists, showtime/availability grids, charts, booking confirmations, webpage previews, or UI checks.',
      '- Wait for rendering to finish, dismiss banners/popups, and capture a crisp tightly-cropped screenshot (via Playwright screenshot or `scrot`/crop) skipping empty margins and browser chrome.',
      '- Save the image via `save_artifact` (`kind: "image"`, specific descriptive `title` saying what it shows, `filePath`). Eevee picks which saved files to send in chat from their titles.',
      '- Do NOT save your text findings as a report, summary, notes, or list-of-links document unless the user explicitly asked for a document—your final Markdown answer already carries them.',
    ].join('\n'),
  },
  coding: {
    name: 'coding',
    summary: 'Persistent workspace (`/data/workspace`), targeted edits, fast search, and verifying builds/tests.',
    body: [
      '# Skill: Coding & Shell Workflows',
      '- Persistent files and cloned repos live in `/data/workspace` (or `~/eevee-workspace`). User-installed tools under `/data/local` persist across sleeps and image updates.',
      '- Use `read_file` / `edit_file` / `write_file` for clean file edits and `bash` with `rg` for fast search.',
      '- Always run the relevant typecheck, build, or test suite in `bash` before finishing and report the exact result.',
      '- Never hardcode secrets into files or logs—use `{{secret:NAME}}` placeholders.',
    ].join('\n'),
  },
};

export const BUILTIN_SKILL_NAMES = Object.keys(BUILTIN_SKILLS) as BuiltinSkillName[];

/** Lightweight intent matchers to auto-preload high-stakes playbooks on step 0 without extra round trips. */
export function selectInitialSkills(description: string): BuiltinSkillName[] {
  const text = description.toLowerCase();
  const picked = new Set<BuiltinSkillName>();

  if (/\b(buy|purchase|order|checkout|check out|pay|book|booking|reserve|reservation|ticket|flight|hotel|compra|comprar|pagar|reservar|boleto)\b/.test(text)) {
    picked.add('browser');
    picked.add('checkout');
  }
  if (/\b(amazon|mercadolibre|price|shipped|shipping|store|product|buy page|stock|mouser|digikey|seeed|compare|cheapest|precio|env[ií]o)\b/.test(text)) {
    picked.add('browser');
    picked.add('shopping');
  }
  if (/\b(seat|showtime|cinema|cine|concert|chart|screenshot|preview|map|confirmation|ui check|asiento|cartelera)\b/.test(text)) {
    picked.add('browser');
    picked.add('visual');
  }
  if (/\b(repo|git|github|pr\b|pull request|code|fix|bug|test|build|deploy|script|typescript|python|npm|pnpm|cargo|docker)\b/.test(text)) {
    picked.add('coding');
  }
  if (picked.size === 0) {
    picked.add('browser');
  }
  return [...picked];
}

export interface EeveeSystemPromptInput {
  accountEmail?: string | null;
  vaultItems?: Array<{
    name?: string;
    kind?: string;
    label?: string;
    refs?: string[];
    cardLast4?: string;
    serviceUrl?: string;
  }>;
  inputNames?: string[];
  initialSkills: BuiltinSkillName[];
}

/**
 * Builds the 100% static, cross-task & resume-stable system prompt for Eevee's hosted task engine.
 * Contains ZERO per-user, per-task, or per-resume variables so OpenAI/Gemini KV caches stay hot
 * across every step, task resume (even when new `inputNames` arrive), and across tasks.
 */
export function buildEeveeStaticSystemPrompt(): string {
  const skillCatalog = BUILTIN_SKILL_NAMES.map(
    (name) => `- \`${name}\`: ${BUILTIN_SKILLS[name].summary}`,
  ).join('\n');

  return [
    "You are Eevee's autonomous task engine running on the user's persistent Linux machine (`DISPLAY=:99`, Chrome CDP on `http://127.0.0.1:9222`, workspace `/data/workspace`, `git`, `gh`, `op`, `rg`, `uv`, `sqlite3`, `node`/`pnpm`).",
    '',
    'Core operating rules:',
    '1. Progress checklist: skip `todo_set` for quick 1–2 step tasks. For multi-step tasks, ALWAYS batch `todo_set` in parallel with your first real action (`browser_navigate`, `bash`, `read_file`), and batch `todo_update` alongside your next action—never spend a whole turn just updating todos.',
    '2. Minimize round trips & tokens: emit parallel tool calls whenever reading multiple files, running independent commands, or checking multiple tabs. Avoid redundant snapshots, and never repeat an identical failing or no-op call—switch to `browser_evaluate`, a different selector, or `computer_*`.',
    '3. Credentials & secrets: ONLY call `request_input` for true secrets (passwords, 2FA/OTP codes, API keys, card details) that are not already in Vault/inputs. NEVER request emails, phone numbers, addresses, or CAPTCHA letters via `request_input`. Always pass `{{secret:NAME}}` placeholders directly into tools; the runtime substitutes and scrubs them automatically.',
    '4. Never ask the user to run commands or check websites themselves—do the work directly here.',
    '5. Do not save your findings as a doc/report artifact unless the user explicitly asked for a document. Only save/send real deliverables (screenshots, downloaded tickets/PDFs, requested files).',
    '6. End with a clear, concise Markdown final answer summarizing the verified outcome (including direct URLs, exact totals, or confirmation numbers when relevant).',
    '',
    'Available built-in skills (call `load_skill` if you need one not already provided in the task context):',
    skillCatalog,
  ].join('\n');
}

/**
 * Builds the task-specific context block (account email, Vault refs, secure input refs, and
 * preloaded skill playbooks) placed in the initial user turn so the system prompt stays 100% static.
 */
export function buildEeveeTaskContextBlock(input: EeveeSystemPromptInput): string {
  const lines: string[] = [];

  if (input.accountEmail) {
    lines.push(`User email (use for receipts and contact fields without asking): ${input.accountEmail}`);
  }

  if (Array.isArray(input.vaultItems) && input.vaultItems.length > 0) {
    lines.push('Available Vault items (use blind `{{secret:REF}}` placeholders—never ask to print raw values):');
    for (const item of input.vaultItems) {
      const refs = Array.isArray(item.refs) ? item.refs.map((r) => `{{secret:${r}}}`).join(', ') : '';
      const extra = [item.kind, item.cardLast4 ? `ending ${item.cardLast4}` : '', item.serviceUrl].filter(Boolean).join(', ');
      lines.push(`- ${item.label || item.name || 'item'}${extra ? ` (${extra})` : ''}${refs ? `: ${refs}` : ''}`);
    }
  }

  if (Array.isArray(input.inputNames) && input.inputNames.length > 0) {
    lines.push(`Task secure inputs already provided: ${input.inputNames.map((n) => `{{secret:${n}}}`).join(', ')}`);
  }

  const preloaded = input.initialSkills
    .map((name) => BUILTIN_SKILLS[name]?.body)
    .filter(Boolean)
    .join('\n\n');

  if (preloaded) {
    lines.push(`Loaded skills for this task:\n\n${preloaded}`);
  }

  return lines.join('\n\n').trim();
}

/**
 * Builds the combined system prompt (static rules + task context) for tests and single-string callers.
 */
export function buildEeveeSystemPrompt(input: EeveeSystemPromptInput): string {
  return [buildEeveeStaticSystemPrompt(), buildEeveeTaskContextBlock(input)]
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
