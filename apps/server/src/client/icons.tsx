import { IconBrain1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBrain1';
import { IconBubble2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconBubble2';
import { IconCreditCard1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCreditCard1';
import { IconEyeOpen } from '@central-icons-react/round-filled-radius-2-stroke-2/IconEyeOpen';
import { IconEyeSlash } from '@central-icons-react/round-filled-radius-2-stroke-2/IconEyeSlash';
import { IconKey2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconKey2';
import { IconLock } from '@central-icons-react/round-filled-radius-2-stroke-2/IconLock';
import { IconNoteText } from '@central-icons-react/round-filled-radius-2-stroke-2/IconNoteText';
import { IconPhoneDynamicIsland } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPhoneDynamicIsland';
import { IconPlugin1 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconPlugin1';
import { IconScanVoice } from '@central-icons-react/round-filled-radius-2-stroke-2/IconScanVoice';
import { IconSettingsGear2 } from '@central-icons-react/round-filled-radius-2-stroke-2/IconSettingsGear2';
import { IconTablet } from '@central-icons-react/round-filled-radius-2-stroke-2/IconTablet';
import { IconTelevision } from '@central-icons-react/round-filled-radius-2-stroke-2/IconTelevision';
import { IconArrowBoxRight } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowBoxRight';
import { IconArrowRotateClockwise } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowRotateClockwise';
import { IconCheckmark2Small } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCheckmark2Small';
import { IconPause } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconPause';
import { IconPencil } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconPencil';
import { IconPlay } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconPlay';
import { IconPlusMedium } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconPlusMedium';
import { IconSquareArrowTopRight } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSquareArrowTopRight';
import { IconSquareBehindSquare1 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSquareBehindSquare1';
import { IconTrashCanSimple } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconTrashCanSimple';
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
  return <IconTelevision size={16} aria-hidden="true" className={className} />;
}

export function PhoneIcon({ className }: { className?: string }) {
  return <IconPhoneDynamicIsland size={16} aria-hidden="true" className={className} />;
}

export function TabletIcon({ className }: { className?: string }) {
  return <IconTablet size={16} aria-hidden="true" className={className} />;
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
  return <IconCheckmark2Small size={14} aria-hidden="true" className={className} />;
}

export function CopyIcon({ className }: { className?: string }) {
  return <IconSquareBehindSquare1 size={14} aria-hidden="true" className={className} />;
}

export function ExternalLinkIcon({ className }: { className?: string }) {
  return <IconSquareArrowTopRight size={14} aria-hidden="true" className={className} />;
}

export function PencilIcon({ className }: { className?: string }) {
  return <IconPencil size={14} aria-hidden="true" className={className} />;
}

export function TrashIcon({ className }: { className?: string }) {
  return <IconTrashCanSimple size={14} aria-hidden="true" className={className} />;
}

export function PauseIcon({ className }: { className?: string }) {
  return <IconPause size={14} aria-hidden="true" className={className} />;
}

export function PlayIcon({ className }: { className?: string }) {
  return <IconPlay size={14} aria-hidden="true" className={className} />;
}

export function SignOutIcon({ className }: { className?: string }) {
  return <IconArrowBoxRight size={14} aria-hidden="true" className={className} />;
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

export function VoiceScanIcon({ className }: { className?: string }) {
  return <IconScanVoice size={16} aria-hidden="true" className={className} />;
}

export function MessageBubbleIcon({ className }: { className?: string }) {
  return <IconBubble2 size={15} aria-hidden="true" className={className} />;
}

export function PlusIcon({ className }: { className?: string }) {
  return <IconPlusMedium size={14} aria-hidden="true" className={className} />;
}

export function RefreshIcon({ className }: { className?: string }) {
  return <IconArrowRotateClockwise size={14} aria-hidden="true" className={className} />;
}

export function EyeOpenIcon({ className }: { className?: string }) {
  return <IconEyeOpen size={15} aria-hidden="true" className={className} />;
}

export function EyeSlashIcon({ className }: { className?: string }) {
  return <IconEyeSlash size={15} aria-hidden="true" className={className} />;
}
