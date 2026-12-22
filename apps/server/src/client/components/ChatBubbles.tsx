import { IconCall } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCall';
import { memo, useMemo, type MouseEvent } from 'react';
import type { ChatAttachment, SyncedChatMessage } from '../api.js';
import { renderChatText } from '../lib/chat-markdown.js';
import { MorphBubble } from './MorphBubble.js';
import { StatusDot } from './Primitives.js';

export interface UserBubbleEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  source?: 'text' | 'voice';
  attachments?: ChatAttachment[];
}

export interface AssistantBubbleEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  source?: 'text' | 'voice' | 'proactive';
  meta?: SyncedChatMessage['meta'];
  streaming?: boolean;
  error?: string;
}

export interface CallBubbleEntry {
  id: string;
  kind: 'call';
  startedAt: number;
  endedAt?: number;
  status: 'active' | 'ended';
  summary?: string;
  callCount?: number;
  totalDurationMs?: number;
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDurationMs(durationMs: number): string {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  if (secs < 60) return `${secs} ${secs === 1 ? 'sec' : 'secs'}`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  const minLabel = `${mins} ${mins === 1 ? 'min' : 'mins'}`;
  return rem > 0 ? `${minLabel} ${rem}s` : minLabel;
}

export const CallBubble = memo(function CallBubble({
  entry,
  afterDivider,
  beforeDivider,
}: {
  entry: CallBubbleEntry;
  afterDivider: boolean;
  beforeDivider: boolean;
}) {
  const isLive = entry.status === 'active';
  const callCount = entry.callCount ?? 1;
  const tooltip =
    !isLive && callCount > 1
      ? `${callCount} calls · ${formatDurationMs(entry.totalDurationMs ?? 0)} total`
      : formatTimestamp(entry.startedAt);

  return (
    <div
      title={tooltip}
      className={`chat-row flex items-center justify-center gap-1.5 text-[12.5px] text-[var(--muted)] select-none ${
        afterDivider ? 'pt-0' : 'pt-6'
      } ${beforeDivider ? 'pb-2' : 'pb-6'}`}
    >
      {isLive ? (
        <StatusDot tone="connected" />
      ) : (
        <IconCall size={13} aria-hidden="true" className="shrink-0 opacity-75" />
      )}
      <span>
        {isLive
          ? 'In a call'
          : callCount > 1
            ? `${callCount} calls`
            : `Called for ${formatDurationMs((entry.endedAt ?? Date.now()) - entry.startedAt)}`}
      </span>
    </div>
  );
});

export const UserBubble = memo(function UserBubble({
  entry,
  isRun,
  afterCall,
  animate,
}: {
  entry: UserBubbleEntry;
  isRun: boolean;
  afterCall: boolean;
  animate?: boolean;
}) {
  return (
    <div
      className={`chat-row ${animate ? 'animate-rise-in ' : ''}flex flex-col items-end ${
        afterCall ? 'mt-0' : isRun ? 'mt-1' : 'mt-5'
      }`}
    >
      {entry.attachments && entry.attachments.length > 0 ? (
        <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
          {entry.attachments.map((att) => (
            <img
              key={att.id}
              src={`data:${att.mimeType};base64,${att.dataBase64}`}
              alt={att.name}
              loading="lazy"
              decoding="async"
              className="max-h-[180px] max-w-[260px] rounded-[16px] object-cover"
            />
          ))}
        </div>
      ) : null}

      {entry.text ? (
        <div
          data-selectable
          title={formatTimestamp(entry.at)}
          className="max-w-[86%] whitespace-pre-wrap break-words rounded-[20px] bg-[var(--user-bubble)] px-4 py-2 text-[14px] leading-[1.4286] text-[var(--user-bubble-fg)] sm:max-w-[80%]"
        >
          {entry.text}
        </div>
      ) : null}
    </div>
  );
});

export const AssistantBubble = memo(function AssistantBubble({
  entry,
  isRun,
  afterCall,
  animate,
  onBubbleClick,
}: {
  entry: AssistantBubbleEntry;
  isRun: boolean;
  afterCall: boolean;
  animate?: boolean;
  onBubbleClick: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const html = useMemo(() => (entry.text ? renderChatText(entry.text) : ''), [entry.text]);
  const bubbleClass = `max-w-[86%] break-words rounded-[20px] px-4 py-2 text-[14px] leading-[1.4286] sm:max-w-[80%] ${
    entry.error
      ? 'bg-[var(--error-bubble-bg)] text-[var(--err)]'
      : 'bg-[var(--dork-bubble)] text-[var(--dork-bubble-fg)]'
  }`;

  const body = entry.error ? (
    entry.error
  ) : entry.streaming && !entry.text ? (
    <div className="flex h-5 items-center gap-[5px] px-0.5" role="status" aria-label="Thinking">
      <span className="eevee-typing-dot h-[7px] w-[7px] rounded-full bg-[var(--muted)]" />
      <span className="eevee-typing-dot h-[7px] w-[7px] rounded-full bg-[var(--muted)] [animation-delay:180ms]" />
      <span className="eevee-typing-dot h-[7px] w-[7px] rounded-full bg-[var(--muted)] [animation-delay:360ms]" />
    </div>
  ) : (
    <div
      className={entry.streaming ? 'eevee-md animate-text-in' : 'eevee-md'}
      onClick={onBubbleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );

  return (
    <div
      className={`chat-row ${animate ? 'animate-rise-in ' : ''}flex items-end ${
        afterCall ? 'mt-0' : isRun ? 'mt-1' : 'mt-5'
      }`}
    >
      {entry.streaming ? (
        <MorphBubble
          morphKey={entry.error ? 'error' : !entry.text ? 'typing' : 'text'}
          data-selectable
          title={formatTimestamp(entry.at)}
          className={bubbleClass}
        >
          {body}
        </MorphBubble>
      ) : (
        <div data-selectable title={formatTimestamp(entry.at)} className={bubbleClass}>
          {body}
        </div>
      )}
    </div>
  );
});
