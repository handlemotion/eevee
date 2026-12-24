/**
 * Instant-vs-delegate routing, adaptive thinking effort selection, and
 * streaming markdown cleanup for Eevee's edge brain.
 *
 * Keeps everyday chat/voice requests Alexa-fast:
 * - Adaptive thinking effort: picks `low` thinking for quick reflex/everyday
 *   prompts in `auto` mode, reserving `medium`/`high` for genuinely analytical,
 *   multi-step, multimodal, or planning turns.
 * - Inline delegation guard: catches over-eager `delegate_task` calls when an
 *   inline tool (TV/media, timers/reminders, web search, memory, or a connected
 *   MCP service) can answer or act immediately in the live turn, while never
 *   blocking genuine heavy autonomous work (coding, shell, browser forms/bookings,
 *   deep research, Vault credentials, or desktop GUI automation).
 */

import { stripChatMarkdown } from '@eevee/shared';
import type { ThinkingLevel } from './edge-chat.js';

export interface RoutingMessageLike {
  role: 'user' | 'model';
  text: string;
  attachments?: Array<{ mimeType: string; dataBase64: string }>;
}

export interface DelegationGuardInput {
  task: string;
  target?: 'auto' | 'cloud' | 'computer';
  inputNames?: string[];
  availableToolNames: Iterable<string>;
}

export interface DelegationGuardDecision {
  shouldRedirectInline: boolean;
  category?:
    | 'home_media'
    | 'timer_reminder'
    | 'places_traffic'
    | 'ambient_fact'
    | 'web_lookup'
    | 'connected_mcp'
    | 'memory';
  suggestedTools: string[];
  hint?: string;
}

/** Signals that genuinely justify heavy cloud/desktop task delegation (never redirect). */
const HEAVY_WORK_PATTERNS: readonly RegExp[] = [
  // Coding, repos, builds, deployments, shell, git
  /\b(codebase|repo|repository|pull request|commit|branch|refactor|implement|fix the bug|unit test|typecheck|deploy|docker|kubernetes|terraform|migration|sql|script|terminal|shell|bash|ssh|npm|pnpm|pip|cargo|pytest|vitest|webpack|vite)\b/i,
  // Complex browser automation, interactive pages (seat maps, live availability), forms, bookings, checkouts, refunds, tickets, signups
  /\b(seat\s*maps?|check\s+(the\s+)?seats?|seats?\s+(together|available|availability)|live\s+(seat|availability|inventory|map)|interactive\s+(page|site|map|calendar)|book\s+(a\s+)?(table|flight|hotel|room|appointment|reservation|ticket)|reserve\s+(a\s+)?(table|room|spot)|checkout|buy|purchase|order\s+from|fill\s+(out\s+)?(the\s+)?form|submit\s+(a\s+)?(form|application|claim|ticket)|open\s+(a\s+)?support\s+ticket|request\s+(a\s+)?refund|cancel\s+(my\s+)?subscription|sign\s+up|subscribe\s+to|log\s*in\s+to|portal|dashboard\s+click|scrape|crawl)\b/i,
  // Deep multi-source research or long-form deliverables
  /\b(deep\s+research|comprehensive\s+report|compare\s+all|audit\s+the|benchmark|spreadsheet\s+from\s+scratch|write\s+a\s+(full|detailed)\s+(report|spec|proposal|essay|doc)|multi-?site|across\s+multiple\s+sites)\b/i,
  // Desktop GUI control via Cua Driver
  /\b(click\s+on|open\s+chrome|open\s+safari|open\s+finder|switch\s+window|mac\s+screen|desktop\s+gui|cua\s+driver|take\s+a\s+screenshot\s+of\s+my\s+(mac|desktop|screen))\b/i,
  // Vault / 1Password / credential-based web actions
  /\b(1password|vault|password|credit\s+card|billing\s+card|2fa|otp|sealed\s+input)\b/i,
];

/** Whether something is paid or owed: answered on the biller's own site, not in the user's documents. */
const ACCOUNT_STATUS_RE =
  /\b(bill|bills|invoice|fine|fines|tax|taxes|fee|fees|boleta|recibo|multa|multas|tenencia|predial)\b[\s\S]*\b(paid|unpaid|owed|owes?|due|overdue|debt|balance|status|adeudos?|pagad[oa]s?)\b|\b(paid|unpaid|owed|debt|balance|adeudos?)\b[\s\S]*\b(bill|bills|fine|fines|tax|taxes|boleta|recibo|multas?|tenencia|predial)\b/i;
const PERSONAL_SOURCE_RE = /\b(e-?mails?|gmail|inbox|drive|notion|slack|calendar)\b/i;

/** Signals in a user chat turn that benefit from `medium` thinking in `auto` mode. */
const COMPLEX_CHAT_PATTERNS: readonly RegExp[] = [
  ...HEAVY_WORK_PATTERNS,
  /\b(task\s+worthy|run\s+(a\s+)?task|start\s+(a\s+)?task|on\s+my\s+mac|analyze|analysis|architect|architecture|trade-?offs?|compare|pros\s+and\s+cons|strategy|plan\s+out|step[\s-]by[\s-]step|debug|explain\s+why|prove|derive|calculate\s+tax|budget|itinerary|negotiate|draft\s+a\s+detailed|write\s+a\s+long|review\s+this|summarize\s+this\s+long)\b/i,
  /```/,
];

/** Everyday reflex patterns that should always run at `low` thinking in `auto` mode. */
const INSTANT_REFLEX_PATTERNS: readonly RegExp[] = [
  /^(hi|hey|hello|yo|hola|sup|gm|good\s+(morning|afternoon|evening|night)|thanks|thank\s+you|gracias|ok|okay|got\s+it|cool|nice|sounds\s+good|yep|yes|no|nope|bye|adios|adiós)[!?. ]*$/i,
  /\b(what\s+time|what's\s+the\s+time|what\s+day|what's\s+the\s+date|today's\s+date|weather|temperature|rain\s+today|forecast|clima|temperatura|qu[eé]\s+hora)\b/i,
  /\b(turn\s+(on|off)|power\s+(on|off)|dim\s+(the\s+)?(lights?|lamp)|lights?\s+(on|off)|mute|unmute|volume\s+(up|down|to)|set\s+volume|pause|resume|play\s+|next\s+(song|track)|previous\s+(song|track)|skip\s+(song|track)|what'?s\s+playing|now\s+playing|switch\s+(to\s+)?hdmi|open\s+(netflix|youtube|spotify|apple\s+music|prime|disney|max|plex|twitch))\b/i,
  /\b(set\s+(a\s+)?(\d+(?:\.\d+)?\s*(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours)\s+)?(timer|alarm|reminder)|remind\s+me\s+(in|at|to)|recu[eé]rdame|pon\s+un\s+(timer|temporizador)|check\s+back\s+in|cancel\s+(my\s+|the\s+)?(timer|timers|reminder|check-?in)|list\s+(my\s+)?(timers|reminders|check-?ins)|how\s+much\s+time\s+(is\s+)?left\s+on)\b/i,
  /\b(how\s+long\s+(to|does\s+it\s+take\s+to\s+(get|drive|walk)\s+to)|eta\s+to|traffic\s+to|(driving|walking|transit)\s+time\s+to|open\s+near\s+me|near\s+me\b|nearby\s+(ramen|coffee|food|restaurant|pharmacy|tacos|sushi|bar|cafe|gym))\b/i,
  /\b(who\s+(is|was|won)|when\s+(is|was|does)|where\s+is|how\s+(old|tall|far|much\s+is|many|long\s+does|do\s+you\s+say)|what\s+(is|are|was|were)\s+the\s+(score|price|stock|capital|population|hours|address|phone)|define\s+|translate\s+)\b/i,
  /\b(check\s+my\s+(email|inbox|gmail|calendar|schedule|meetings|messages|notes|reminders|tasks)|any\s+(new\s+)?(emails|messages|meetings)|what'?s\s+on\s+my\s+calendar|what\s+meetings\s+do\s+i\s+have|remember\s+that|what\s+did\s+i\s+say\s+about)\b/i,
];

/**
 * Picks the optimal thinking level for a chat turn.
 * - `deep` -> `high`, `fast` -> `low`.
 * - `auto` without messages -> `medium` (backward-compatible default).
 * - `auto` with messages -> `low` for quick everyday/reflex turns, `medium` for
 *   complex analytical, multimodal, coding, booking, or multi-constraint prompts.
 */
export function selectAdaptiveThinkingLevel(
  mode?: 'auto' | 'fast' | 'deep',
  messages?: RoutingMessageLike[],
): ThinkingLevel {
  if (mode === 'deep') return 'high';
  if (mode === 'fast') return 'low';
  if (!messages || messages.length === 0) return 'medium';

  let lastUser: RoutingMessageLike | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUser = messages[i];
      break;
    }
  }
  if (!lastUser) return 'medium';

  // Multimodal attachments (screenshots, photos) benefit from medium reasoning.
  if (Array.isArray(lastUser.attachments) && lastUser.attachments.length > 0) {
    return 'medium';
  }

  const text = lastUser.text.trim();
  if (!text) return 'low';

  // Explicitly heavy or analytical asks stay at medium thinking.
  if (COMPLEX_CHAT_PATTERNS.some((re) => re.test(text))) {
    return 'medium';
  }

  // Long or multi-paragraph prompts stay at medium thinking.
  const lineCount = text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  if (text.length > 260 || lineCount >= 4) {
    return 'medium';
  }

  // Direct everyday reflex turns or concise single-intent messages run at low thinking.
  if (INSTANT_REFLEX_PATTERNS.some((re) => re.test(text))) {
    return 'low';
  }

  // Short everyday conversational messages (<= 140 chars, single sentence/question) -> low.
  if (text.length <= 140 && lineCount <= 2) {
    return 'low';
  }

  return 'medium';
}

function findMatchingTools(toolNames: string[], patterns: RegExp[]): string[] {
  return toolNames.filter((name) => patterns.some((re) => re.test(name)));
}

/**
 * Guardrail preventing over-delegation of fast everyday actions to `delegate_task`.
 * Never redirects when:
 * - `target === 'computer'` (explicit desktop GUI work)
 * - `inputNames` are attached (sealed credentials/cards)
 * - The task description indicates heavy coding, shell, browser forms/bookings,
 *   support tickets, refunds, deep research, or desktop GUI work.
 */
export function evaluateInlineDelegationRedirect(input: DelegationGuardInput): DelegationGuardDecision {
  const task = input.task.trim();
  if (!task) {
    return { shouldRedirectInline: false, suggestedTools: [] };
  }

  if (input.target === 'computer') {
    return { shouldRedirectInline: false, suggestedTools: [] };
  }

  if (Array.isArray(input.inputNames) && input.inputNames.length > 0) {
    return { shouldRedirectInline: false, suggestedTools: [] };
  }

  // Never intercept genuinely heavy / autonomous work.
  if (HEAVY_WORK_PATTERNS.some((re) => re.test(task))) {
    return { shouldRedirectInline: false, suggestedTools: [] };
  }

  if (ACCOUNT_STATUS_RE.test(task) && !PERSONAL_SOURCE_RE.test(task)) {
    return { shouldRedirectInline: false, suggestedTools: [] };
  }

  const tools = [...input.availableToolNames];
  const toolSet = new Set(tools);

  // 1. Home / TV / music / speaker / smart-home lights control when an inline tool is connected.
  const isHomeMediaTask =
    /\b(tv|television|lg\s+tv|webos|hdmi|netflix|youtube\s+on\s+(the\s+)?tv|apple\s+music|spotify|speaker|music|song|track|album|playlist|volume|mute|unmute|pause\s+(the\s+)?(tv|music|playback)|play\s+(music|spotify|apple\s+music)|next\s+(song|track)|previous\s+(song|track)|skip\s+(song|track)|now\s+playing|turn\s+(on|off)\s+(the\s+)?(tv|lights?|lamp|bedroom|living\s+room|office|kitchen)|dim\s+(the\s+)?(lights?|lamp)|hue|home\s+assistant)\b/i.test(
      task,
    );
  if (isHomeMediaTask) {
    const mediaTools = findMatchingTools(tools, [
      /(^|_)tv_control$/i,
      /(^|_)media_control$/i,
      /(^|_)home_control$/i,
      /(^|_)play_music$/i,
      /(^|_)home_status$/i,
      /lgtv|webos|sonos|home_assistant|hue|music/i,
    ]);
    if (mediaTools.length > 0) {
      return {
        shouldRedirectInline: true,
        category: 'home_media',
        suggestedTools: mediaTools.slice(0, 4),
        hint: `Handle this home/media command inline right now using ${mediaTools.slice(0, 4).join(', ')} instead of delegate_task.`,
      };
    }
  }

  // 2. Quick timers, reminders, or follow-up check-ins.
  const isTimerTask =
    /\b(set\s+(a\s+)?(\d+(?:\.\d+)?\s*(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours)\s+)?timer|countdown|cancel\s+(my\s+|the\s+)?timers?|list\s+(my\s+)?timers?|how\s+much\s+time\s+(is\s+)?left\s+on\s+(my\s+|the\s+)?timer)\b/i.test(
      task,
    );
  const isTimerOrReminderTask =
    isTimerTask ||
    /\b(set\s+(a\s+)?(\d+(?:\.\d+)?\s*(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours)\s+)?(alarm|reminder)|remind\s+me|check\s+back\s+(in|on|at|tomorrow)|schedule\s+a?\s*(check-?in|reminder|watch)|cancel\s+(my\s+)?(reminder|check-?in)|list\s+(my\s+)?(reminders|check-?ins))\b/i.test(
      task,
    );
  if (isTimerOrReminderTask) {
    const timerTools = ['set_timer', 'list_timers', 'cancel_timer'].filter((t) => toolSet.has(t));
    const reminderTools = ['schedule_check_in', 'list_check_ins', 'cancel_check_in'].filter((t) => toolSet.has(t));
    const suggested = isTimerTask && timerTools.length > 0 ? timerTools : reminderTools.length > 0 ? reminderTools : timerTools;
    if (suggested.length > 0) {
      return {
        shouldRedirectInline: true,
        category: 'timer_reminder',
        suggestedTools: suggested,
        hint: `Handle this timer/reminder inline right now using ${suggested.join(', ')} instead of delegate_task.`,
      };
    }
  }

  // 2b. Fast places & live travel time / ETA with traffic.
  const isTravelTimeTask =
    /\b(how\s+long\s+(to|does\s+it\s+take\s+to\s+(get|drive|walk)\s+to)|eta\s+to|traffic\s+to|travel\s+time\s+to|(driving|walking|transit|commute)\s+time\s+to|directions\s+to)\b/i.test(
      task,
    );
  const isPlacesTask =
    /\b(open\s+near\s+me|near\s+me\b|nearby\s+(places?|spots?|restaurants?|ramen|coffee|cafes?|food|pharmacy|pharmacies|tacos|sushi|bars?|gyms?)|find\s+(a\s+)?(good\s+)?(nearby|open)\s+)\b/i.test(
      task,
    );
  if ((isTravelTimeTask || isPlacesTask) && task.length < 180) {
    const placesTools = [
      ...(isTravelTimeTask && toolSet.has('get_travel_time') ? ['get_travel_time'] : []),
      ...(isPlacesTask && toolSet.has('find_places') ? ['find_places'] : []),
    ];
    if (placesTools.length > 0) {
      return {
        shouldRedirectInline: true,
        category: 'places_traffic',
        suggestedTools: placesTools,
        hint: `Handle this places/travel-time lookup inline right now using ${placesTools.join(', ')} instead of delegate_task.`,
      };
    }
  }

  // 3. Memory save / recall.
  const isMemoryTask =
    /\b(remember\s+that|save\s+(to\s+)?memory|recall\s+from\s+memory|forget\s+that|search\s+memory)\b/i.test(task);
  if (isMemoryTask) {
    const memoryTools = findMatchingTools(tools, [/^save_memory$|^recall_memory$|^search_memory$|^forget_memory$/i]);
    if (memoryTools.length > 0) {
      return {
        shouldRedirectInline: true,
        category: 'memory',
        suggestedTools: memoryTools,
        hint: `Handle this memory request inline right now using ${memoryTools.join(', ')} instead of delegate_task.`,
      };
    }
  }

  // 4. Weather / current time / date (already in ambient context or instant web_search).
  const isAmbientTask =
    /^(check|get|what'?s|find|tell\s+me)\s+(the\s+)?(current\s+)?(local\s+)?(weather|forecast|temperature|time|date|day\s+of\s+(the\s+)?week)\b/i.test(
      task,
    );
  if (isAmbientTask && task.length < 120) {
    const suggested = toolSet.has('web_search') ? ['web_search'] : [];
    return {
      shouldRedirectInline: true,
      category: 'ambient_fact',
      suggestedTools: suggested,
      hint: 'Answer current time/date/local weather directly from your ambient context (or a single web_search call for another city) instead of delegate_task.',
    };
  }

  // 5. Connected MCP service lookups/simple writes (email, calendar, drive, notes, linear, slack, github read).
  const mcpDomains: Array<{ taskRe: RegExp; toolRe: RegExp }> = [
    {
      taskRe: /\b(email|emails|inbox|gmail|unread|thread|receipt|message\s+from)\b/i,
      toolRe: /gmail|mail|email|inbox|message/i,
    },
    {
      taskRe: /\b(calendar|schedule|meeting|meetings|event|events|agenda|appointment)\b/i,
      toolRe: /calendar|gcal|event|meeting|schedule/i,
    },
    {
      taskRe: /\b(google\s+drive|drive\s+file|google\s+doc|google\s+sheet|spreadsheet|document|notion|note|notes)\b/i,
      toolRe: /drive|docs?|sheet|notion|note/i,
    },
    {
      taskRe: /\b(linear|jira|slack|discord)\b/i,
      toolRe: /linear|jira|slack|discord/i,
    },
  ];
  const mcpTools = tools.filter((t) => t.startsWith('mcp_'));
  if (mcpTools.length > 0) {
    for (const domain of mcpDomains) {
      if (domain.taskRe.test(task)) {
        const matched = mcpTools.filter((t) => domain.toolRe.test(t));
        if (matched.length > 0) {
          return {
            shouldRedirectInline: true,
            category: 'connected_mcp',
            suggestedTools: matched.slice(0, 6),
            hint: `Use your connected MCP tools directly in this live turn (${matched.slice(0, 6).join(', ')}) — even if it takes multiple calls — instead of delegate_task.`,
          };
        }
      }
    }
  }

  // 6. Simple one-shot web lookup when web_search is available.
  // Never redirect when the task asks for direct store/product/listing pages, shopping URLs,
  // or exact shipped/checkout totals that require a real browser instead of web_search snippets.
  const needsDirectListingLinks =
    /\b(direct\s+links?|product\s+(?:pages?|links?|urls?)|listing\s+(?:pages?|links?|urls?)|store\s+(?:pages?|links?|urls?)|buy\s+links?|postings?|shipped\s+total|shipping\s+(?:cost|total|quote|estimate)|checkout\s+total|ddp|amazon|mercadolibre|mercado\s+libre|seeed|mouser|digikey|digi-key|aliexpress)\b/i.test(
      task,
    );
  const isQuickWebLookup =
    /^(search|look\s*up|find|check|get)\s+(the\s+)?(latest|current|today'?s)?\s*(news|score|scores|price|stock|weather|hours|address|phone|directions|traffic|definition|status|exchange\s+rate|flight\s+status)/i.test(
      task,
    );
  if (isQuickWebLookup && !needsDirectListingLinks && task.length < 140 && toolSet.has('web_search')) {
    return {
      shouldRedirectInline: true,
      category: 'web_lookup',
      suggestedTools: ['web_search'],
      hint: 'Run a single inline web_search call in this turn instead of delegate_task.',
    };
  }

  return { shouldRedirectInline: false, suggestedTools: [] };
}

/**
 * Monotonic streaming markdown cleaner so SSE chat deltas appear immediately
 * without flashing `**`, `__`, `` ` ``, or `### ` markers and without ever
 * dropping or duplicating characters when closing delimiters arrive.
 * Keeps `preserveLinks: true` parity with `stripChatMarkdown`.
 */
export class StreamingMarkdownCleaner {
  private buffer = '';
  private inFence = false;
  private atLineStart = true;

  /** Feeds a new raw delta and returns the newly safe plain-text suffix to emit. */
  push(chunk: string): string {
    if (!chunk) return '';
    this.buffer += chunk.replace(/\r\n/g, '\n');
    return this.drain(false);
  }

  /** Flushes any remaining buffered characters at stream end. */
  flush(): string {
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let out = '';

    while (this.buffer.length > 0) {
      // Preserve fenced code blocks verbatim.
      if (this.inFence) {
        const closeIdx = this.buffer.indexOf('```');
        if (closeIdx === -1) {
          if (final) {
            out += this.buffer;
            this.buffer = '';
          } else if (this.buffer.length > 3) {
            const safe = this.buffer.slice(0, this.buffer.length - 3);
            out += safe;
            this.buffer = this.buffer.slice(this.buffer.length - 3);
            this.atLineStart = safe.endsWith('\n');
          }
          break;
        }
        const segment = this.buffer.slice(0, closeIdx + 3);
        out += segment;
        this.buffer = this.buffer.slice(closeIdx + 3);
        this.inFence = false;
        this.atLineStart = false;
        continue;
      }

      // Line-start ATX headings (`### Title` -> `Title`) and `* ` bullets -> `- `
      if (this.atLineStart) {
        const leadWsMatch = /^[ \t]+/.exec(this.buffer);
        if (leadWsMatch) {
          const rest = this.buffer.slice(leadWsMatch[0].length);
          if (!rest) {
            if (final) {
              out += this.buffer;
              this.buffer = '';
            }
            break;
          }
          if (rest.startsWith('#') || rest.startsWith('*')) {
            // Fall through with leading whitespace inspected below.
          } else {
            out += leadWsMatch[0];
            this.buffer = rest;
            this.atLineStart = false;
            continue;
          }
        }

        const headingMatch = /^[ \t]*#{1,6}[ \t]+/.exec(this.buffer);
        if (headingMatch) {
          this.buffer = this.buffer.slice(headingMatch[0].length);
          this.atLineStart = false;
          continue;
        }
        if (!final && /^[ \t]*#{1,6}$/.test(this.buffer)) {
          break;
        }

        const bulletMatch = /^([ \t]*)[*—][ \t]+/.exec(this.buffer);
        if (bulletMatch) {
          out += `${bulletMatch[1]}- `;
          this.buffer = this.buffer.slice(bulletMatch[0].length);
          this.atLineStart = false;
          continue;
        }
        if (!final && /^[ \t]*[*—]$/.test(this.buffer)) {
          break;
        }
      }

      // Opening code fence ```
      if (this.buffer.startsWith('```')) {
        out += '```';
        this.buffer = this.buffer.slice(3);
        this.inFence = true;
        this.atLineStart = false;
        continue;
      }
      if (!final && (this.buffer === '`' || this.buffer === '``')) {
        break;
      }

      // Inline code `...`
      if (this.buffer.startsWith('`')) {
        const nlIdx = this.buffer.indexOf('\n');
        const closeIdx = this.buffer.indexOf('`', 1);
        if (closeIdx !== -1 && (nlIdx === -1 || closeIdx < nlIdx)) {
          out += this.buffer.slice(1, closeIdx);
          this.buffer = this.buffer.slice(closeIdx + 1);
          this.atLineStart = false;
          continue;
        }
        if (!final && nlIdx === -1 && this.buffer.length < 120) {
          break;
        }
        out += '`';
        this.buffer = this.buffer.slice(1);
        this.atLineStart = false;
        continue;
      }

      // Bold **...** or __...__
      if (this.buffer.startsWith('**') || this.buffer.startsWith('__')) {
        const delim = this.buffer.slice(0, 2);
        const nlIdx = this.buffer.indexOf('\n');
        const closeIdx = this.buffer.indexOf(delim, 2);
        if (closeIdx !== -1 && (nlIdx === -1 || closeIdx < nlIdx)) {
          const inner = this.buffer.slice(2, closeIdx);
          out += stripChatMarkdown(inner, { preserveLinks: true });
          this.buffer = this.buffer.slice(closeIdx + 2);
          this.atLineStart = false;
          continue;
        }
        if (!final && nlIdx === -1 && this.buffer.length < 120) {
          break;
        }
        out += delim;
        this.buffer = this.buffer.slice(2);
        this.atLineStart = false;
        continue;
      }

      // Single `*` could be start of `**` or `*italic*`
      if (this.buffer.startsWith('*')) {
        if (!final && this.buffer.length === 1) {
          break;
        }
        if (this.buffer[1] !== ' ' && this.buffer[1] !== '\t' && this.buffer[1] !== '\n') {
          const nlIdx = this.buffer.indexOf('\n');
          const closeIdx = this.buffer.indexOf('*', 1);
          if (closeIdx !== -1 && (nlIdx === -1 || closeIdx < nlIdx) && this.buffer[closeIdx - 1] !== ' ') {
            const inner = this.buffer.slice(1, closeIdx);
            out += stripChatMarkdown(inner, { preserveLinks: true });
            this.buffer = this.buffer.slice(closeIdx + 1);
            this.atLineStart = false;
            continue;
          }
          if (!final && nlIdx === -1 && this.buffer.length < 120) {
            break;
          }
        }
        out += '*';
        this.buffer = this.buffer.slice(1);
        this.atLineStart = false;
        continue;
      }

      // Single `_` could be start of `__`
      if (this.buffer.startsWith('_')) {
        if (!final && this.buffer.length === 1) {
          break;
        }
        out += '_';
        this.buffer = this.buffer.slice(1);
        this.atLineStart = false;
        continue;
      }

      // Hard ban on em-dashes (`—`) outside fenced code blocks.
      if (/^[ \t]*—/.test(this.buffer)) {
        if (!final && /^[ \t]*—[ \t]*$/.test(this.buffer)) {
          break;
        }
        const emMatch = /^[ \t]*—[ \t]*/.exec(this.buffer);
        out = out.replace(/[ \t]+$/, '') + ', ';
        this.buffer = this.buffer.slice(emMatch ? emMatch[0].length : 1);
        this.atLineStart = false;
        continue;
      }

      // Hold trailing whitespace if it might be followed by `—` in the next chunk.
      if (!final && /^[ \t]+$/.test(this.buffer)) {
        break;
      }

      // Fast-forward plain characters until next special token, trailing whitespace, or newline.
      let nextSpecial = this.buffer.length;
      for (let i = 0; i < this.buffer.length; i += 1) {
        const ch = this.buffer[i];
        if (ch === '\n') {
          nextSpecial = i + 1;
          break;
        }
        if (ch === '*' || ch === '_' || ch === '`' || ch === '—') {
          nextSpecial = i;
          break;
        }
        if ((ch === ' ' || ch === '\t') && /^[ \t]+(?:—|$)/.test(this.buffer.slice(i))) {
          if (!final || /^[ \t]+—/.test(this.buffer.slice(i))) {
            nextSpecial = i;
            break;
          }
        }
      }

      if (nextSpecial === 0) {
        out += this.buffer[0];
        this.atLineStart = this.buffer[0] === '\n';
        this.buffer = this.buffer.slice(1);
      } else {
        const plain = this.buffer.slice(0, nextSpecial);
        out += plain;
        this.atLineStart = plain.endsWith('\n');
        this.buffer = this.buffer.slice(nextSpecial);
      }
    }

    return out;
  }
}
