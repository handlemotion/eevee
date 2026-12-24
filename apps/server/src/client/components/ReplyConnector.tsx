import { MESSAGE_BUBBLE, MESSAGE_TEXT, REPLY_THREAD, replySummaryLabel, type ReplyOpening, type ReplyTo } from '@eevee/shared';
import { CHAT_CARD_WIDTH_CLASS } from './SmoothHeight.js';

type Side = 'left' | 'right';

const { strokeWidth: STROKE, cornerRadius, edgeInset, gap: GAP, endGap: END_GAP, quote: QUOTE } = REPLY_THREAD;
const LINE = 'var(--reply-line)';
const ELBOW_HEIGHT = GAP + MESSAGE_BUBBLE.paddingY + MESSAGE_TEXT.desktop.lineHeight / 2 + STROKE / 2;

/**
 * Where a card or album leaves the line room to curve into its side (`minElbowRoom`), as window widths:
 * its width, the room and the chat's 14px gutters. A two-column album always does.
 */
function elbowClasses(opening: Exclude<ReplyOpening, 'bubble'>): { stem: string; elbow: string } {
  if (opening === 'card') return { stem: 'min-[504px]:hidden', elbow: 'hidden min-[504px]:flex' };
  if (opening > 300) return { stem: 'min-[424px]:hidden', elbow: 'hidden min-[424px]:flex' };
  return { stem: 'hidden', elbow: 'flex' };
}

/** What sits above a reply: the quote, when its parent is not right there, and the space its line crosses. */
export function ReplyLead({
  quote,
  from,
  to,
  opening,
  onClick,
}: {
  quote: ReplyTo | null;
  from: Side;
  to: Side;
  opening: ReplyOpening;
  onClick?: () => void;
}) {
  const align = from === 'right' ? 'self-end' : 'self-start';
  const stemClass = from === to ? '' : opening === 'bubble' ? 'hidden' : elbowClasses(opening).stem;
  return (
    <>
      {quote ? (
        <button
          type="button"
          onClick={onClick}
          aria-label={`Open reply thread for ${quote.text}`}
          style={{
            padding: `${QUOTE.paddingY}px ${QUOTE.paddingX}px`,
            borderRadius: QUOTE.borderRadius,
            border: `${STROKE}px solid ${LINE}`,
            minWidth: MESSAGE_BUBBLE.minWidth,
          }}
          className={`${align} max-w-[72%] cursor-pointer bg-transparent text-left text-[13.5px] leading-[19px] text-[var(--muted)] transition-colors hover:text-[var(--text)]`}
        >
          <span className="mx-auto line-clamp-2 w-fit break-words">{quote.text}</span>
        </button>
      ) : null}
      <button
        type="button"
        onClick={onClick}
        aria-label="Open reply thread"
        className={`${align} relative block shrink-0 cursor-pointer border-0 bg-transparent p-0`}
        style={{ width: edgeInset * 2, height: GAP }}
      >
        <span
          aria-hidden="true"
          className={`absolute top-0 ${stemClass}`}
          style={{ [from]: edgeInset, bottom: END_GAP, width: STROKE, background: LINE, borderRadius: `0 0 ${STROKE}px ${STROKE}px` }}
        />
      </button>
    </>
  );
}

/**
 * The line from a parent on the other side, curving into the reply at its first line. It fills the
 * space beside the bubble, so it always stops just short of the bubble, whatever its width.
 */
export function ReplyElbow({ to, opening }: { to: Side; opening: ReplyOpening }) {
  const from = to === 'right' ? 'left' : 'right';
  const line = (
    <div aria-hidden="true" className="pointer-events-none relative min-w-0 flex-1 self-stretch">
      <div
        className="absolute"
        style={{
          top: -GAP,
          height: ELBOW_HEIGHT,
          [from]: edgeInset,
          [to]: END_GAP + STROKE / 2,
          borderBottom: `${STROKE}px solid ${LINE}`,
          ...(from === 'left'
            ? { borderLeft: `${STROKE}px solid ${LINE}`, borderBottomLeftRadius: cornerRadius }
            : { borderRight: `${STROKE}px solid ${LINE}`, borderBottomRightRadius: cornerRadius }),
        }}
      >
        {/* Borders end square; this rounds the tip. */}
        <span
          className="absolute rounded-full"
          style={{ bottom: -STROKE, [to]: -STROKE / 2, width: STROKE, height: STROKE, background: LINE }}
        />
      </div>
    </div>
  );
  if (opening === 'bubble') return line;
  return (
    <div
      className={`pointer-events-none absolute inset-x-0 top-0 ${elbowClasses(opening).elbow} ${to === 'left' ? 'flex-row-reverse' : ''}`}
    >
      {line}
      {opening === 'card' ? <div className={CHAT_CARD_WIDTH_CLASS} /> : <div style={{ width: opening, maxWidth: '100%' }} />}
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
