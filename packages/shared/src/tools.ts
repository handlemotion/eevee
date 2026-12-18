import type { SchedulingMode } from './scheduling.js';

/**
 * Whether a tool may run without asking the user first.
 *
 * Read-only lookups are NON_BLOCKING. Anything irreversible (spending money,
 * booking, sending as the user, writing outside a sandbox) is BLOCKING and
 * must pass through the confirmation gate with an idempotency key.
 */
export type ToolEffect = 'NON_BLOCKING' | 'BLOCKING';

export type ToolName =
  | 'save_memory'
  | 'search_memory'
  | 'find_places'
  | 'delegate_task'
  | 'prepare_order'
  | 'place_order'
  | 'send_email'
  | (string & {});

/** A JSON Schema object, as MCP expects for a tool input. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition<Input = unknown, Output = unknown> {
  name: ToolName;
  description: string;
  effect: ToolEffect;
  inputSchema: JsonSchema;
  /**
   * True when a successful call can be repeated with the same idempotency key
   * without a second side effect. BLOCKING tools must set this.
   */
  idempotent?: boolean;
  /** Short label shown in the confirmation prompt, e.g. "Order ramen". */
  confirmationLabel?: string;
  /**
   * True when a call can outlive one turn (delegate_task). The transport
   * accepts it immediately and delivers the result later.
   */
  longRunning?: boolean;
  /** Only used by type inference; never read at runtime. */
  readonly __input?: Input;
  readonly __output?: Output;
}

export interface ToolInvocation<Input = unknown> {
  /** Correlation id from the live session function_call. */
  callId: string;
  toolName: ToolName;
  input: Input;
  /** Live session that asked for the call, when there is one. */
  sessionId?: string;
  /**
   * Required for BLOCKING tools. Derived from the concrete action so a retry
   * of the same intent cannot execute twice.
   */
  idempotencyKey?: string;
  /**
   * The confirmation the human already approved. Without it a BLOCKING tool
   * stops at the gate and returns pending_confirmation.
   */
  confirmationId?: string;
}

export type ToolResultStatus =
  | 'ok'
  | 'error'
  | 'pending_confirmation'
  | 'denied'
  | 'replayed';

export interface ToolResult<Output = unknown> {
  callId: string;
  toolName: ToolName;
  status: ToolResultStatus;
  output?: Output;
  error?: { code: string; message: string };
  /** How this result should reach the user when it returns later. */
  scheduling: SchedulingMode;
  /** Set when the call stopped at the confirmation gate. */
  confirmationId?: string;
  /** True when the result was served from an earlier identical call. */
  idempotencyKey?: string;
}

/** What an MCP client sees when it lists tools. */
export interface McpToolDescriptor {
  name: ToolName;
  description: string;
  inputSchema: JsonSchema;
  annotations?: {
    /** Maps onto MCP's readOnlyHint / destructiveHint vocabulary. */
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
}
