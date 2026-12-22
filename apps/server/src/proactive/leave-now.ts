/**
 * "Leave Now" micro-nudges for upcoming physical calendar events.
 *
 * Pure, deterministic, 0-LLM-token evaluation:
 * - Filters out virtual/remote/URL/phone-only events so Eevee never tells the
 *   user to "leave now" for a Zoom call.
 * - Fires only for the soonest eligible physical event starting in 15..90 min
 *   when departure is imminent (-5..18 min) and either travel takes >= 15 min
 *   or rain is likely (>= 40%).
 */

const MINUTE_MS = 60_000;
const MIN_START_WINDOW_MIN = 15;
const MAX_START_WINDOW_MIN = 90;
const MIN_LEAVE_WINDOW_MIN = -5;
const MAX_LEAVE_WINDOW_MIN = 18;
const MIN_TRAVEL_MINUTES_WITHOUT_RAIN = 15;
const MIN_RAIN_CHANCE_PCT = 40;

const NON_PHYSICAL_EXACT = new Set([
  'remote',
  'online',
  'virtual',
  'tbd',
  'tba',
  'n/a',
  'na',
  'none',
  'zoom',
  'zoom call',
  'zoom meeting',
  'google meet',
  'gmeet',
  'meet',
  'teams',
  'ms teams',
  'microsoft teams',
  'webex',
  'phone',
  'phone call',
  'call',
  'video',
  'video call',
  'facetime',
  'skype',
  'slack',
  'slack huddle',
  'huddle',
  'discord',
  'to be determined',
  'to be announced',
]);

const MEETING_URL_OR_HOST_RE =
  /(?:https?:\/\/|www\.|zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|gotomeeting\.com|bluejeans\.com|meet\.jit\.si|around\.co|cal\.com|calendly\.com)/i;

const NON_PHYSICAL_PREFIX_RE =
  /^(?:tel:|mailto:|sip:|call[- ]?in\b|dial[- ]?in\b|phone\s*:|zoom\s*:|meet\s*:|teams\s*:|webex\s*:|virtual\s*[:/-]|online\s*[:/-]|remote\s*[:/-])/i;

const NON_PHYSICAL_COMBO_RE =
  /^(?:remote|online|virtual|tbd|tba|zoom|google meet|microsoft teams|teams|webex)(?:\s*(?:[/|-]\s*(?:remote|online|virtual|tbd|tba|zoom|google meet|microsoft teams|teams|webex)|\([^)]*\)))*$/i;

const PHONE_ONLY_RE =
  /^\+?[\d\s().-]{7,20}(?:\s*(?:ext\.?|x|#)\s*\d{1,6})?$/i;

export interface LeaveNowEvent {
  id: string;
  title: string;
  startAtMs: number;
  location?: string | null;
}

export interface LeaveNowWeather {
  rainChancePct?: number;
  condition?: string;
}

export interface LeaveNowTravelEstimate {
  minutes: number;
  trafficNote?: string;
}

export interface EvaluateLeaveNowInput {
  events: LeaveNowEvent[];
  nowMs: number;
  weather?: LeaveNowWeather | null;
  getTravelMinutes: (destination: string) => Promise<LeaveNowTravelEstimate | null>;
  alreadyNotifiedEventIds?: Set<string>;
  timeZone?: string;
}

export interface LeaveNowNudge {
  eventId: string;
  dedupKey: string;
  message: string;
  leaveByMs: number;
  travelMinutes: number;
}

/**
 * Returns true only for real physical places/addresses and false for empty
 * values, video/meeting URLs, phone numbers, and virtual/TBD placeholders.
 */
export function isPhysicalEventLocation(location: string | null | undefined): boolean {
  if (typeof location !== 'string') return false;
  const trimmed = location.trim();
  if (trimmed.length < 2) return false;

  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');
  if (NON_PHYSICAL_EXACT.has(lower)) return false;
  if (MEETING_URL_OR_HOST_RE.test(trimmed)) return false;
  if (NON_PHYSICAL_PREFIX_RE.test(trimmed)) return false;
  if (NON_PHYSICAL_COMBO_RE.test(lower)) return false;

  if (PHONE_ONLY_RE.test(trimmed)) {
    const digitCount = (trimmed.match(/\d/g) ?? []).length;
    if (digitCount >= 7) return false;
  }

  // Require at least one letter so punctuation or raw numbers aren't treated as places.
  if (!/\p{L}/u.test(trimmed)) return false;

  return true;
}

function sanitizePlainSegment(raw: string): string {
  return raw
    .replace(/[*_`#]+/g, '')
    .replace(/[—–]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatLeaveByTime(leaveByMs: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(leaveByMs));
  } catch {
    const d = new Date(leaveByMs);
    const hours = d.getUTCHours();
    const minutes = String(d.getUTCMinutes()).padStart(2, '0');
    const suffix = hours >= 12 ? 'PM' : 'AM';
    const hour12 = hours % 12 === 0 ? 12 : hours % 12;
    return `${hour12}:${minutes} ${suffix}`;
  }
}

export async function evaluateLeaveNowNudge(
  input: EvaluateLeaveNowInput,
): Promise<LeaveNowNudge | null> {
  const { events, nowMs, weather, getTravelMinutes, alreadyNotifiedEventIds, timeZone } = input;
  if (!Array.isArray(events) || events.length === 0) return null;

  const eligible = events
    .filter((event) => {
      if (!event.id || alreadyNotifiedEventIds?.has(event.id)) return false;
      if (!isPhysicalEventLocation(event.location)) return false;
      const minutesUntilStart = (event.startAtMs - nowMs) / MINUTE_MS;
      return minutesUntilStart >= MIN_START_WINDOW_MIN && minutesUntilStart <= MAX_START_WINDOW_MIN;
    })
    .sort((a, b) => a.startAtMs - b.startAtMs);

  const soonest = eligible[0];
  if (!soonest || !soonest.location) return null;

  const location = soonest.location.trim();
  const travel = await getTravelMinutes(location);
  if (!travel || !Number.isFinite(travel.minutes) || travel.minutes <= 0) {
    return null;
  }

  const travelMinutes = Math.round(travel.minutes);
  const minutesUntilLeave = Math.round((soonest.startAtMs - nowMs) / MINUTE_MS) - travel.minutes;
  const rainLikely = (weather?.rainChancePct ?? 0) >= MIN_RAIN_CHANCE_PCT;

  if (minutesUntilLeave < MIN_LEAVE_WINDOW_MIN || minutesUntilLeave > MAX_LEAVE_WINDOW_MIN) {
    return null;
  }
  if (travel.minutes < MIN_TRAVEL_MINUTES_WITHOUT_RAIN && !rainLikely) {
    return null;
  }

  const leaveByMs = soonest.startAtMs - travelMinutes * MINUTE_MS;
  const place = sanitizePlainSegment(location);
  const title = sanitizePlainSegment(soonest.title || 'your appointment');
  const note = travel.trafficNote ? sanitizePlainSegment(travel.trafficNote) : '';

  const travelPhrase = note
    ? /^(?:with|in)\b/i.test(note)
      ? `${travelMinutes} min ${note} right now`
      : `${travelMinutes} min with ${note} right now`
    : `${travelMinutes} min right now`;
  const rainPhrase = rainLikely ? ' and rain is likely' : '';
  const leaveByText = formatLeaveByTime(leaveByMs, timeZone);
  const actionPhrase =
    minutesUntilLeave <= 0
      ? `head out now for ${title}`
      : `leave by ${leaveByText} for ${title}`;

  const message = `heads up, ${place} is ${travelPhrase}${rainPhrase}. ${actionPhrase}`;

  return {
    eventId: soonest.id,
    dedupKey: `leave-now:${soonest.id}`,
    message,
    leaveByMs,
    travelMinutes,
  };
}
