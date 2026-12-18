import { redactSecrets } from './redact.js';

/**
 * Which agent runs a task, and what it needs.
 *
 * Delegated work belongs on the subscription: `agy -p "<task>"` on agy's own
 * sign-in, so a task spends AI Pro quota rather than API tokens. The Gemini API
 * key is for duplex and the fast tool calls in the voice loop, not for tasks, so
 * it is not injected into a task environment by default.
 *
 * A pinned command (GRANOLA_BOAT_TASK_COMMAND) wins, and gets its own provider
 * key when one is configured. `api-key` mode exists for an environment that
 * cannot hold a sign-in; it is not the fallback.
 *
 * A key is never part of a command. It travels as a sandbox environment
 * variable (Boat: `env` on create,
 * docs.boat.dev/api/reference/sandboxes/create-sandbox.md) or as a subprocess
 * variable locally, and it is redacted from anything logged.
 */

export type AgentRunnerKind = 'agy' | 'claude' | 'codex';

export interface AgentCommandChoice {
  runner: AgentRunnerKind;
  /** The command template. `{task}` is replaced with the shell-quoted task. */
  command: string;
  /** Provider keys to inject. Empty when the runner uses its own sign-in. */
  env: Record<string, string>;
  /** The variable name that carries the key, when there is one. */
  keyName?: string;
  /** One line for the README and the startup log: what bills what. */
  note: string;
}

/**
 * `subscription`: agy on its own sign-in, no provider key injected. The default.
 * `api-key`: the runner follows whichever provider key is configured.
 */
export type TaskRunnerMode = 'subscription' | 'api-key';

export interface AgentKeys {
  geminiApiKey?: string | undefined;
  anthropicApiKey?: string | undefined;
  openaiApiKey?: string | undefined;
}

/** The variable each runner reads, so an override still gets the right key. */
const KEY_FOR_RUNNER: Record<AgentRunnerKind, string> = {
  agy: 'GEMINI_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  codex: 'OPENAI_API_KEY',
};

export function runnerForCommand(command: string): AgentRunnerKind {
  const first = command.trim().split(/\s+/)[0] ?? '';
  const bin = first.split('/').pop() ?? first;
  if (bin === 'claude') return 'claude';
  if (bin === 'codex') return 'codex';
  return 'agy';
}

function keyFor(runner: AgentRunnerKind, keys: AgentKeys): string | undefined {
  switch (runner) {
    case 'agy':
      return keys.geminiApiKey;
    case 'claude':
      return keys.anthropicApiKey;
    case 'codex':
      return keys.openaiApiKey;
  }
}

/**
 * Picks the runner and the environment its key travels in.
 *
 * An explicit `override` command wins, and still gets the key for whichever
 * binary it names. Without an override: a Gemini key means agy, an Anthropic
 * key means claude, an OpenAI key means codex, and with no key at all agy runs
 * on its own sign-in (which is why the note says so).
 */
export function chooseAgentCommand(
  keys: AgentKeys,
  override?: string,
  mode: TaskRunnerMode = 'subscription',
): AgentCommandChoice {
  const command = override !== undefined && override.trim() !== '' ? override.trim() : undefined;

  if (command === undefined && mode === 'subscription') {
    // The subscription path: agy runs on whatever sign-in it finds, and no API
    // key enters the task environment at all.
    return {
      runner: 'agy',
      command: defaultCommand('agy'),
      env: {},
      note: 'agy -p on the subscription sign-in; no API key is injected, so the task spends plan quota',
    };
  }

  const runner: AgentRunnerKind = command === undefined ? defaultRunner(keys) : runnerForCommand(command);

  // A pinned command is an explicit choice, so it gets its own key when there
  // is one. Otherwise the key follows the runner the mode selected.
  const key = keyFor(runner, keys);
  const keyName = KEY_FOR_RUNNER[runner];
  const env: Record<string, string> = key === undefined ? {} : { [keyName]: key };

  return {
    runner,
    command: command ?? defaultCommand(runner),
    env,
    ...(key === undefined ? {} : { keyName }),
    note: noteFor(runner, key !== undefined),
  };
}

/** Only reached in api-key mode, or for a pinned command. */
function defaultRunner(keys: AgentKeys): AgentRunnerKind {
  if (keys.geminiApiKey !== undefined) return 'agy';
  if (keys.anthropicApiKey !== undefined) return 'claude';
  if (keys.openaiApiKey !== undefined) return 'codex';
  return 'agy';
}

function defaultCommand(runner: AgentRunnerKind): string {
  switch (runner) {
    case 'agy':
      return 'agy -p {task}';
    case 'claude':
      return 'claude -p {task}';
    case 'codex':
      return 'codex exec {task}';
  }
}

function noteFor(runner: AgentRunnerKind, hasKey: boolean): string {
  if (!hasKey) {
    return `${runner} runs on its own sign-in; no provider key is configured`;
  }
  if (runner === 'agy') {
    return 'agy -p with GEMINI_API_KEY: requests go to the Gemini API and bill it, not AI Pro quota';
  }
  return `${runner} -p with ${KEY_FOR_RUNNER[runner]}`;
}

/** Every secret this choice carries, for redaction. */
export function secretsOf(choice: AgentCommandChoice): string[] {
  return Object.values(choice.env);
}

/** True when the command template itself leaks a secret. Should never happen. */
export function commandLeaksSecret(choice: AgentCommandChoice): boolean {
  return redactSecrets(choice.command, secretsOf(choice)) !== choice.command;
}
