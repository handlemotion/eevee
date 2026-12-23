import { MESSAGE_BUBBLE, REPLY_THREAD, replySummaryLabel, type ReplyTo } from '@eevee/shared';

const W = 72;
const H = REPLY_THREAD.height;
const R = REPLY_THREAD.cornerRadius;
const EDGE = REPLY_THREAD.edgeInset;
const STROKE = REPLY_THREAD.strokeWidth;

/** Curved iMessage-style thread line dropping from the parent bubble toward the reply bubble. */
export function ReplyConnector({
  fromSide,
  toSide,
  onClick,
}: {
  fromSide: 'left' | 'right';
  toSide: 'left' | 'right';
  onClick?: () => void;
}) {
  const yEnd = H - STROKE;
  let d: string;
  let align: string;

  if (fromSide === 'left' && toSide === 'right') {
    align = 'self-start';
    d = `M ${EDGE} 0 L ${EDGE} ${yEnd - R} Q ${EDGE} ${yEnd} ${EDGE + R} ${yEnd} L ${W - 8} ${yEnd}`;
  } else if (fromSide === 'right' && toSide === 'left') {
    align = 'self-end';
    const x = W - EDGE;
    d = `M ${x} 0 L ${x} ${yEnd - R} Q ${x} ${yEnd} ${x - R} ${yEnd} L 8 ${yEnd}`;
  } else if (fromSide === 'left') {
    align = 'self-start';
    d = `M ${EDGE} 0 L ${EDGE} ${yEnd - R} Q ${EDGE} ${yEnd} ${EDGE + R} ${yEnd} L ${EDGE + R + 10} ${yEnd}`;
  } else {
    align = 'self-end';
    const x = W - EDGE;
    d = `M ${x} 0 L ${x} ${yEnd - R} Q ${x} ${yEnd} ${x - R} ${yEnd} L ${x - R - 10} ${yEnd}`;
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Open reply thread"
      className={`${align} block cursor-pointer border-0 bg-transparent p-0 transition-opacity hover:opacity-75`}
      style={{
        width: W,
        height: H,
        marginTop: REPLY_THREAD.topGap,
        marginBottom: REPLY_THREAD.bottomGap,
        opacity: REPLY_THREAD.lineOpacity,
      }}
    >
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} fill="none" aria-hidden="true">
        <path d={d} stroke="var(--tertiary)" strokeWidth={STROKE} strokeLinecap="round" />
      </svg>
    </button>
  );
}

/** Dimmed quoted parent bubble shown when replying to an earlier non-adjacent message. */
export function QuotedParentBubble({
  replyTo,
  toSide,
  onClick,
}: {
  replyTo: ReplyTo;
  toSide: 'left' | 'right';
  onClick: () => void;
}) {
  const fromSide: 'left' | 'right' = replyTo.role === 'user' ? 'right' : 'left';
  return (
    <div className="flex w-full flex-col">
      <button
        type="button"
        onClick={onClick}
        aria-label={`Open reply thread for ${replyTo.text}`}
        style={{ borderRadius: MESSAGE_BUBBLE.borderRadius - 4, opacity: REPLY_THREAD.quotedOpacity }}
        className={`${
          fromSide === 'right' ? 'self-end bg-[var(--input-bg)]' : 'self-start bg-[var(--dork-bubble)]'
        } max-w-[72%] cursor-pointer border border-[var(--card-border)] px-3.5 py-2.5 text-left text-[13.5px] leading-[19px] text-[var(--muted)] transition-opacity hover:opacity-80`}
      >
        <span className="line-clamp-2 break-words">{replyTo.text}</span>
      </button>
      <ReplyConnector fromSide={fromSide} toSide={toSide} onClick={onClick} />
    </div>
  );
}

/** Clickable "2 Replies" link shown underneath the latest reply of a thread. */
export function ReplyCountLink({
  count,
  side,
  onClick,
}: {
  count: number;
  side: 'left' | 'right';
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`${
        side === 'right' ? 'self-end' : 'self-start'
      } mt-1 cursor-pointer border-0 bg-transparent px-1 py-0.5 text-[13px] font-medium text-[var(--link)] opacity-80 transition-opacity hover:opacity-100`}
    >
      {replySummaryLabel(count)}
    </button>
  );
}
