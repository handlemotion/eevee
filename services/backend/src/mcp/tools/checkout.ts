import { formatAmount, type MoneyAmount } from '@granola/shared';
import type { ToolOutcome, ToolRegistration } from '../router.js';

/**
 * Ordering, split into the two halves the safety model requires.
 *
 * prepare_order is NON_BLOCKING: it prices the cart and changes nothing.
 * place_order is BLOCKING: it goes through the confirmation gate with an
 * idempotency key before any charge is attempted.
 */

export interface OrderLine {
  name: string;
  quantity: number;
  priceMinor: number;
}

export interface ChargeInput {
  idempotencyKey: string;
  amount: MoneyAmount;
  merchant: string;
  description: string;
}

export interface PaymentAdapter {
  readonly name: string;
  readonly configured: boolean;
  charge(input: ChargeInput): Promise<{ receiptId: string; total: MoneyAmount }>;
}

/**
 * TODO(credentials): implement a real payment adapter. The default refuses to
 * charge, so the scaffold can never spend money by accident.
 */
export class UnconfiguredPaymentAdapter implements PaymentAdapter {
  readonly name = 'unconfigured';
  readonly configured = false;

  async charge(): Promise<{ receiptId: string; total: MoneyAmount }> {
    throw new Error(
      'No payment adapter is configured. Implement PaymentAdapter and wire it in createOrderTools().',
    );
  }
}

export function createOrderTools(payment: PaymentAdapter = new UnconfiguredPaymentAdapter()): ToolRegistration[] {
  return [prepareOrderTool(), placeOrderTool(payment)];
}

function readLines(input: unknown): OrderLine[] | string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const items = raw.items;
  if (!Array.isArray(items) || items.length === 0) return 'items must be a non-empty array';
  const lines: OrderLine[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) return 'each item must be an object';
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.name !== 'string' || candidate.name.trim() === '') return 'each item needs a name';
    const quantity = typeof candidate.quantity === 'number' ? candidate.quantity : 1;
    const priceMinor = typeof candidate.priceMinor === 'number' ? candidate.priceMinor : NaN;
    if (!Number.isFinite(priceMinor)) return `item "${candidate.name}" needs priceMinor`;
    lines.push({ name: candidate.name.trim(), quantity, priceMinor });
  }
  return lines;
}

function readAmount(input: unknown): MoneyAmount | string {
  const raw = (input ?? {}) as Record<string, unknown>;
  const amount = raw.amount;
  if (typeof amount !== 'object' || amount === null) return 'amount is required';
  const candidate = amount as Record<string, unknown>;
  if (typeof candidate.amountMinor !== 'number' || !Number.isInteger(candidate.amountMinor)) {
    return 'amount.amountMinor must be an integer number of minor units';
  }
  if (typeof candidate.currency !== 'string' || candidate.currency.length !== 3) {
    return 'amount.currency must be a 3-letter ISO code';
  }
  return { amountMinor: candidate.amountMinor, currency: candidate.currency.toUpperCase() };
}

function prepareOrderTool(): ToolRegistration {
  return {
    definition: {
      name: 'prepare_order',
      description:
        'Price a cart without ordering. Read-only: returns line items and the total for the user to review.',
      effect: 'NON_BLOCKING',
      inputSchema: {
        type: 'object',
        properties: {
          merchant: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                quantity: { type: 'integer', minimum: 1 },
                priceMinor: { type: 'integer', minimum: 0 },
              },
              required: ['name', 'priceMinor'],
            },
          },
          currency: { type: 'string' },
        },
        required: ['merchant', 'items'],
        additionalProperties: false,
      },
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const lines = readLines(invocation.input);
      if (typeof lines === 'string') return { error: { code: 'invalid_input', message: lines } };
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const merchant = typeof raw.merchant === 'string' ? raw.merchant : 'unknown merchant';
      const currency = typeof raw.currency === 'string' ? raw.currency.toUpperCase() : 'EUR';
      const totalMinor = lines.reduce((sum, line) => sum + line.priceMinor * line.quantity, 0);
      const total: MoneyAmount = { amountMinor: totalMinor, currency };

      // Remember the intent so a later place_order can be grounded in it.
      await ctx.memory.save({
        kind: 'active_task',
        text: `Prepared an order at ${merchant}: ${lines
          .map((line) => `${line.quantity}x ${line.name}`)
          .join(', ')} for ${formatAmount(total)}.`,
        metadata: { merchant, totalMinor, currency },
      });

      return {
        output: {
          merchant,
          lines,
          total,
          totalFormatted: formatAmount(total),
          note: 'Nothing was ordered. place_order requires a human confirmation.',
        },
      };
    },
  };
}

function placeOrderTool(payment: PaymentAdapter): ToolRegistration {
  return {
    definition: {
      name: 'place_order',
      description:
        'Place a priced order. Irreversible and spend-bearing: always goes through the confirmation gate.',
      effect: 'BLOCKING',
      idempotent: true,
      confirmationLabel: 'Place order',
      inputSchema: {
        type: 'object',
        properties: {
          merchant: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
          amount: {
            type: 'object',
            properties: {
              amountMinor: { type: 'integer', minimum: 1 },
              currency: { type: 'string' },
            },
            required: ['amountMinor', 'currency'],
          },
          notes: { type: 'string' },
        },
        required: ['merchant', 'items', 'amount'],
        additionalProperties: false,
      },
    },
    describe: (input) => {
      const lines = readLines(input);
      const amount = readAmount(input);
      const raw = (input ?? {}) as Record<string, unknown>;
      const merchant = typeof raw.merchant === 'string' ? raw.merchant : 'the merchant';
      const lineSummary =
        typeof lines === 'string'
          ? 'an unspecified cart'
          : lines.map((line) => `${line.quantity}x ${line.name}`).join(', ');
      const total = typeof amount === 'string' ? 'an unknown amount' : formatAmount(amount);
      return {
        actionKind: 'purchase',
        summary: `Order ${lineSummary} from ${merchant} for ${total}`,
        details:
          typeof lines === 'string'
            ? `Cart could not be read: ${lines}`
            : [`Merchant: ${merchant}`, ...lines.map((line) => `- ${line.quantity}x ${line.name}`), `Total: ${total}`].join(
                '\n',
              ),
        ...(typeof amount === 'string' ? {} : { amount }),
        target: merchant,
      };
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const amount = readAmount(invocation.input);
      if (typeof amount === 'string') return { error: { code: 'invalid_input', message: amount } };
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const merchant = typeof raw.merchant === 'string' ? raw.merchant : 'unknown merchant';

      if (!payment.configured) {
        return {
          error: {
            code: 'payment_not_configured',
            message:
              'No payment adapter is configured, so nothing was charged and nothing was ordered. ' +
              'TODO(credentials): implement PaymentAdapter and pass it to createOrderTools().',
          },
          urgency: 'urgent',
        };
      }

      const receipt = await payment.charge({
        idempotencyKey: invocation.idempotencyKey ?? 'missing-key',
        amount,
        merchant,
        description: typeof raw.notes === 'string' ? raw.notes : 'Voice order',
      });
      return { output: { merchant, receiptId: receipt.receiptId, total: receipt.total } };
    },
  };
}
