import { IconCall } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCall';
import { IconArrowCornerUpLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowCornerUpLeft';
import { IconArrowUpRight } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowUpRight';
import { IconGlobe } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconGlobe';
import {
  deriveTaskTitle,
  formatClock,
  formatDuration,
  formatFileSize,
  formatMonthDay,
  linkHostOf,
  MESSAGE_BUBBLE,
  MESSAGE_TEXT,
  REPLY_THREAD,
  sentMessageText,
  TASK_PILL,
  taskHasScreen,
  taskStatusLine,
  type ChatFileAttachment,
  type ChatLinkAttachment,
  type ReplyConnectorMode,
  type ReplyTo,
  type TaskArtifactSummary,
  type TaskStep,
  type TaskUpdateItem,
} from '@eevee/shared';
import { memo, useEffect, useMemo, useRef, useState, type HTMLAttributes, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import { api, isDesktopApp, openExternalUrl, type ChatAttachment, type ChatImageAttachment, type SyncedChatMessage } from '../api.js';
import { renderChatText } from '../lib/chat-markdown.js';
import { hasLastFrame } from '../lib/live-screen.js';
import { isTaskActive, useTaskProgress } from '../lib/use-task-progress.js';
import { ImageLightbox, ImageTrigger, type LightboxImage } from './ImageLightbox.js';
import { useHold } from './MessageMenu.js';
import { MorphBubble } from './MorphBubble.js';
import { MiniOrb } from './MiniOrb.js';
import { StatusDot } from './Primitives.js';
import { QuotedParentBubble, ReplyConnector, ReplyCountLink } from './ReplyConnector.js';
import { ServiceFavicon } from './SettingsKit.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS } from './SmoothHeight.js';
import { SmoothResize } from './SmoothResize.js';
import { StopTaskButton } from './StopTaskButton.js';
import { TaskOrbShader } from './TaskOrbShader.js';
import { TaskScreen } from './TaskScreen.js';
import { TaskSteps } from './TaskSteps.js';

const artifactImageCache = new Map<string, string>();

function isSafeImageSrc(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

function SyncedImage({ image }: { image: ChatImageAttachment }) {
  const cacheKey = image.attachmentId
    ? `/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}`
    : image.taskId && image.artifactId
      ? `/v1/tasks/${encodeURIComponent(image.taskId)}/artifacts/${encodeURIComponent(image.artifactId)}`
      : null;
  const initialSrc = isSafeImageSrc(image.url)
    ? image.url
    : cacheKey
      ? (artifactImageCache.get(cacheKey) ?? null)
      : null;
  const [src, setSrc] = useState<string | null>(initialSrc);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (src || failed || !cacheKey) return;
    let cancelled = false;
    api<{ content?: string; artifact?: { content?: string } }>(cacheKey)
      .then((res) => {
        const content = res.content ?? res.artifact?.content;
        if (cancelled) return;
        if (!isSafeImageSrc(content)) {
          setFailed(true);
          return;
        }
        artifactImageCache.set(cacheKey, content);
        setSrc(content);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [src, failed, cacheKey]);

  const lightboxImages = useMemo<LightboxImage[]>(
    () => (src ? [{ id: image.id, src, alt: image.title || 'Attachment' }] : []),
    [image.id, image.title, src],
  );

  if (failed) return null;

  if (!src) {
    return (
      <div
        aria-label={image.title || 'Loading image'}
        className="h-[140px] w-[220px] animate-pulse rounded-[16px] bg-[var(--dork-bubble)]"
      />
    );
  }

  return (
    <ImageLightbox images={lightboxImages} label={image.title || 'Image'}>
      <ImageTrigger
        index={0}
        aria-label={`Open ${image.title || 'image'}`}
        className="block cursor-zoom-in overflow-hidden rounded-[16px] border border-[var(--card-border)] bg-[var(--dork-bubble)] p-0 text-left transition-opacity hover:opacity-95"
      >
        {({ imageRef }) => (
          <img
            ref={imageRef}
            src={src}
            alt={image.title || 'Attachment'}
            loading="lazy"
            decoding="async"
            draggable={false}
            className="block max-h-[260px] max-w-[300px] object-contain sm:max-w-[360px]"
          />
        )}
      </ImageTrigger>
    </ImageLightbox>
  );
}

function PdfPagePeek() {
  return (
    <span
      aria-hidden="true"
      className="relative -mb-3.5 mt-0.5 flex h-[54px] w-[42px] shrink-0 flex-col gap-[5px] overflow-hidden rounded-t-[8px] border border-b-0 border-[var(--card-border)] bg-[#fafafa] px-[7px] pt-[9px] transition-transform duration-200 ease-out group-hover/file:-translate-y-0.5 dark:bg-[#2a2a2e]"
    >
      <span className="h-[2.5px] w-[48%] rounded-full bg-[#e5484d]/85 dark:bg-[#ff6961]/85" />
      <span className="h-[2px] w-full rounded-full bg-[var(--muted)]/25" />
      <span className="h-[2px] w-[78%] rounded-full bg-[var(--muted)]/25" />
    </span>
  );
}

function AssistantFileAttachment({ file }: { file: ChatFileAttachment }) {
  const isPdf = file.mimeType === 'application/pdf' || file.title.toLowerCase().endsWith('.pdf');
  const displayTitle = isPdf ? file.title.replace(/\.pdf$/i, '') : file.title;
  const rawUrl =
    file.url && /^https?:\/\//i.test(file.url)
      ? file.url
      : `/v1/tasks/${encodeURIComponent(file.taskId)}/artifacts/${encodeURIComponent(file.artifactId)}/raw`;
  const downloadUrl = rawUrl.includes('?') ? `${rawUrl}&download=1` : `${rawUrl}?download=1`;
  const sizeLabel = formatFileSize(file.sizeBytes);
  const typeLabel = isPdf ? 'PDF' : file.mimeType.split('/')[1]?.toUpperCase().slice(0, 8) || 'FILE';
  const metaText = [typeLabel, sizeLabel].filter(Boolean).join(' · ');

  return (
    <div
      data-testid="chat-file-attachment"
      className={`group/file ${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} flex items-center gap-3 overflow-hidden px-3.5 ${
        isPdf ? 'pt-2.5 pb-2.5' : 'py-2.5'
      }`}
    >
      <a
        href={rawUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="flex min-w-0 flex-1 items-center gap-3 text-inherit no-underline transition-opacity hover:opacity-90"
      >
        {isPdf ? (
          <PdfPagePeek />
        ) : (
          <span
            aria-hidden="true"
            className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--btn-bg)] text-[var(--muted)]"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[13.5px] font-medium leading-[1.3] text-[var(--ink)]">
            {displayTitle}
          </span>
          <span className="truncate text-[12px] leading-[1.3] text-[var(--muted)] tabular-nums">
            {metaText}
          </span>
        </span>
      </a>
      <a
        href={downloadUrl}
        download={file.title}
        aria-label={`Download ${file.title}`}
        title={`Download ${file.title}`}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--ink)]"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M5 20h14" />
        </svg>
      </a>
    </div>
  );
}

function isSafeLinkImage(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

export function AssistantLinkAttachment({
  link,
  featured = false,
}: {
  link: ChatLinkAttachment;
  featured?: boolean;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [link.imageUrl]);

  const host = linkHostOf(link.url);
  const siteLabel = link.siteName?.trim() || host;
  const hasImage = !imageFailed && isSafeLinkImage(link.imageUrl);
  const showHero = featured && hasImage;
  const faviconTarget = link.faviconUrl || link.url;
  const cardWidthClass = `${CHAT_CARD_WIDTH_CLASS} sm:w-[380px]`;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isDesktopApp()) {
      event.preventDefault();
      openExternalUrl(link.url);
    }
  };

  if (showHero) {
    return (
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleClick}
        data-testid="chat-link-attachment"
        data-link-layout="hero"
        className={`group/link ${cardWidthClass} ${CHAT_CARD_SURFACE_CLASS} block overflow-hidden text-inherit no-underline transition-colors hover:bg-[var(--row-hover)]`}
      >
        <div className="relative aspect-[1.91/1] max-h-[180px] w-full overflow-hidden border-b border-[var(--row-divider)] bg-[var(--dork-bubble)]">
          <img
            src={link.imageUrl}
            alt={link.title}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setImageFailed(true)}
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover/link:scale-[1.015]"
          />
        </div>
        <div className="flex items-start gap-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-[1.3] text-[var(--muted)]">
              <ServiceFavicon
                url={faviconTarget}
                size={14}
                className="rounded-[3px]"
                fallback={<IconGlobe size={13} aria-hidden="true" className="shrink-0 opacity-75" />}
              />
              <span className="truncate">{siteLabel}</span>
            </span>
            <span className="line-clamp-2 text-[14px] font-medium leading-[1.35] text-[var(--ink)]">
              {link.title}
            </span>
            {link.description ? (
              <span className="line-clamp-2 text-[12.5px] leading-[1.4] text-[var(--muted)]">
                {link.description}
              </span>
            ) : null}
          </div>
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--muted)] transition-colors group-hover/link:bg-[var(--row-hover)] group-hover/link:text-[var(--ink)]"
          >
            <IconArrowUpRight size={15} />
          </span>
        </div>
      </a>
    );
  }

  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={handleClick}
      data-testid="chat-link-attachment"
      data-link-layout="compact"
      className={`group/link ${cardWidthClass} ${CHAT_CARD_SURFACE_CLASS} flex items-center gap-3 overflow-hidden px-3.5 py-2.5 text-inherit no-underline transition-colors hover:bg-[var(--row-hover)]`}
    >
      {hasImage ? (
        <span className="relative size-[48px] shrink-0 overflow-hidden rounded-[12px] border border-[var(--card-border)] bg-[var(--dork-bubble)]">
          <img
            src={link.imageUrl}
            alt=""
            aria-hidden="true"
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setImageFailed(true)}
            className="h-full w-full object-cover"
          />
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--btn-bg)] text-[var(--muted)]"
        >
          <ServiceFavicon
            url={faviconTarget}
            size={20}
            className="rounded-[5px]"
            fallback={<IconGlobe size={17} aria-hidden="true" />}
          />
        </span>
      )}

      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={`${
            link.description ? 'truncate' : 'line-clamp-2'
          } text-[13.5px] font-medium leading-[1.3] text-[var(--ink)]`}
        >
          {link.title}
        </span>
        {link.description ? (
          <span className="truncate text-[12px] leading-[1.35] text-[var(--muted)]">
            {link.description}
          </span>
        ) : null}
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] leading-[1.3] text-[var(--muted)]">
          {hasImage ? (
            <ServiceFavicon
              url={faviconTarget}
              size={12}
              className="rounded-[3px]"
              fallback={<IconGlobe size={11} aria-hidden="true" className="shrink-0 opacity-75" />}
            />
          ) : null}
          <span className="truncate">{siteLabel}</span>
        </span>
      </span>

      <span
        aria-hidden="true"
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--muted)] transition-colors group-hover/link:bg-[var(--row-hover)] group-hover/link:text-[var(--ink)]"
      >
        <IconArrowUpRight size={15} />
      </span>
    </a>
  );
}

export interface UserBubbleEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  source?: 'text' | 'voice';
  attachments?: ChatAttachment[];
  /** The same images as stored on the server, when they were sent from another device. */
  images?: ChatImageAttachment[];
  replyTo?: ReplyTo;
}

export interface AssistantBubbleEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  source?: 'text' | 'voice' | 'proactive';
  meta?: SyncedChatMessage['meta'];
  replyTo?: ReplyTo;
  streaming?: boolean;
  error?: string;
}

/** A message was held on a touch screen. */
export type MessageHoldHandler = (entry: UserBubbleEntry | AssistantBubbleEntry, bubble: HTMLElement) => void;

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

export type TaskBubbleStatus =
  | 'queued'
  | 'provisioning'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskBubbleEntry {
  id: string;
  kind: 'task';
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  status: TaskBubbleStatus;
  result?: string;
  error?: string;
  steps?: TaskStep[];
  updates?: TaskUpdateItem[];
  artifacts?: TaskArtifactSummary[];
  pauseMessage?: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export function TaskStatusIcon({
  status,
  size = 16,
}: {
  status: TaskBubbleStatus;
  size?: number;
}) {
  if (status === 'completed') {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className="shrink-0 text-[#30d158]"
      >
        <path
          d="M3.2 8.4L6.4 11.5L12.8 4.8"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'paused') {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className="shrink-0 text-[#ff9f0a]"
      >
        <rect x="4" y="3.5" width="2.6" height="9" rx="1.1" fill="currentColor" />
        <rect x="9.4" y="3.5" width="2.6" height="9" rx="1.1" fill="currentColor" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className="shrink-0 text-[#ff453a]"
      >
        <path
          d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (status === 'cancelled') {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className="shrink-0 text-white/45"
      >
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" />
        <path d="M5 11L11 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  // Queued / provisioning / running: black sphere with organic, asymmetric internal rim shader.
  return <TaskOrbShader size={size} />;
}

function InlineTaskPreviewScreen({
  entry,
  onExpandBig,
}: {
  entry: TaskBubbleEntry;
  onExpandBig: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Open full task preview"
      onClick={onExpandBig}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onExpandBig();
        }
      }}
      className="relative h-full w-full cursor-pointer overflow-hidden"
    >
      <TaskScreen task={entry} />
    </div>
  );
}

/** An open task: as wide as a chat card, inside its 1px border. */
const TASK_CARD_WIDTH_CLASS = 'w-[min(378px,calc(100vw-2rem))]';

/** A round control beside the open pill: its slot opens and closes with the card, so the pill never jumps. */
const PILL_CONTROL_SLOT_STYLE = {
  width: 'calc(var(--open, 0) * 44px)',
  marginLeft: 'calc(var(--open, 0) * 8px)',
  opacity: 'var(--open, 0)',
};

/** Shared by the pill and the invisible copy that sizes it. The insets include its 1px border. */
function taskPillStyle(isRunning: boolean) {
  return {
    height: TASK_PILL.height,
    gap: TASK_PILL.gap,
    paddingLeft: (isRunning ? TASK_PILL.orb : TASK_PILL.icon).inset - 1,
    paddingRight: TASK_PILL.endInset - 1,
    border: `1px solid ${TASK_PILL.border}`,
    fontSize: TASK_PILL.fontSize,
    lineHeight: `${TASK_PILL.lineHeight}px`,
  };
}

export const TaskBubble = memo(function TaskBubble({
  entry,
  isRun,
  afterCall,
  animate,
  onClick,
  onStop,
}: {
  entry: TaskBubbleEntry;
  isRun: boolean;
  afterCall: boolean;
  animate?: boolean;
  onClick: (entry: TaskBubbleEntry) => void;
  onStop: (entry: TaskBubbleEntry) => Promise<void> | void;
}) {
  const [inlineExpanded, setInlineExpanded] = useState(false);
  const hasScreen = taskHasScreen(entry) || hasLastFrame(entry.taskId);
  // Keep the preview card surface & overlay mounted while shrinking back to pill size
  // so shrink is 100% symmetric with grow (never vanishes on frame 1).
  const [keepSurfaceMounted, setKeepSurfaceMounted] = useState(false);
  const isRunning =
    entry.status === 'queued' || entry.status === 'provisioning' || entry.status === 'running';
  const label = useMemo(
    () => deriveTaskTitle(entry.description, entry.title, 72),
    [entry.description, entry.title],
  );

  const showExpandedSurface = inlineExpanded || keepSurfaceMounted;
  // The full-screen view has the steps of a task with a screen. One without opens into them here.
  const { task: progress } = useTaskProgress(entry, showExpandedSurface && !hasScreen);
  const steps = progress.steps ?? [];
  const showStatusLine = steps.length === 0 || progress.status === 'failed' || progress.status === 'paused';
  useEffect(() => {
    if (!hasScreen) setInlineExpanded(false);
  }, [hasScreen]);
  const stepsBody = hasScreen ? null : (
    <div className="flex flex-col gap-2.5 px-4 pt-4 pb-[68px]" data-testid={`task-steps-${entry.taskId}`}>
      {steps.length > 0 ? <TaskSteps steps={steps} active={isTaskActive(progress.status)} /> : null}
      {showStatusLine ? (
        <p className="m-0 line-clamp-4 text-[13px] leading-[1.4] break-words text-white/60">{taskStatusLine(progress)}</p>
      ) : null}
    </div>
  );

  const surfaceClass = hasScreen ? 'bg-[var(--canvas-bg)]' : 'bg-[#0d0d0f]';

  const handleExpandInline = () => {
    setKeepSurfaceMounted(true);
    setInlineExpanded(true);
  };

  const handleMinimizeInline = (e: MouseEvent) => {
    e.stopPropagation();
    setInlineExpanded(false);
  };

  const pillContent = (
    <>
      {isRunning ? (
        <span className="inline-flex shrink-0">
          <MiniOrb size="2xs" dark />
        </span>
      ) : (
        <TaskStatusIcon status={entry.status} size={TASK_PILL.icon.size} />
      )}
      <span
        className={`min-w-0 truncate ${
          isRunning
            ? 'eevee-task-shimmer'
            : entry.status === 'cancelled'
              ? 'text-white/55'
              : 'text-white/95'
        }`}
      >
        {label}
      </span>
    </>
  );

  return (
    <div
      className={`chat-row ${animate ? 'animate-rise-in ' : ''}flex items-start ${
        afterCall ? 'mt-0' : isRun ? 'mt-2' : 'mt-5'
      }`}
    >
      {/* Everything that moves follows the resize spring's --open (0 pill, 1 card), never its own CSS
          transition: separate clocks make the pill wander while the box shrinks. */}
      <SmoothResize
        animateWidth
        open={inlineExpanded}
        onSettled={() => {
          if (!inlineExpanded) setKeepSurfaceMounted(false);
        }}
        className={`rounded-[calc(23px-var(--open,0)*7px)] border border-[color-mix(in_srgb,var(--card-border)_calc(var(--open,0)*100%),transparent)] ${
          inlineExpanded ? CHAT_CARD_WIDTH_CLASS : 'max-w-[86%] sm:max-w-[80%]'
        }`}
        overlay={
          <>
            {/* Live screen / last frame fills the animating outer box; unmounts silently after settle */}
            {showExpandedSurface ? (
              <div
                style={{ opacity: 'var(--open, 0)' }}
                className={`absolute inset-0 ${surfaceClass} ${inlineExpanded ? '' : 'pointer-events-none'}`}
              >
                {hasScreen ? (
                  <InlineTaskPreviewScreen entry={entry} onExpandBig={() => onClick(entry)} />
                ) : (
                  <div className={TASK_CARD_WIDTH_CLASS}>{stepsBody}</div>
                )}
              </div>
            ) : null}

            {/* Single persistent task pill (never unmounts/remounts across grow, shrink, or settle — zero orb flicker) */}
            <div
              style={{ bottom: 'calc(var(--open, 0) * 10px)', paddingInline: 'calc(var(--open, 0) * 12px)' }}
              className="pointer-events-none absolute inset-x-0 z-10 flex items-center justify-center"
            >
              <button
                type="button"
                title={inlineExpanded ? undefined : formatClock(entry.createdAt)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!inlineExpanded) handleExpandInline();
                  else if (hasScreen) onClick(entry);
                  else setInlineExpanded(false);
                }}
                aria-expanded={inlineExpanded}
                data-testid={`task-pill-${entry.taskId}`}
                style={taskPillStyle(isRunning)}
                className="eevee-task-pill pointer-events-auto group relative inline-flex cursor-pointer items-center overflow-hidden rounded-full text-left font-medium text-white transition-[background-color,transform] duration-200 active:scale-[0.985] min-w-0 max-w-full"
              >
                {pillContent}
              </button>

              {showExpandedSurface && !hasScreen && isTaskActive(progress.status) ? (
                <div inert={!inlineExpanded} style={PILL_CONTROL_SLOT_STYLE} className="shrink-0 overflow-hidden rounded-full">
                  <StopTaskButton size={44} onStop={() => onStop(entry)} />
                </div>
              ) : null}

              {showExpandedSurface ? (
                <div inert={!inlineExpanded} style={PILL_CONTROL_SLOT_STYLE} className="shrink-0 overflow-hidden rounded-full">
                  <button
                    type="button"
                    aria-label="Minimize preview"
                    title="Minimize"
                    data-testid={`task-minimize-${entry.taskId}`}
                    onClick={handleMinimizeInline}
                    className="pointer-events-auto flex size-[44px] cursor-pointer items-center justify-center rounded-full border border-white/[0.1] bg-[#161618]/95 text-white/85 backdrop-blur-md transition-[transform,background-color,color] duration-200 hover:bg-[#222226] hover:text-white active:scale-[0.94]"
                  >
                    <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none">
                      <path
                        d="M6.5 2.5V6.5H2.5M9.5 13.5V9.5H13.5"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </div>
              ) : null}
            </div>
          </>
        }
      >
        {/* Lightweight sizer determines target dimensions for SmoothResize without duplicating the orb */}
        {inlineExpanded ? (
          <div
            aria-hidden="true"
            className={hasScreen ? `aspect-[16/10] ${TASK_CARD_WIDTH_CLASS}` : `invisible ${TASK_CARD_WIDTH_CLASS}`}
            data-testid={`task-inline-card-${entry.taskId}`}
          >
            {stepsBody}
          </div>
        ) : (
          <div
            aria-hidden="true"
            style={taskPillStyle(isRunning)}
            className="pointer-events-none invisible inline-flex max-w-full items-center font-medium"
          >
            <span
              className="inline-block shrink-0"
              style={{ width: (isRunning ? TASK_PILL.orb : TASK_PILL.icon).size }}
            />
            <span className="truncate">{label}</span>
          </div>
        )}
      </SmoothResize>
    </div>
  );
});

/** Message rows clip their paint (content-visibility), so they widen into the side gutters to fit the hover time. */
const MESSAGE_ROW_CLASS = 'chat-row md:-mx-24 md:px-24';

const MESSAGE_BUBBLE_CLASS = 'max-w-full break-words';
const MESSAGE_BUBBLE_STYLE = {
  padding: `${MESSAGE_BUBBLE.paddingY}px ${MESSAGE_BUBBLE.paddingX}px`,
  borderRadius: MESSAGE_BUBBLE.borderRadius,
  fontSize: MESSAGE_TEXT.desktop.fontSize,
  lineHeight: `${MESSAGE_TEXT.desktop.lineHeight}px`,
};

/** A held bubble opens its menu, so the browser must not select its text instead. */
const HOLDABLE_CLASS = 'pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]';

/**
 * A message plus its date and time, revealed on hover in the gutter on the sender's side. Phones and
 * narrow windows have no gutter and no hover: there, holding the bubble shows the time in its menu.
 */
/** Touch swipe-right on a bubble to reply (mobile web). Mutates transform directly to stay 60fps. */
function useSwipeReply(
  onSwipeReply: (() => void) | undefined,
  hold: HTMLAttributes<HTMLElement>,
): {
  handlers: HTMLAttributes<HTMLElement>;
  iconRef: React.RefObject<HTMLDivElement | null>;
} {
  const iconRef = useRef<HTMLDivElement | null>(null);
  const start = useRef({ x: 0, y: 0, dragging: false, crossed: false });

  if (!onSwipeReply) return { handlers: hold, iconRef };

  const reset = (el: HTMLElement) => {
    el.style.transition = 'transform 280ms cubic-bezier(0.23, 1, 0.32, 1)';
    el.style.transform = '';
    if (iconRef.current) {
      iconRef.current.style.transition = 'opacity 180ms ease-out, transform 180ms ease-out';
      iconRef.current.style.opacity = '0';
      iconRef.current.style.transform = 'scale(0.65)';
    }
    start.current.dragging = false;
    start.current.crossed = false;
  };

  return {
    iconRef,
    handlers: {
      ...hold,
      onTouchStart: (e: TouchEvent<HTMLElement>) => {
        hold.onTouchStart?.(e);
        const touch = e.touches[0];
        if (!touch || e.touches.length > 1) return;
        start.current = { x: touch.clientX, y: touch.clientY, dragging: false, crossed: false };
      },
      onTouchMove: (e: TouchEvent<HTMLElement>) => {
        hold.onTouchMove?.(e);
        const touch = e.touches[0];
        if (!touch) return;
        const dx = touch.clientX - start.current.x;
        const dy = touch.clientY - start.current.y;
        if (!start.current.dragging) {
          if (dx > 14 && dx > Math.abs(dy) * 1.4) {
            start.current.dragging = true;
            e.currentTarget.style.transition = 'none';
            if (iconRef.current) iconRef.current.style.transition = 'none';
          } else {
            return;
          }
        }
        const raw = Math.max(0, dx);
        const damped =
          raw <= REPLY_THREAD.swipeThreshold
            ? raw
            : REPLY_THREAD.swipeThreshold + (raw - REPLY_THREAD.swipeThreshold) * 0.25;
        const tx = Math.min(REPLY_THREAD.swipeMax, damped);
        e.currentTarget.style.transform = `translateX(${tx}px)`;
        const progress = Math.min(1, tx / REPLY_THREAD.swipeThreshold);
        if (iconRef.current) {
          iconRef.current.style.opacity = String(progress);
          iconRef.current.style.transform = `scale(${0.65 + progress * 0.35})`;
        }
        if (!start.current.crossed && raw >= REPLY_THREAD.swipeThreshold) {
          start.current.crossed = true;
          navigator.vibrate?.(10);
        } else if (start.current.crossed && raw < REPLY_THREAD.swipeThreshold - 8) {
          start.current.crossed = false;
        }
      },
      onTouchEnd: (e: TouchEvent<HTMLElement>) => {
        hold.onTouchEnd?.(e);
        if (!start.current.dragging) return;
        const shouldReply = start.current.crossed;
        reset(e.currentTarget);
        if (shouldReply) onSwipeReply();
      },
      onTouchCancel: (e: TouchEvent<HTMLElement>) => {
        hold.onTouchCancel?.(e);
        if (start.current.dragging) reset(e.currentTarget);
      },
    },
  };
}

function MessageWithTime({
  side,
  at,
  onReply,
  children,
}: {
  side: 'left' | 'right';
  at: number;
  onReply?: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className={`group/message relative flex max-w-[86%] flex-col sm:max-w-[80%] ${
        side === 'left' ? 'items-start' : 'items-end'
      }`}
    >
      {children}
      <div
        // 8px from the bottom centers the 32px-tall date/time against a 48px single-line bubble
        // while keeping it anchored near the bottom of taller multi-line bubbles.
        className={`absolute bottom-[8px] hidden items-center gap-1.5 text-[12px] leading-[16px] whitespace-nowrap text-[var(--muted)] tabular-nums opacity-0 transition-opacity duration-150 ease-out select-none group-hover/message:opacity-100 md:flex ${
          side === 'left' ? 'right-full mr-3 flex-row-reverse text-right' : 'left-full ml-3 flex-row text-left'
        }`}
      >
        {onReply ? (
          <button
            type="button"
            onClick={onReply}
            title="Reply"
            aria-label="Reply"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors duration-100 hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
          >
            <IconArrowCornerUpLeft size={14} aria-hidden="true" />
          </button>
        ) : null}
        <div className="pointer-events-none">
          <span className="block opacity-70">{formatMonthDay(at)}</span>
          <span className="block">{formatClock(at)}</span>
        </div>
      </div>
    </div>
  );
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
      ? `${callCount} calls · ${formatDuration(entry.totalDurationMs ?? 0)} total`
      : formatClock(entry.startedAt);

  return (
    <div
      title={tooltip}
      className={`chat-row flex items-center justify-center gap-1.5 text-[12.5px] text-[var(--muted)] select-none ${
        afterDivider ? 'pt-1.5' : 'pt-6'
      } ${beforeDivider ? 'pb-0' : 'pb-6'}`}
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
            : `Called for ${formatDuration((entry.endedAt ?? Date.now()) - entry.startedAt)}`}
      </span>
    </div>
  );
});

export const UserBubble = memo(function UserBubble({
  entry,
  isRun,
  afterCall,
  animate,
  replyLink = 'none',
  replyParentSide = null,
  threadCount = 0,
  onOpenThread,
  onReply,
  onHold,
}: {
  entry: UserBubbleEntry;
  isRun: boolean;
  afterCall: boolean;
  animate?: boolean;
  replyLink?: ReplyConnectorMode;
  replyParentSide?: 'left' | 'right' | null;
  threadCount?: number;
  onOpenThread?: () => void;
  onReply?: () => void;
  onHold?: MessageHoldHandler;
}) {
  const hold = useHold(onHold && ((bubble) => onHold(entry, bubble)));
  const { handlers, iconRef } = useSwipeReply(onReply, hold);
  const userLightboxImages = useMemo<LightboxImage[]>(
    () =>
      (entry.attachments ?? []).map((att) => ({
        id: att.id,
        src: `data:${att.mimeType};base64,${att.dataBase64}`,
        alt: att.name || 'Attachment',
      })),
    [entry.attachments],
  );
  const syncedImages = entry.attachments?.length ? [] : (entry.images ?? []);
  const text = sentMessageText(entry.text, syncedImages.length > 0 || Boolean(entry.attachments?.length));
  const topClass = replyLink === 'adjacent' ? 'mt-0' : afterCall ? 'mt-0' : isRun ? 'mt-2' : 'mt-5';
  return (
    <div className={`${MESSAGE_ROW_CLASS} ${animate ? 'animate-rise-in ' : ''}relative flex flex-col items-end ${topClass}`}>
      {replyLink === 'adjacent' && replyParentSide ? (
        <ReplyConnector fromSide={replyParentSide} toSide="right" onClick={onOpenThread} />
      ) : replyLink === 'quoted' && entry.replyTo && onOpenThread ? (
        <QuotedParentBubble replyTo={entry.replyTo} toSide="right" onClick={onOpenThread} />
      ) : null}

      <div className="relative flex w-full items-center justify-end">
        <div
          ref={iconRef}
          aria-hidden="true"
          style={{ opacity: 0, transform: 'scale(0.65)' }}
          className="pointer-events-none absolute left-1 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--text)]"
        >
          <IconArrowCornerUpLeft size={15} />
        </div>
        <MessageWithTime side="right" at={entry.at} onReply={onReply}>
          {entry.attachments && entry.attachments.length > 0 ? (
            <ImageLightbox images={userLightboxImages} label="Sent images">
              <div className={`${text ? 'mb-2 ' : ''}flex flex-wrap justify-end gap-2`}>
                {entry.attachments.map((att, index) => (
                  <ImageTrigger
                    key={att.id}
                    index={index}
                    aria-label={`Open ${att.name}`}
                    className="block cursor-zoom-in overflow-hidden rounded-[16px] border-0 bg-transparent p-0 transition-opacity hover:opacity-95"
                  >
                    {({ imageRef }) => (
                      <img
                        ref={imageRef}
                        src={`data:${att.mimeType};base64,${att.dataBase64}`}
                        alt={att.name}
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="block max-h-[180px] max-w-[260px] rounded-[16px] object-cover"
                      />
                    )}
                  </ImageTrigger>
                ))}
              </div>
            </ImageLightbox>
          ) : null}

          {syncedImages.length > 0 ? (
            <div className={`${text ? 'mb-2 ' : ''}flex flex-wrap justify-end gap-2`}>
              {syncedImages.map((img) => (
                <SyncedImage key={img.id} image={img} />
              ))}
            </div>
          ) : null}

          {text ? (
            <div
              data-selectable
              data-msg-id={entry.id}
              {...handlers}
              style={MESSAGE_BUBBLE_STYLE}
              className={`${MESSAGE_BUBBLE_CLASS} ${onHold ? HOLDABLE_CLASS : ''} whitespace-pre-wrap bg-[var(--user-bubble)] text-[var(--user-bubble-fg)]`}
            >
              {text}
            </div>
          ) : null}
        </MessageWithTime>
      </div>

      {threadCount > 0 && onOpenThread ? (
        <ReplyCountLink count={threadCount} side="right" onClick={onOpenThread} />
      ) : null}
    </div>
  );
});

export const AssistantBubble = memo(function AssistantBubble({
  entry,
  isRun,
  afterCall,
  animate,
  replyLink = 'none',
  replyParentSide = null,
  threadCount = 0,
  onOpenThread,
  onReply,
  onBubbleClick,
  onHold,
}: {
  entry: AssistantBubbleEntry;
  isRun: boolean;
  afterCall: boolean;
  animate?: boolean;
  replyLink?: ReplyConnectorMode;
  replyParentSide?: 'left' | 'right' | null;
  threadCount?: number;
  onOpenThread?: () => void;
  onReply?: () => void;
  onBubbleClick: (event: MouseEvent<HTMLDivElement>) => void;
  onHold?: MessageHoldHandler;
}) {
  const canInteract = Boolean(entry.text && !entry.error && !entry.streaming);
  const canHold = Boolean(onHold && canInteract);
  const hold = useHold(canHold ? (bubble) => onHold?.(entry, bubble) : undefined);
  const { handlers, iconRef } = useSwipeReply(canInteract ? onReply : undefined, hold);
  const html = useMemo(() => (entry.text ? renderChatText(entry.text) : ''), [entry.text]);
  const bubbleClass = `${MESSAGE_BUBBLE_CLASS} ${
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

  const images = entry.meta?.images ?? [];
  const files = entry.meta?.files ?? [];
  const links = entry.meta?.links ?? [];
  const hasTextBubble = Boolean(entry.error || entry.streaming || entry.text);
  const topClass = replyLink === 'adjacent' ? 'mt-0' : afterCall ? 'mt-0' : isRun ? 'mt-2' : 'mt-5';

  return (
    <div className={`${MESSAGE_ROW_CLASS} ${animate ? 'animate-rise-in ' : ''}relative flex flex-col items-start ${topClass}`}>
      {replyLink === 'adjacent' && replyParentSide ? (
        <ReplyConnector fromSide={replyParentSide} toSide="left" onClick={onOpenThread} />
      ) : replyLink === 'quoted' && entry.replyTo && onOpenThread ? (
        <QuotedParentBubble replyTo={entry.replyTo} toSide="left" onClick={onOpenThread} />
      ) : null}

      <div className="relative flex w-full items-center justify-start">
        <div
          ref={iconRef}
          aria-hidden="true"
          style={{ opacity: 0, transform: 'scale(0.65)' }}
          className="pointer-events-none absolute left-1 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--text)]"
        >
          <IconArrowCornerUpLeft size={15} />
        </div>
        <MessageWithTime side="left" at={entry.at} onReply={canInteract ? onReply : undefined}>
          {images.length > 0 ? (
            <div className={`${hasTextBubble || files.length > 0 || links.length > 0 ? 'mb-2 ' : ''}flex flex-wrap items-start gap-2`}>
              {images.map((img) => (
                <SyncedImage key={img.id} image={img} />
              ))}
            </div>
          ) : null}

          {hasTextBubble ? (
            entry.streaming ? (
              <MorphBubble
                morphKey={entry.error ? 'error' : !entry.text ? 'typing' : 'text'}
                data-selectable
                style={MESSAGE_BUBBLE_STYLE}
                className={bubbleClass}
              >
                {body}
              </MorphBubble>
            ) : (
              <div
                data-selectable
                data-msg-id={entry.id}
                {...handlers}
                style={MESSAGE_BUBBLE_STYLE}
                className={`${bubbleClass} ${canHold ? HOLDABLE_CLASS : ''}`}
              >
                {body}
              </div>
            )
          ) : null}
        </MessageWithTime>
      </div>

      {files.length > 0 ? (
        <div className={`${hasTextBubble || images.length > 0 ? 'mt-2 ' : ''}flex w-full flex-col items-start gap-2`}>
          {files.map((file) => (
            <AssistantFileAttachment key={file.id} file={file} />
          ))}
        </div>
      ) : null}

      {links.length > 0 ? (
        <div className={`${hasTextBubble || images.length > 0 || files.length > 0 ? 'mt-2 ' : ''}flex w-full flex-col items-start gap-2`}>
          {links.map((link) => (
            <AssistantLinkAttachment key={link.id} link={link} featured={links.length === 1} />
          ))}
        </div>
      ) : null}

      {threadCount > 0 && onOpenThread ? (
        <ReplyCountLink count={threadCount} side="left" onClick={onOpenThread} />
      ) : null}
    </div>
  );
});
