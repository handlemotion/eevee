import { IconBrain1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain1';
import { IconBubble2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBubble2';
import { IconCreditCard1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCreditCard1';
import { IconKey2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKey2';
import { IconLock } from '@central-icons-react/round-filled-radius-2-stroke-2/IconLock';
import { IconNoteText } from '@central-icons-react/round-filled-radius-2-stroke-2/IconNoteText';
import { IconPlugin1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPlugin1';
import { IconSettingsGear2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconSettingsGear2';
import { IconPlusMedium } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconPlusMedium';
import { ICON_BOAT_APP, ICON_GEMINI, ICON_GOOGLE } from '../ui/brand-icons.js';
import { ICON_CHEVRON_GRABBER_VERTICAL } from '../ui/icons.js';
import {
  ICON_APPLE,
  ICON_ELLIPSIS,
  ICON_MACBOOK_FILLED,
  ICON_MOON_FILLED,
  ICON_SUN_FILLED,
  ICON_WINDOWS,
} from '../ui/provider-icons.js';

// Extract the data URI from the existing embedded Boat.dev app icon so we render a
// proper non-draggable React <img> element.
const BOAT_IMG_SRC = ICON_BOAT_APP.match(/src="([^"]+)"/)?.[1] ?? '';

function RawSvg({ html, className }: { html: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center pointer-events-none select-none ${className ?? ''}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function GoogleIcon() {
  return <RawSvg html={ICON_GOOGLE} />;
}

export function GeminiIcon() {
  return <RawSvg html={ICON_GEMINI} />;
}

export function OnePasswordIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10.5" fill="#1A8CFF" />
      <circle cx="12" cy="12" r="7.2" fill="#FFFFFF" />
      <circle cx="12" cy="12" r="5.1" fill="#1A8CFF" />
      <path
        d="M10.75 7.4a1.25 1.25 0 0 1 2.5 0v2.15l-.7.7.7.7v5.65a1.25 1.25 0 0 1-2.5 0v-3.8l.7-.7-.7-.7V7.4Z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

export function BoatAppIcon() {
  return (
    <img
      src={BOAT_IMG_SRC}
      width={18}
      height={18}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="h-[18px] w-[18px] shrink-0 rounded-[4px] object-contain block select-none pointer-events-none"
    />
  );
}

export function AppleIcon() {
  return <RawSvg html={ICON_APPLE} />;
}

export function WindowsIcon() {
  return <RawSvg html={ICON_WINDOWS} />;
}

export function MacbookIcon() {
  return <RawSvg html={ICON_MACBOOK_FILLED} />;
}

export function TvIcon({ className }: { className?: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect
        x="2.5"
        y="4.5"
        width="19"
        height="13"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path
        d="M8 20.5h8"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function MoonIcon() {
  return <RawSvg html={ICON_MOON_FILLED} />;
}

export function SunIcon() {
  return <RawSvg html={ICON_SUN_FILLED} />;
}

export function EllipsisIcon() {
  return <RawSvg html={ICON_ELLIPSIS} />;
}

export function ChevronGrabberVerticalIcon() {
  return <RawSvg html={ICON_CHEVRON_GRABBER_VERTICAL} />;
}

export function CheckIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M5 13L9.5 17.5L19 7"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CopyIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="2" />
      <path
        d="M6 15H5C3.89543 15 3 14.1046 3 13V5C3 3.89543 3.89543 3 5 3H13C14.1046 3 15 3.89543 15 5V6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ExternalLinkIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M14 5H19V10M19 5L11 13M10 6H7C5.89543 6 5 6.89543 5 8V17C5 18.1046 5.89543 19 7 19H16C17.1046 19 18 18.1046 18 17V14"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function PencilIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function TrashIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SlidersIcon({ className }: { className?: string }) {
  return <IconSettingsGear2 size={14} aria-hidden="true" className={className} />;
}

export function BrainIcon({ className }: { className?: string }) {
  return <IconBrain1 size={14} aria-hidden="true" className={className} />;
}

export function VaultIcon({ className }: { className?: string }) {
  return <IconLock size={14} aria-hidden="true" className={className} />;
}

export function KeyIcon({ className }: { className?: string }) {
  return <IconKey2 size={15} aria-hidden="true" className={className} />;
}

export function CreditCardIcon({ className }: { className?: string }) {
  return <IconCreditCard1 size={15} aria-hidden="true" className={className} />;
}

export function NoteTextIcon({ className }: { className?: string }) {
  return <IconNoteText size={15} aria-hidden="true" className={className} />;
}

export function PlugIcon({ className }: { className?: string }) {
  return <IconPlugin1 size={14} aria-hidden="true" className={className} />;
}

export function MessageBubbleIcon({ className }: { className?: string }) {
  return <IconBubble2 size={15} aria-hidden="true" className={className} />;
}

export function PlusIcon({ className }: { className?: string }) {
  return <IconPlusMedium size={14} aria-hidden="true" className={className} />;
}

export function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
