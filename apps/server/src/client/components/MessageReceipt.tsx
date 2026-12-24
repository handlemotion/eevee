import { IconCheckmark2Small } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCheckmark2Small';
import { IconDoubleCheckmark2Small } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconDoubleCheckmark2Small';
import { RECEIPT, receiptLabel, type ReceiptPhase } from '@eevee/shared';

/** Sent, then Read, under the newest message. Takes its space while sending, so nothing jumps. */
export function MessageReceipt({ phase }: { phase: ReceiptPhase }) {
  const current = receiptLabel(phase);
  return (
    <div
      role="status"
      className="grid shrink-0 justify-items-end self-end text-[var(--muted)] select-none"
      style={{
        height: RECEIPT.height,
        marginTop: RECEIPT.marginTop,
        paddingRight: RECEIPT.endInset,
        fontSize: RECEIPT.fontSize,
        lineHeight: `${RECEIPT.height}px`,
      }}
    >
      {(['Sent', 'Read'] as const).map((label) => (
        <span
          key={label}
          aria-hidden={label !== current}
          className="col-start-1 row-start-1 flex items-center transition-[opacity,transform,filter] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
          style={{
            gap: RECEIPT.gap,
            opacity: label === current ? 1 : 0,
            // Read waits below; Sent leaves upward.
            transform:
              label === current ? 'none' : `translateY(${label === 'Read' || !current ? RECEIPT.shift : -RECEIPT.shift}px)`,
            filter: label === current ? 'none' : 'blur(3px)',
            transitionDuration: `${RECEIPT.swapMs}ms`,
          }}
        >
          {label}
          {label === 'Read' ? (
            <IconDoubleCheckmark2Small size={RECEIPT.icon} aria-hidden="true" className="text-[var(--user-bubble)]" />
          ) : (
            <IconCheckmark2Small size={RECEIPT.icon} aria-hidden="true" />
          )}
        </span>
      ))}
    </div>
  );
}
