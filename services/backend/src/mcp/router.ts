import {
  buildIdempotencyKey,
  schedulingForUrgency,
  type ConfirmationActionKind,
  type ConfirmationStore,
  type IdempotencyStore,
  type McpToolDescriptor,
  type MemoryStore,
  type MoneyAmount,
  type ResultUrgency,
  type SchedulingMode,
  type ToolDefinition,
  type ToolInvocation,
  type ToolName,
  type ToolResult,
} from '@granola/shared';
import type { BackendConfig } from '../config.js';
import type { Logger } from '../log.js';
import type { ResultScheduler } from '../scheduling/scheduler.js';
import { ConfirmationGate, type ConfirmationPrompt, type NewConfirmationRequest } from '../safety/confirmation-gate.js';

export interface ToolContext {
  config: BackendConfig;
  memory: MemoryStore;
  idempotency: IdempotencyStore;
  confirmations: ConfirmationStore;
  scheduler: ResultScheduler;
  log: Logger;
}

/** What a BLOCKING tool tells the gate before it may run. */
export interface ActionDescription {
  actionKind: ConfirmationActionKind;
  /** One spoken sentence that states the action and the amount. */
  summary: string;
  details: string;
  amount?: MoneyAmount;
  target?: string;
}

export interface ToolOutcome {
  output?: unknown;
  error?: { code: string; message: string };
  urgency?: ResultUrgency;
  scheduling?: SchedulingMode;
}

export type ToolHandler = (invocation: ToolInvocation, ctx: ToolContext) => Promise<ToolOutcome>;

export interface ToolRegistration {
  definition: ToolDefinition;
  /**
   * Required for BLOCKING tools. Turns the input into the words a human will
   * approve, so the gate never approves something the model did not describe.
   */
  describe?: (input: unknown, ctx: ToolContext) => ActionDescription | Promise<ActionDescription>;
  execute: ToolHandler;
}

export class ToolRouter {
  private readonly tools = new Map<string, ToolRegistration>();

  constructor(private readonly log: Logger) {}

  register(registration: ToolRegistration): this {
    const { definition } = registration;
    if (definition.effect === 'BLOCKING') {
      if (registration.describe === undefined) {
        throw new Error(`BLOCKING tool ${definition.name} must provide describe()`);
      }
      if (definition.idempotent !== true) {
        throw new Error(`BLOCKING tool ${definition.name} must declare idempotent: true`);
      }
    }
    this.tools.set(definition.name, registration);
    return this;
  }

  registerAll(registrations: ToolRegistration[]): this {
    for (const registration of registrations) this.register(registration);
    return this;
  }

  list(): McpToolDescriptor[] {
    return [...this.tools.values()].map(({ definition }) => ({
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      annotations: {
        readOnlyHint: definition.effect === 'NON_BLOCKING',
        destructiveHint: definition.effect === 'BLOCKING',
        idempotentHint: definition.idempotent === true,
      },
    }));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Tools that outlive a single turn are accepted asynchronously. */
  isLongRunning(name: string): boolean {
    return this.tools.get(name)?.definition.longRunning === true;
  }

  /**
   * Single entry point for every tool call, from the voice loop or from MCP.
   *
   * BLOCKING tools never execute here without a consumed confirmation and a
   * claimed idempotency key. NON_BLOCKING tools run straight through.
   */
  async call(invocation: ToolInvocation, ctx: ToolContext): Promise<ToolResult> {
    const registration = this.tools.get(invocation.toolName);
    if (registration === undefined) {
      return {
        callId: invocation.callId,
        toolName: invocation.toolName,
        status: 'error',
        error: { code: 'unknown_tool', message: `No tool named ${String(invocation.toolName)}` },
        scheduling: 'WHEN_IDLE',
      };
    }

    if (registration.definition.effect === 'NON_BLOCKING') {
      return this.runNonBlocking(registration, invocation, ctx);
    }
    return this.runBlocking(registration, invocation, ctx);
  }

  private async runNonBlocking(
    registration: ToolRegistration,
    invocation: ToolInvocation,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    // A read-only call may still carry a key when the caller wants replay safety.
    if (invocation.idempotencyKey !== undefined) {
      const claim = await ctx.idempotency.claim(invocation.idempotencyKey, String(invocation.toolName));
      if (claim.outcome === 'completed') {
        return this.replay(invocation, claim.record.resultJson, claim.record.key);
      }
      if (claim.outcome === 'in_flight') {
        return {
          callId: invocation.callId,
          toolName: invocation.toolName,
          status: 'error',
          error: { code: 'in_flight', message: 'An identical call is already running' },
          scheduling: 'WHEN_IDLE',
        };
      }
    }

    const outcome = await this.execute(registration, invocation, ctx);
    if (invocation.idempotencyKey !== undefined) {
      if (outcome.error === undefined) {
        await ctx.idempotency.complete(invocation.idempotencyKey, outcome.output ?? null);
      } else {
        await ctx.idempotency.fail(invocation.idempotencyKey, outcome.error.message);
      }
    }
    return this.toResult(invocation, outcome);
  }

  private async runBlocking(
    registration: ToolRegistration,
    invocation: ToolInvocation,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const describe = registration.describe;
    if (describe === undefined) {
      return this.errorResult(invocation, 'misconfigured', 'BLOCKING tool without describe()');
    }

    const description = await describe(invocation.input, ctx);
    const idempotencyKey =
      invocation.idempotencyKey ??
      buildIdempotencyKey({
        toolName: String(invocation.toolName),
        actionKind: description.actionKind,
        ...(description.target !== undefined ? { target: description.target } : {}),
        ...(description.amount !== undefined
          ? { amountMinor: description.amount.amountMinor, currency: description.amount.currency }
          : {}),
        bucket: new Date().toISOString().slice(0, 10),
      });

    // 1. Already done: return the original answer, never run it twice.
    const existing = await ctx.idempotency.get(idempotencyKey);
    if (existing?.status === 'completed') {
      return this.replay(invocation, existing.resultJson, idempotencyKey);
    }

    // 2. No approval yet: stop at the gate and ask the human.
    if (invocation.confirmationId === undefined) {
      const prompt = buildPrompt(ctx, {
        idempotencyKey,
        toolName: String(invocation.toolName),
        actionKind: description.actionKind,
        summary: description.summary,
        details: description.details,
        ...(description.amount !== undefined ? { amount: description.amount } : {}),
        ...(description.target !== undefined ? { target: description.target } : {}),
        ...(invocation.sessionId !== undefined ? { sessionId: invocation.sessionId } : {}),
      });
      await ctx.confirmations.create(prompt.request);
      ctx.log.info('blocking action awaiting confirmation', {
        tool: invocation.toolName,
        confirmationId: prompt.request.id,
        idempotencyKey,
      });
      return {
        callId: invocation.callId,
        toolName: invocation.toolName,
        status: 'pending_confirmation',
        confirmationId: prompt.request.id,
        idempotencyKey,
        output: {
          confirmationId: prompt.request.id,
          spoken: prompt.spoken,
          notification: prompt.notification,
          expiresAt: prompt.request.expiresAt,
        },
        // A pending confirmation needs the user's attention now.
        scheduling: 'INTERRUPT',
      };
    }

    // 3. Approval presented: it must be claimed, unused and unexpired.
    const consumed = await ctx.confirmations.consume(invocation.confirmationId);
    if (!consumed) {
      const record = await ctx.confirmations.get(invocation.confirmationId);
      const decision = record?.decision?.status;
      const state = record === undefined ? 'not_found' : (decision ?? record.status);
      const denied = decision === 'denied';
      return {
        callId: invocation.callId,
        toolName: invocation.toolName,
        status: denied ? 'denied' : 'error',
        error: {
          code: denied ? 'denied' : `confirmation_${state}`,
          message: denied
            ? 'The user declined this action'
            : `Confirmation ${invocation.confirmationId} is ${state}; a new request is required`,
        },
        confirmationId: invocation.confirmationId,
        scheduling: 'INTERRUPT',
      };
    }

    // 4. Claim the key. Only one caller ever gets 'claimed'.
    const claim = await ctx.idempotency.claim(idempotencyKey, String(invocation.toolName));
    if (claim.outcome === 'completed') {
      return this.replay(invocation, claim.record.resultJson, idempotencyKey);
    }
    if (claim.outcome === 'in_flight') {
      return this.errorResult(
        invocation,
        'in_flight',
        'This action is already executing under the same idempotency key',
      );
    }

    const outcome = await this.execute(registration, invocation, ctx);
    if (outcome.error === undefined) {
      await ctx.idempotency.complete(idempotencyKey, outcome.output ?? null);
    } else {
      await ctx.idempotency.fail(idempotencyKey, outcome.error.message);
      // The approval was spent on a failure: say so instead of leaving it claimed.
      await ctx.confirmations.fail(invocation.confirmationId, outcome.error.message);
    }
    return this.toResult(invocation, outcome, idempotencyKey);
  }

  private async execute(
    registration: ToolRegistration,
    invocation: ToolInvocation,
    ctx: ToolContext,
  ): Promise<ToolOutcome> {
    try {
      return await registration.execute(invocation, ctx);
    } catch (error) {
      this.log.error('tool threw', {
        tool: invocation.toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        error: { code: 'tool_exception', message: error instanceof Error ? error.message : String(error) },
        urgency: 'urgent',
      };
    }
  }

  private toResult(invocation: ToolInvocation, outcome: ToolOutcome, idempotencyKey?: string): ToolResult {
    const scheduling = outcome.scheduling ?? schedulingForUrgency(outcome.urgency ?? 'routine');
    const base = {
      callId: invocation.callId,
      toolName: invocation.toolName,
      scheduling,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    };
    if (outcome.error !== undefined) {
      // Keep the output on a failure: the machine id and exit code are what
      // make it traceable.
      return {
        ...base,
        status: 'error',
        error: outcome.error,
        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
      };
    }
    return { ...base, status: 'ok', output: outcome.output ?? null };
  }

  private replay(invocation: ToolInvocation, resultJson: string | undefined, key: string): ToolResult {
    let output: unknown = null;
    if (resultJson !== undefined) {
      try {
        output = JSON.parse(resultJson);
      } catch {
        output = resultJson;
      }
    }
    return {
      callId: invocation.callId,
      toolName: invocation.toolName,
      status: 'replayed',
      output,
      scheduling: 'WHEN_IDLE',
      idempotencyKey: key,
    };
  }

  private errorResult(invocation: ToolInvocation, code: string, message: string): ToolResult {
    return {
      callId: invocation.callId,
      toolName: invocation.toolName,
      status: 'error',
      error: { code, message },
      scheduling: 'INTERRUPT',
    };
  }
}

function buildPrompt(ctx: ToolContext, input: NewConfirmationRequest): ConfirmationPrompt {
  // The gate owns id, createdAt and expiresAt, so only the intent is passed in.
  if (!(ctx.confirmations instanceof ConfirmationGate)) {
    throw new Error('The tool context must be wired with a ConfirmationGate');
  }
  return ctx.confirmations.buildPrompt(input);
}

export type { ToolName };
