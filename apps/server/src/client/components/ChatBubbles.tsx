import { IconCall } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCall';
import { IconArrowCornerUpLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowCornerUpLeft';
import { IconArrowInbox } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowInbox';
import { IconGlobe } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconGlobe';
import {
  albumLayout,
  ARCHIVE_ART,
  CHAT_IMAGE_MAX_HEIGHT,
  deriveTaskTitle,
  describeChatFile,
  formatClock,
  formatDuration,
  formatMonthDay,
  IMAGE_ALBUM,
  isMarkdownFile,
  isTaskScreenLive,
  LINK_GROUP,
  linkHostOf,
  MESSAGE_BUBBLE,
  MESSAGE_GAP,
  MESSAGE_TEXT,
  replyJoin,
  replyOpening,
  REPLY_THREAD,
  sentMessageText,
  splitChatBubbles,
  TASK_PILL,
  taskHasScreen,
  taskStatusLine,
  type ChatFileAttachment,
  type ChatLinkAttachment,
  type FilePageTone,
  type ReplyConnectorMode,
  type ReplyTo,
  type TaskArtifactSummary,
  type TaskStep,
  type TaskUpdateItem,
  type ReceiptPhase,
} from '@eevee/shared';
import { memo, useEffect, useId, useMemo, useRef, useState, type HTMLAttributes, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import { api, isDesktopApp, openExternalUrl, type ChatAttachment, type ChatImageAttachment, type SyncedChatMessage } from '../api.js';
import { renderChatText } from '../lib/chat-markdown.js';
import { hasLastFrame, preloadLiveScreen, prepareLiveScreen } from '../lib/live-screen.js';
import { isTaskActive, useTaskProgress } from '../lib/use-task-progress.js';
import { ImageLightbox, ImageTrigger } from './ImageLightbox.js';
import { MiddleTruncate } from './MiddleTruncate.js';
import { MarkdownFileCard } from './MarkdownFileCard.js';
import { useHold } from './MessageMenu.js';
import { MessageReceipt } from './MessageReceipt.js';
import { MorphBubble } from './MorphBubble.js';
import { MiniOrb } from './MiniOrb.js';
import { StatusDot } from './Primitives.js';
import { ReplyCountLink, ReplyElbow, ReplyLead } from './ReplyConnector.js';
import { ServiceFavicon } from './SettingsKit.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS } from './SmoothHeight.js';
import { SmoothResize } from './SmoothResize.js';
import { StopTaskButton } from './StopTaskButton.js';
import { TaskOrbShader } from './TaskOrbShader.js';
import { TaskScreen } from './TaskScreen.js';
import { TaskSteps } from './TaskSteps.js';
import { TypingDots } from './TypingDots.js';

const artifactImageCache = new Map<string, string>();

function isSafeImageSrc(src: string | undefined): src is string {
  return Boolean(
    src &&
      (src.startsWith('data:image/') ||
        /^https?:\/\//i.test(src) ||
        /^\/v1\/chat\/attachments\/[^/]+\/raw$/.test(src)),
  );
}

/** An image fills its frame, which is as wide as a chat card, and shows its top when it is too tall. */
const CHAT_IMAGE_FRAME_CLASS =
  'block w-full cursor-zoom-in overflow-hidden rounded-[18px] border border-[var(--card-border)] bg-[var(--surface-muted)] p-0 text-left transition-opacity hover:opacity-95';
const CHAT_IMAGE_CLASS = 'block w-full object-cover object-top';
const CHAT_IMAGE_STYLE = { maxHeight: CHAT_IMAGE_MAX_HEIGHT };

function syncedImageKey(image: ChatImageAttachment): string | null {
  if (image.attachmentId) return `/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}`;
  if (image.taskId && image.artifactId) {
    return `/v1/tasks/${encodeURIComponent(image.taskId)}/artifacts/${encodeURIComponent(image.artifactId)}`;
  }
  return null;
}

function knownImageSrc(image: ChatImageAttachment): string | null {
  if (isSafeImageSrc(image.url)) return image.url;
  // Web sends session cookies automatically on <img> requests, so stream straight from R2 without base64 JSON.
  if (image.attachmentId && !isDesktopApp()) {
    return `/v1/chat/attachments/${encodeURIComponent(image.attachmentId)}/raw`;
  }
  const key = syncedImageKey(image);
  return key ? (artifactImageCache.get(key) ?? null) : null;
}

/** Each image with its source: null while it loads. Images that fail to load are left out. */
function useSyncedImages(images: ChatImageAttachment[]): {
  items: { image: ChatImageAttachment; src: string | null }[];
  markFailed: (id: string) => void;
} {
  const [loaded, setLoaded] = useState<Record<string, string | false>>({});

  useEffect(() => {
    let cancelled = false;
    for (const image of images) {
      const key = syncedImageKey(image);
      if (!key || knownImageSrc(image)) continue;
      api<{ content?: string; artifact?: { content?: string } }>(key)
        .then((res) => {
          const content = res.content ?? res.artifact?.content;
          const src = isSafeImageSrc(content) ? content : false;
          if (src) artifactImageCache.set(key, src);
          if (!cancelled) setLoaded((prev) => ({ ...prev, [image.id]: src }));
        })
        .catch(() => {
          if (!cancelled) setLoaded((prev) => ({ ...prev, [image.id]: false }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [images]);

  const markFailed = (id: string) => {
    setLoaded((prev) => (prev[id] === false ? prev : { ...prev, [id]: false }));
  };

  const items = images
    .filter((image) => loaded[image.id] !== false)
    .map((image) => ({ image, src: knownImageSrc(image) ?? (loaded[image.id] || null) }));

  return { items, markFailed };
}

/** Images stored on the server. One shows whole; several group into an album that opens as one gallery. */
function SyncedImages({ images }: { images: ChatImageAttachment[] }) {
  const { items, markFailed } = useSyncedImages(images);
  const ready = items.flatMap(({ image, src }) => (src ? [{ id: image.id, src, alt: image.title || 'Attachment' }] : []));
  if (items.length === 0) return null;

  const { tiles, hidden, columns, width } = albumLayout(items.length);
  const album = items.length > 1;
  const shown = items.slice(0, tiles).map(({ image, src }, i) => {
    const more = i === tiles - 1 ? hidden : 0;
    const shape = album ? 'relative aspect-square w-full' : 'w-full';
    if (!src) {
      return (
        <div
          key={image.id}
          aria-label={image.title || 'Loading image'}
          className={`${shape} animate-pulse rounded-[18px] bg-[var(--surface-muted)] ${album ? '' : 'aspect-[16/10]'}`}
        />
      );
    }
    return (
      <ImageTrigger
        key={image.id}
        index={ready.findIndex((r) => r.id === image.id)}
        aria-label={`Open ${image.title || 'image'}${more ? ` and ${more} more` : ''}`}
        className={`${CHAT_IMAGE_FRAME_CLASS} ${album ? shape : ''}`}
      >
        {({ imageRef }) => (
          <>
            <img
              ref={imageRef}
              src={src}
              alt={image.title || 'Attachment'}
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={() => markFailed(image.id)}
              className={album ? 'absolute inset-0 size-full object-cover object-top' : CHAT_IMAGE_CLASS}
              style={album ? undefined : CHAT_IMAGE_STYLE}
            />
            {more ? (
              <span
                aria-hidden="true"
                className="absolute inset-0 flex items-center justify-center font-medium text-white tabular-nums"
                style={{ background: IMAGE_ALBUM.moreOverlay, fontSize: IMAGE_ALBUM.moreFontSize }}
              >
                +{more}
              </span>
            ) : null}
          </>
        )}
      </ImageTrigger>
    );
  });

  return (
    <ImageLightbox images={ready} label={album ? 'Images' : items[0]!.image.title || 'Image'}>
      {album ? (
        <div
          data-testid="chat-image-album"
          className="grid max-w-full"
          style={{ width, gap: IMAGE_ALBUM.gap, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          {shown}
        </div>
      ) : (
        shown
      )}
    </ImageLightbox>
  );
}

const PAGE_TONE_CLASS: Record<FilePageTone, string> = {
  red: 'bg-[#e5484d]/85 dark:bg-[#ff6961]/85',
  blue: 'bg-[#3b82f6]/85 dark:bg-[#6ea8ff]/85',
  green: 'bg-[#2f9e5b]/85 dark:bg-[#5fd08a]/85',
  orange: 'bg-[#e8772e]/85 dark:bg-[#ff9f5a]/85',
  neutral: 'bg-[var(--muted)]/60',
};

function DocumentPagePeek({ tone }: { tone: FilePageTone }) {
  return (
    <span
      aria-hidden="true"
      className="relative -mb-3.5 mt-0.5 flex h-[54px] w-[48px] shrink-0 flex-col gap-[5px] overflow-hidden rounded-t-[8px] border border-b-0 border-[var(--card-border)] bg-white px-[7px] pt-[9px] transition-transform duration-200 ease-out group-hover/file:-translate-y-0.5 dark:bg-[#2a2a2e]"
    >
      <span className={`h-[2.5px] w-[48%] rounded-full ${PAGE_TONE_CLASS[tone]}`} />
      <span className="h-[2px] w-full rounded-full bg-[var(--muted)]/25" />
      <span className="h-[2px] w-[78%] rounded-full bg-[var(--muted)]/25" />
    </span>
  );
}

function ArchiveFolder() {
  const id = useId();
  return (
    <span className="flex shrink-0 items-center justify-center" style={ARCHIVE_ART.slot}>
      <svg
        aria-hidden="true"
        width={ARCHIVE_ART.width}
        height={ARCHIVE_ART.height}
        viewBox={ARCHIVE_ART.viewBox}
        className="shrink-0"
      >
        <defs>
          {Object.entries(ARCHIVE_ART.gradients).map(([name, { from, to }]) => (
            <linearGradient key={name} id={`${id}-${name}`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor={from} />
              <stop offset="1" stopColor={to} />
            </linearGradient>
          ))}
        </defs>
        {ARCHIVE_ART.shapes.map(({ d, fill }) => (
          <path key={d} d={d} fill={fill in ARCHIVE_ART.gradients ? `url(#${id}-${fill})` : fill} />
        ))}
      </svg>
    </span>
  );
}

function AssistantFileAttachment({ file }: { file: ChatFileAttachment }) {
  const { title: displayTitle, meta: metaText, page, archive } = describeChatFile(file);
  const rawUrl =
    file.url && /^https?:\/\//i.test(file.url)
      ? file.url
      : `/v1/tasks/${encodeURIComponent(file.taskId)}/artifacts/${encodeURIComponent(file.artifactId)}/raw`;
  const downloadUrl = rawUrl.includes('?') ? `${rawUrl}&download=1` : `${rawUrl}?download=1`;

  const card = (
    <a
      data-testid="chat-file-attachment"
      href={downloadUrl}
      download={file.title}
      aria-label={`Download ${file.title}`}
      title={file.title}
      className={`group/file ${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} flex items-center gap-4 overflow-hidden py-2.5 pl-3.5 pr-5 text-inherit no-underline transition-colors hover:bg-[var(--card-footer-bg)]`}
    >
      {page ? (
        <DocumentPagePeek tone={page} />
      ) : archive ? (
        <ArchiveFolder />
      ) : (
        <span
          aria-hidden="true"
          className="mx-1.5 my-[3px] inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--btn-bg)] text-[var(--muted)]"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
          </svg>
        </span>
      )}
      <span className="flex min-w-0 flex-1 translate-y-px flex-col gap-0.5">
        <MiddleTruncate text={displayTitle} className="text-[13.5px] font-medium leading-[1.3] text-[var(--ink)]" />
        <span className="truncate text-[12px] leading-[1.3] text-[var(--muted)] tabular-nums">{metaText}</span>
      </span>
      {archive ? (
        // Looks like a ghost button; the click is the row's own download link.
        <span
          aria-hidden="true"
          className="-mr-2 inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--muted)] transition-colors hover:bg-[var(--btn-bg)] hover:text-[var(--ink)]"
        >
          <IconArrowInbox size={18} />
        </span>
      ) : null}
    </a>
  );

  return isMarkdownFile(file) ? <MarkdownFileCard file={file} downloadUrl={downloadUrl} fallback={card} /> : card;
}

function isSafeLinkImage(src: string | undefined): src is string {
  return Boolean(src && (src.startsWith('data:image/') || /^https?:\/\//i.test(src)));
}

/**
 * Open Graph link preview attachment card adapted to Eevee's 24px card surface and Geist typography.
 * - With an OG image: slightly inset 1.91:1 image with concentric 18px corners on a white backdrop
 *   (keeping transparent light-mode OG art legible in dark mode), followed by title and domain.
 * - Without an OG image (or if the image fails to load): clean single-row card with a circular
 *   favicon/globe badge, truncated title, and site · domain subtitle.
 * - `grouped`: a row inside the card that several links share, with the OG image as a small square.
 */
function AssistantLinkAttachment({ link, grouped = false }: { link: ChatLinkAttachment; grouped?: boolean }) {
  const [imageFailed, setImageFailed] = useState(false);
  const [faviconFailed, setFaviconFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [link.imageUrl]);

  useEffect(() => {
    setFaviconFailed(false);
  }, [link.faviconUrl, link.url]);

  const domain = linkHostOf(link.url);
  const rawSite = link.siteName?.trim();
  const site = rawSite && rawSite.toLowerCase() !== domain.toLowerCase() ? rawSite : undefined;
  const subtitle = site ? `${site} · ${domain}` : domain;
  const picture = !imageFailed && isSafeLinkImage(link.imageUrl) ? link.imageUrl : undefined;
  const explicitFavicon = !faviconFailed && isSafeLinkImage(link.faviconUrl) ? link.faviconUrl : undefined;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (isDesktopApp()) {
      event.preventDefault();
      openExternalUrl(link.url);
    }
  };

  if (!picture || grouped) {
    return (
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleClick}
        data-testid="chat-link-attachment"
        data-link-layout={grouped ? 'grouped' : 'row'}
        style={grouped ? { gap: LINK_GROUP.gap, padding: `${LINK_GROUP.paddingY}px ${LINK_GROUP.paddingX}px` } : undefined}
        className={`group/link ${grouped ? '' : `${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} gap-3 px-3.5 py-3`} flex min-w-0 items-center overflow-hidden text-left text-inherit no-underline transition-colors hover:bg-[var(--row-hover)]`}
      >
        {picture ? (
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setImageFailed(true)}
            className="block shrink-0 bg-white object-cover outline outline-1 -outline-offset-1 outline-[var(--card-border)]"
            style={{ width: LINK_GROUP.slot, height: LINK_GROUP.slot, borderRadius: LINK_GROUP.pictureRadius }}
          />
        ) : (
          <span
            aria-hidden="true"
            style={grouped ? { margin: (LINK_GROUP.slot - LINK_GROUP.badge) / 2 } : undefined}
            className="inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--btn-bg)] text-[var(--muted)]"
          >
            {explicitFavicon ? (
              <img
                src={explicitFavicon}
                width={20}
                height={20}
                alt=""
                draggable={false}
                referrerPolicy="no-referrer"
                onError={() => setFaviconFailed(true)}
                className="block size-5 rounded-[4px] object-contain"
              />
            ) : (
              <ServiceFavicon
                url={link.url}
                size={20}
                className="rounded-[4px]"
                fallback={<IconGlobe size={17} aria-hidden="true" />}
              />
            )}
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[14px] font-medium leading-[1.35] text-[var(--ink)]">
            {link.title}
          </span>
          <span className="truncate text-[12.5px] leading-[1.35] text-[var(--muted)]">
            {subtitle}
          </span>
        </span>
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
      data-link-layout="image"
      className={`group/link ${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} flex min-w-0 flex-col overflow-hidden text-left text-inherit no-underline transition-colors hover:bg-[var(--row-hover)]`}
    >
      <span className="block px-1.5 pt-1.5">
        <span className="relative block aspect-[1.91/1] w-full overflow-hidden rounded-[12px]">
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() => setImageFailed(true)}
            className="block h-full w-full bg-white object-cover"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[12px] border border-[var(--card-border)]"
          />
        </span>
      </span>
      <span className="flex min-w-0 flex-col gap-1 px-4 pt-2.5 pb-3.5">
        <span className="line-clamp-2 text-[14px] font-medium leading-[1.35] text-[var(--ink)] [overflow-wrap:anywhere]">
          {link.title}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] leading-[1.35] text-[var(--muted)]">
          <IconGlobe size={13} aria-hidden="true" className="shrink-0 opacity-80" />
          <span className="truncate">{subtitle}</span>
        </span>
      </span>
    </a>
  );
}

/** One link keeps its big preview; several share one card, a row each. */
export function AssistantLinks({ links }: { links: ChatLinkAttachment[] }) {
  if (links.length === 1) return <AssistantLinkAttachment link={links[0]!} />;
  return (
    <div
      data-testid="chat-link-group"
      className={`${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} overflow-hidden`}
    >
      {links.map((link, i) => (
        <div key={link.id} className="relative">
          {i > 0 ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 right-0 z-10 h-px bg-[var(--row-divider)]"
              style={{ left: LINK_GROUP.paddingX + LINK_GROUP.slot + LINK_GROUP.gap }}
            />
          ) : null}
          <AssistantLinkAttachment link={link} grouped />
        </div>
      ))}
    </div>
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
  const hasLiveScreen = taskHasScreen(entry) && isTaskScreenLive(entry.status);
  useEffect(() => {
    if (hasLiveScreen) preloadLiveScreen();
  }, [hasLiveScreen]);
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

  const surfaceClass = hasScreen ? 'bg-[var(--card-bg)]' : 'bg-[#0d0d0f]';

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
                // A touch enters as it lands, so phones get the head start too.
                onPointerEnter={hasLiveScreen ? () => prepareLiveScreen(entry.taskId) : undefined}
                onFocus={hasLiveScreen ? () => prepareLiveScreen(entry.taskId) : undefined}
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

/** Text bubbles stop short of the far side. Attachments do not: like every card, they get the chat's full width. */
const MESSAGE_MAX_WIDTH_CLASS = 'max-w-[86%] sm:max-w-[80%]';
const messageBubbleClass = (withAttachments: boolean) =>
  `${withAttachments ? MESSAGE_MAX_WIDTH_CLASS : 'max-w-full'} min-w-0 [overflow-wrap:anywhere]`;
const MESSAGE_BUBBLE_STYLE = {
  padding: `${MESSAGE_BUBBLE.paddingY}px ${MESSAGE_BUBBLE.paddingX}px`,
  borderRadius: MESSAGE_BUBBLE.borderRadius,
  minWidth: MESSAGE_BUBBLE.minWidth,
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
  withAttachments,
  children,
}: {
  side: 'left' | 'right';
  at: number;
  withAttachments: boolean;
  onReply?: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className={`group/message relative flex min-w-0 flex-col ${withAttachments ? 'w-full' : MESSAGE_MAX_WIDTH_CLASS} ${
        side === 'left' ? 'items-start' : 'items-end'
      }`}
    >
      {children}
      <div
        // 4px from the bottom centers the 32px-tall date/time against a 41px single-line bubble
        // while keeping it anchored near the bottom of taller multi-line bubbles.
        className={`absolute bottom-[4px] hidden items-center gap-1.5 text-[12px] leading-[16px] whitespace-nowrap text-[var(--muted)] tabular-nums opacity-0 transition-opacity duration-150 ease-out select-none group-hover/message:opacity-100 md:flex ${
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
  receipt,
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
  receipt?: ReceiptPhase;
  onOpenThread?: () => void;
  onReply?: () => void;
  onHold?: MessageHoldHandler;
}) {
  const hold = useHold(onHold && ((bubble) => onHold(entry, bubble)));
  const { handlers, iconRef } = useSwipeReply(onReply, hold);
  const images = useMemo<ChatImageAttachment[]>(
    () =>
      entry.attachments?.length
        ? entry.attachments.map((a) => ({ id: a.id, title: a.name, url: `data:${a.mimeType};base64,${a.dataBase64}` }))
        : (entry.images ?? []),
    [entry.attachments, entry.images],
  );
  const withAttachments = images.length > 0;
  const text = sentMessageText(entry.text, withAttachments);
  const opening = replyOpening(images.length, Boolean(text));
  const join = replyJoin({ link: replyLink, parentSide: replyParentSide, replyTo: entry.replyTo, flushTop: afterCall });
  // A quote belongs to the reply under it, so it keeps its distance from the message above.
  const topClass = afterCall || (join && !join.quote) ? 'mt-0' : isRun && !join ? 'mt-2' : 'mt-5';
  return (
    <div className={`${MESSAGE_ROW_CLASS} ${animate ? 'animate-rise-in ' : ''}relative flex flex-col items-end ${topClass}`}>
      {join ? <ReplyLead {...join} to="right" opening={opening} onClick={onOpenThread} /> : null}

      <div className="relative flex w-full items-center justify-end">
        <div
          ref={iconRef}
          aria-hidden="true"
          style={{ opacity: 0, transform: 'scale(0.65)' }}
          className="pointer-events-none absolute left-1 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--text)]"
        >
          <IconArrowCornerUpLeft size={15} />
        </div>
        {join?.from === 'left' ? <ReplyElbow to="right" opening={opening} /> : null}
        <MessageWithTime side="right" at={entry.at} onReply={onReply} withAttachments={withAttachments}>
          {images.length > 0 ? (
            <div className={`${CHAT_CARD_WIDTH_CLASS} flex flex-col items-end ${text ? 'mb-2' : ''}`}>
              <SyncedImages images={images} />
            </div>
          ) : null}

          {text ? (
            <div
              data-selectable
              data-msg-id={entry.id}
              {...handlers}
              style={MESSAGE_BUBBLE_STYLE}
              className={`${messageBubbleClass(withAttachments)} ${onHold ? HOLDABLE_CLASS : ''} whitespace-pre-wrap bg-[var(--user-bubble)] text-[var(--user-bubble-fg)]`}
            >
              <div className="mx-auto w-fit">{text}</div>
            </div>
          ) : null}
        </MessageWithTime>
      </div>

      {receipt ? <MessageReceipt phase={receipt} at={entry.at} /> : null}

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
  const images = entry.meta?.images ?? [];
  const files = entry.meta?.files ?? [];
  const links = entry.meta?.links ?? [];
  const hasTextBubble = Boolean(entry.error || entry.streaming || entry.text);
  // Images sit above the text; files and links under it.
  const opening = replyOpening(images.length, hasTextBubble);
  const cardFirst = opening !== 'bubble';
  const bubbleClass = `${messageBubbleClass(cardFirst && Boolean(entry.streaming))} ${
    entry.error
      ? 'bg-[var(--error-bubble-bg)] text-[var(--err)]'
      : 'bg-[var(--dork-bubble)] text-[var(--dork-bubble-fg)]'
  }`;

  const join = replyJoin({ link: replyLink, parentSide: replyParentSide, replyTo: entry.replyTo, flushTop: afterCall });
  // A line curving in from the side stops at the widest bubble, so that reply stays in one.
  const whole = entry.error || entry.streaming || join?.from === 'right';
  const parts = useMemo(
    () => (entry.text ? (whole ? [entry.text] : splitChatBubbles(entry.text)).map(renderChatText) : ['']),
    [entry.text, whole],
  );
  const renderBody = (html: string) => entry.error ? (
    entry.error
  ) : entry.streaming && !entry.text ? (
    <TypingDots />
  ) : (
    <div
      className={`eevee-md mx-auto w-fit ${entry.streaming ? 'animate-text-in' : ''}`}
      onClick={onBubbleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );

  if (!hasTextBubble && images.length === 0 && files.length === 0 && links.length === 0) {
    return null;
  }
  // A quote belongs to the reply under it, so it keeps its distance from the message above.
  const topClass = afterCall || (join && !join.quote) ? 'mt-0' : isRun && !join ? 'mt-2' : 'mt-5';

  return (
    <div className={`${MESSAGE_ROW_CLASS} ${animate ? 'animate-rise-in ' : ''}relative flex flex-col items-start ${topClass}`}>
      {join ? <ReplyLead {...join} to="left" opening={opening} onClick={onOpenThread} /> : null}

      <div className="relative flex w-full items-center justify-start">
        <div
          ref={iconRef}
          aria-hidden="true"
          style={{ opacity: 0, transform: 'scale(0.65)' }}
          className="pointer-events-none absolute left-1 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--btn-bg)] text-[var(--text)]"
        >
          <IconArrowCornerUpLeft size={15} />
        </div>
        <MessageWithTime side="left" at={entry.at} onReply={canInteract ? onReply : undefined} withAttachments={cardFirst}>
          {images.length > 0 ? (
            <div className={`${hasTextBubble || files.length > 0 || links.length > 0 ? 'mb-2 ' : ''}${CHAT_CARD_WIDTH_CLASS}`}>
              <SyncedImages images={images} />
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
                {renderBody(parts[0]!)}
              </MorphBubble>
            ) : (
              <div
                data-selectable
                data-msg-id={entry.id}
                {...handlers}
                style={{ gap: MESSAGE_GAP.sameSender }}
                className={`flex min-w-0 flex-col items-start ${cardFirst ? MESSAGE_MAX_WIDTH_CLASS : 'max-w-full'} ${canHold ? HOLDABLE_CLASS : ''}`}
              >
                {parts.map((html, i) => (
                  <div key={i} style={MESSAGE_BUBBLE_STYLE} className={bubbleClass}>
                    {renderBody(html)}
                  </div>
                ))}
              </div>
            )
          ) : null}
        </MessageWithTime>
        {join?.from === 'right' ? <ReplyElbow to="left" opening={opening} /> : null}
      </div>

      {files.length > 0 ? (
        <div className={`${hasTextBubble || images.length > 0 ? 'mt-2 ' : ''}flex w-full flex-col items-start gap-2`}>
          {files.map((file) => (
            <AssistantFileAttachment key={file.id} file={file} />
          ))}
        </div>
      ) : null}

      {links.length > 0 ? (
        <div className={`${hasTextBubble || images.length > 0 || files.length > 0 ? 'mt-2 ' : ''}w-full`}>
          <AssistantLinks links={links} />
        </div>
      ) : null}

      {threadCount > 0 && onOpenThread ? (
        <ReplyCountLink count={threadCount} side="left" onClick={onOpenThread} />
      ) : null}
    </div>
  );
});
