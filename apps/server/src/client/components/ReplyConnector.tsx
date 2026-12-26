import { MESSAGE_BUBBLE, MESSAGE_TEXT, REPLY_THREAD, replySummaryLabel, type ReplyOpening, type ReplyTo } from '@eevee/shared';
import { CHAT_CARD_WIDTH_CLASS } from './SmoothHeight.js';

type Side = 'left' | 'right';

const { strokeWidth: STROKE, cornerRadius, edgeInset, gap: GAP, endGap: END_GAP, quote: QUOTE } = REPLY_THREAD;
const LINE = 'var(--reply-line)';
/** The curved line starts `endGap` below the parent and ends at the middle of the reply's first line. */
const ELBOW_TOP = END_GAP + STROKE / 2 - GAP;
const ELBOW_HEIGHT = MESSAGE_BUBBLE.paddingY + MESSAGE_TEXT.desktop.lineHeight / 2 + STROKE / 2 - ELBOW_TOP;
const ELBOW_END = ELBOW_HEIGHT - STROKE / 2;
/** Down from the parent and around the corner; a plain line takes it from there to the reply. */
const ELBOW_CURVE = `M${STROKE / 2} 0V${ELBOW_END - cornerRadius}a${cornerRadius} ${cornerRadius} 0 0 0 ${cornerRadius} ${cornerRadius}`;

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
            padding: `${QUOTE.paddingY + STROKE}px ${QUOTE.paddingX + STROKE}px`,
            borderRadius: QUOTE.borderRadius,
            // Browsers round a 1.5px border to whole pixels; a shadow keeps it.
            boxShadow: `inset 0 0 0 ${STROKE}px ${LINE}`,
            minWidth: MESSAGE_BUBBLE.minWidth,
          }}
          className={`${align} max-w-[72%] cursor-pointer border-0 bg-transparent text-left text-[13.5px] leading-[19px] text-[var(--muted)] transition-colors hover:text-[var(--text)]`}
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
        <svg
          aria-hidden="true"
          width={STROKE}
          height={GAP}
          className={`absolute top-0 overflow-visible ${stemClass}`}
          style={{ [from]: edgeInset }}
        >
          <line x1={STROKE / 2} x2={STROKE / 2} y1={0} y2={GAP} stroke={LINE} strokeWidth={STROKE} />
        </svg>
      </button>
    </>
  );
}

/**
 * The line from a parent on the other side, curving into the reply at its first line. It fills the
 * space beside the bubble, so it always stops just short of the bubble, whatever its width, and it starts
 * just as short of the parent.
 */
export function ReplyElbow({ to, opening }: { to: Side; opening: ReplyOpening }) {
  const from = to === 'right' ? 'left' : 'right';
  const line = (
    <div aria-hidden="true" className="pointer-events-none relative min-w-0 flex-1 self-stretch">
      <div
        className="absolute"
        style={{ top: ELBOW_TOP, height: ELBOW_HEIGHT, [from]: edgeInset, [to]: END_GAP + STROKE / 2 }}
      >
        <svg
          width="100%"
          height="100%"
          fill="none"
          stroke="var(--reply-line-ink)"
          strokeWidth={STROKE}
          strokeLinecap="round"
          className="block overflow-visible"
          style={{
            ...(from === 'right' ? { transform: 'scaleX(-1)' } : undefined),
            opacity: 'var(--reply-line-alpha)',
          }}
        >
          <path d={ELBOW_CURVE} />
          <line x1={STROKE / 2 + cornerRadius} x2="100%" y1={ELBOW_END} y2={ELBOW_END} />
        </svg>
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
      } mt-1.5 cursor-pointer border-0 bg-transparent px-1 py-0.5 text-[13px] font-medium text-[var(--reply-count)] transition-opacity hover:opacity-80`}
    >
      {replySummaryLabel(count)}
    </button>
  );
}
