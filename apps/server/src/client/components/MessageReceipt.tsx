import { IconCheckmark2Small } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCheckmark2Small';
import { IconClock } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconClock';
import { IconDoubleCheckmark2Small } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconDoubleCheckmark2Small';
import { formatClock, RECEIPT, receiptLabel, type ReceiptPhase } from '@eevee/shared';

const LABELS = ['Sending', 'Sent', 'Read'] as const;

/** Sending (clock), Sent (one check), then Read (two checks) with timestamp under the newest message. */
export function MessageReceipt({ phase, at }: { phase: ReceiptPhase; at: number }) {
  const current = receiptLabel(phase);
  const currentIndex = LABELS.indexOf(current);
  const time = formatClock(at);
  return (
    <div
      role="status"
      className="grid shrink-0 justify-items-end self-end text-[var(--muted)] tabular-nums select-none"
      style={{
        height: RECEIPT.height,
        marginTop: RECEIPT.marginTop,
        paddingRight: RECEIPT.endInset,
        fontSize: RECEIPT.fontSize,
        lineHeight: `${RECEIPT.height}px`,
      }}
    >
      {LABELS.map((label, index) => {
        const shown = label === current;
        const offset = index < currentIndex ? -RECEIPT.shift : RECEIPT.shift;
        return (
          <span
            key={label}
            aria-hidden={!shown}
            className="col-start-1 row-start-1 flex items-center whitespace-nowrap transition-[opacity,transform,filter] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
            style={{
              gap: RECEIPT.gap,
              opacity: shown ? 1 : 0,
              transform: shown ? 'none' : `translateY(${offset}px)`,
              filter: shown ? 'none' : 'blur(3px)',
              transitionDuration: `${RECEIPT.swapMs}ms`,
            }}
          >
            {label === 'Read' ? (
              <IconDoubleCheckmark2Small size={RECEIPT.icon} aria-hidden="true" className="text-[var(--receipt-read)]" />
            ) : label === 'Sent' ? (
              <IconCheckmark2Small size={RECEIPT.icon} aria-hidden="true" />
            ) : (
              <IconClock size={RECEIPT.icon - 2} aria-hidden="true" />
            )}
            <span>{label === 'Sending' ? label : `${label} · ${time}`}</span>
          </span>
        );
      })}
    </div>
  );
}
