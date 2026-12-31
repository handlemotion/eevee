/**
 * Unified single-pass task pre-router powered by Google's Gemini Decisions API (`gemini-decision-2`,
 * $0.10/1M input, $0 output, ~123ms single forward pass).
 *
 * Evaluates all routing dimensions against the shared task description in ONE call (billed once):
 * - Inline tool redirect vs zero-VM lookup vs hosted VM execution lane
 * - Exact initial skill set (`browser`, `checkout`, `shopping`, `visual`, `coding`) across any language
 * - Complexity rubric -> starting model tier (`light_vm` / `standard_vm` / `hard_vm`) and `maxSteps`
 */

import { runGeminiDecision } from '../proactive/decision-model.js';
import type { HostedTaskRouteHint, HostedTaskSkillName } from './llm-proxy.js';

export type TaskExecutionLane =
  | 'inline_tools'
  | 'zero_vm_lookup'
  | 'light_vm'
  | 'standard_vm'
  | 'hard_vm';

export interface DelegatedTaskRouteDecision {
  source: 'decision_model' | 'heuristic';
  redirectInline: boolean;
  inlineProb: number;
  vmProb: number;
  lane: TaskExecutionLane;
  zeroVmEligible: boolean;
  zeroVmComplexity: 'simple' | 'research';
  skills: HostedTaskSkillName[];
  maxSteps: number;
  hint?: string;
}

const VALID_LANES = new Set<TaskExecutionLane>([
  'inline_tools',
  'zero_vm_lookup',
  'light_vm',
  'standard_vm',
  'hard_vm',
]);

const SKILL_KEYS: ReadonlyArray<{ key: string; skill: HostedTaskSkillName }> = [
  { key: 'skill_browser', skill: 'browser' },
  { key: 'skill_checkout', skill: 'checkout' },
  { key: 'skill_shopping', skill: 'shopping' },
  { key: 'skill_visual', skill: 'visual' },
  { key: 'skill_coding', skill: 'coding' },
];

const INLINE_REDIRECT_MIN_PROB = 0.85;
const INLINE_REDIRECT_MAX_VM_PROB = 0.15;
const ZERO_VM_MAX_VM_PROB = 0.25;
const SKILL_MIN_PROB = 0.5;

function mapComplexityToMaxSteps(score: number | undefined, lane: TaskExecutionLane): number {
  if (lane === 'hard_vm') return 50;
  if (lane === 'light_vm') return 18;
  if (typeof score === 'number' && Number.isFinite(score)) {
    if (score < 1.5) return 16;
    if (score < 2.5) return 28;
    if (score < 3.5) return 40;
    return 50;
  }
  return 40;
}

/**
 * Runs a single `gemini-decision-2` pass over the delegated task description and available inline
 * tools to decide inline redirect, zero-VM fast-path eligibility, initial VM skills, and model lane.
 * Returns `null` when unavailable/timed out so callers fall back cleanly to deterministic heuristics.
 */
export async function routeDelegatedTaskWithDecision(input: {
  apiKey?: string;
  openaiApiKey?: string;
  description: string;
  availableToolNames?: readonly string[];
  target?: 'auto' | 'cloud' | 'computer';
  inputNames?: readonly string[];
  userId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DelegatedTaskRouteDecision | null> {
  const apiKey = input.apiKey?.trim();
  const openaiApiKey = input.openaiApiKey?.trim();
  const description = input.description.trim();
  if ((!apiKey && !openaiApiKey) || !description) return null;
  if (input.target === 'computer') return null;

  const hasInputs = Array.isArray(input.inputNames) && input.inputNames.length > 0;
  const toolsSummary =
    input.availableToolNames && input.availableToolNames.length > 0
      ? `\nAvailable inline tools: ${input.availableToolNames.slice(0, 40).join(', ')}`
      : '';
  const inputsSummary = hasInputs ? `\nAttached sealed credential inputs: ${input.inputNames!.join(', ')}` : '';

  const decision = await runGeminiDecision({
    ...(apiKey ? { apiKey } : {}),
    ...(openaiApiKey ? { openaiApiKey } : {}),
    inputText: `Task requested: ${description.slice(0, 900)}${toolsSummary}${inputsSummary}`,
    feature: 'task_route',
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    timeoutMs: input.timeoutMs ?? 2_000,
    questions: {
      can_handle_inline: {
        type: 'noul',
        instructions:
          'Can this task be answered completely using the available inline tools (web search, email/calendar/MCP reads, timers, reminders, places, travel time, memory) without needing a headless browser, shell, coding environment, login portal, seat map, checkout, or form submission?',
      },
      needs_browser_vm: {
        type: 'noul',
        instructions:
          'Does this task genuinely require a real browser, shell, coding/git, interactive seat map/inventory, live checkout/booking, logged-in portal, screenshot capture, or multi-site scraping?',
      },
      execution_lane: {
        type: 'choice',
        instructions: 'Pick the cheapest execution lane that can complete this task accurately.',
        criteria: {
          inline_tools:
            'Fully solvable with inline chat tools (email/calendar/MCP, timers, reminders, places, memory, simple web search).',
          zero_vm_lookup:
            'Pure read-only public web lookup, comparison, summary, or reading a public URL/docs page with no login, checkout, live stock/seat map, screenshot, or coding.',
          light_vm:
            'Straightforward browser navigation, checking a site/store/price/stock/showtimes, filling simple forms, or taking a screenshot (no complex coding or multi-step payment debugging).',
          standard_vm:
            'Multi-step web booking/checkout, logged-in portal workflows, moderate coding/script execution, or multi-site shopping comparisons with exact totals.',
          hard_vm:
            'Complex software engineering across a repo (debugging, refactoring, builds/PRs), intricate multi-constraint workflows, or high-stakes multi-system automation.',
        },
      },
      complexity: {
        type: 'score',
        instructions: 'Rate how many autonomous steps and how much reasoning depth this task needs.',
        criteria: [
          'Trivial single lookup or 1-3 step check',
          'Routine multi-step browse, form fill, or single-site extraction (4-10 steps)',
          'Complex checkout, multi-site comparison, or scoped coding task (10-20 steps)',
          'Deep multi-file software engineering, debugging, or intricate workflow (20+ steps)',
        ],
      },
      skill_browser: {
        type: 'noul',
        instructions: 'Does this task need opening websites, reading web pages, or interacting with a browser?',
      },
      skill_checkout: {
        type: 'noul',
        instructions: 'Does this task involve paying a bill, buying/ordering an item, booking/reserving tickets/tables/hotels, or checkout?',
      },
      skill_shopping: {
        type: 'noul',
        instructions: 'Does this task involve finding products, comparing store prices/shipping totals, or checking store stock/direct product URLs?',
      },
      skill_visual: {
        type: 'noul',
        instructions: 'Does this task ask for a screenshot, seat map, showtimes grid, chart, confirmation image, or visual UI inspection?',
      },
      skill_coding: {
        type: 'noul',
        instructions: 'Does this task involve git, code editing, scripts, terminal/shell commands, tests, builds, CSV/data processing, or software repositories?',
      },
    },
  }).catch(() => null);

  if (!decision) return null;

  const inlineProb = decision.answers.can_handle_inline?.noul ?? 0;
  const vmProb = decision.answers.needs_browser_vm?.noul ?? 1;
  const rawLane = decision.answers.execution_lane?.choice as TaskExecutionLane | undefined;
  const lane: TaskExecutionLane = rawLane && VALID_LANES.has(rawLane) ? rawLane : 'standard_vm';
  const complexityScore = decision.answers.complexity?.score;

  const skills: HostedTaskSkillName[] = [];
  for (const { key, skill } of SKILL_KEYS) {
    const p = decision.answers[key]?.noul;
    if (typeof p === 'number' && p >= SKILL_MIN_PROB) {
      skills.push(skill);
    }
  }
  if ((skills.includes('checkout') || skills.includes('shopping') || skills.includes('visual')) && !skills.includes('browser')) {
    skills.unshift('browser');
  }
  if (skills.length === 0) {
    skills.push('browser');
  }

  const redirectInline = !hasInputs && inlineProb >= INLINE_REDIRECT_MIN_PROB && vmProb <= INLINE_REDIRECT_MAX_VM_PROB;
  const hasInteractiveSkill =
    skills.includes('checkout') || skills.includes('visual') || skills.includes('coding');
  const zeroVmEligible =
    !hasInputs &&
    !redirectInline &&
    !hasInteractiveSkill &&
    lane === 'zero_vm_lookup' &&
    vmProb <= ZERO_VM_MAX_VM_PROB;
  const zeroVmComplexity: 'simple' | 'research' =
    (typeof complexityScore === 'number' && complexityScore >= 1.5) || description.length > 180
      ? 'research'
      : 'simple';

  const effectiveVmLane: TaskExecutionLane =
    hasInputs && (lane === 'inline_tools' || lane === 'zero_vm_lookup')
      ? 'standard_vm'
      : lane === 'light_vm' && (skills.includes('coding') || skills.includes('checkout'))
        ? 'standard_vm'
        : lane;

  return {
    source: 'decision_model',
    redirectInline,
    inlineProb,
    vmProb,
    lane: effectiveVmLane,
    zeroVmEligible,
    zeroVmComplexity,
    skills,
    maxSteps: mapComplexityToMaxSteps(complexityScore, effectiveVmLane),
    ...(redirectInline
      ? { hint: 'This looks doable directly with your inline tools — try those first before starting background work.' }
      : {}),
  };
}

/** Converts a full pre-router decision into the compact VM hint passed to the hosted task engine. */
export function toHostedTaskRouteHint(decision: DelegatedTaskRouteDecision): HostedTaskRouteHint {
  const vmLane: HostedTaskRouteHint['lane'] =
    decision.lane === 'hard_vm'
      ? 'hard_vm'
      : decision.lane === 'light_vm'
        ? 'light_vm'
        : 'standard_vm';
  return {
    lane: vmLane,
    skills: decision.skills,
    maxSteps: decision.maxSteps,
    source: decision.source,
  };
}
