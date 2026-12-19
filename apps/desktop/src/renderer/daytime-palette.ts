/**
 * Smooth 24-hour daytime palette for Granola's speech orb.
 *
 * Keeps a signature orange + blue gradient identity all day while shifting the
 * balance and hue continuously with local time:
 * - Morning (~08:00): warmer tangerine/amber leading, fresh sky-blue accent
 * - Midday  (~14:00): blue-first azure/sky-cyan leading, sunlit orange accent
 * - Evening (~19:00): sunset orange/gold paired with twilight blue
 * - Night   (~01:00): deeper sapphire/moonlit blue leading, warm ember-orange accent
 */

export type Rgb = readonly [number, number, number];

export type DaytimePeriod = 'morning' | 'midday' | 'evening' | 'night';

export interface DaytimeOrbPalette {
  period: DaytimePeriod;
  /** 0 = warm/orange-first, 1 = blue-first. */
  blueBalance: number;
  coreDark: Rgb;
  coreMid: Rgb;
  orangeDeep: Rgb;
  orangeBright: Rgb;
  blueDeep: Rgb;
  blueLight: Rgb;
  rimWarm: Rgb;
  rimBlue: Rgb;
  rimTop: Rgb;
}

interface PaletteStop {
  hour: number;
  period: DaytimePeriod;
  blueBalance: number;
  coreDark: Rgb;
  coreMid: Rgb;
  orangeDeep: Rgb;
  orangeBright: Rgb;
  blueDeep: Rgb;
  blueLight: Rgb;
  rimWarm: Rgb;
  rimBlue: Rgb;
  rimTop: Rgb;
}

const STOPS: readonly PaletteStop[] = [
  {
    // Night: bluer sapphire + moonlit cyan with warm ember orange
    hour: 1,
    period: 'night',
    blueBalance: 0.78,
    coreDark: [0.012, 0.016, 0.052],
    coreMid: [0.022, 0.032, 0.095],
    orangeDeep: [0.96, 0.34, 0.05],
    orangeBright: [1.0, 0.62, 0.14],
    blueDeep: [0.08, 0.32, 0.96],
    blueLight: [0.46, 0.84, 1.0],
    rimWarm: [1.0, 0.50, 0.10],
    rimBlue: [0.32, 0.72, 1.0],
    rimTop: [0.18, 0.24, 0.56],
  },
  {
    // Morning: warmer sunrise orange/gold with crisp dawn blue
    hour: 8,
    period: 'morning',
    blueBalance: 0.28,
    coreDark: [0.024, 0.015, 0.044],
    coreMid: [0.045, 0.026, 0.068],
    orangeDeep: [1.0, 0.32, 0.03],
    orangeBright: [1.0, 0.78, 0.16],
    blueDeep: [0.16, 0.52, 0.96],
    blueLight: [0.76, 0.94, 1.0],
    rimWarm: [1.0, 0.62, 0.10],
    rimBlue: [0.58, 0.86, 1.0],
    rimTop: [0.58, 0.24, 0.34],
  },
  {
    // Midday: blue-first bright azure/cyan with warm sunlit orange accent
    hour: 14,
    period: 'midday',
    blueBalance: 0.68,
    coreDark: [0.012, 0.020, 0.054],
    coreMid: [0.024, 0.042, 0.102],
    orangeDeep: [1.0, 0.42, 0.06],
    orangeBright: [1.0, 0.76, 0.22],
    blueDeep: [0.06, 0.46, 1.0],
    blueLight: [0.64, 0.94, 1.0],
    rimWarm: [1.0, 0.66, 0.18],
    rimBlue: [0.36, 0.82, 1.0],
    rimTop: [0.20, 0.38, 0.68],
  },
  {
    // Evening: sunset amber-orange with twilight cobalt blue
    hour: 19,
    period: 'evening',
    blueBalance: 0.42,
    coreDark: [0.022, 0.014, 0.050],
    coreMid: [0.038, 0.024, 0.082],
    orangeDeep: [1.0, 0.28, 0.04],
    orangeBright: [1.0, 0.70, 0.14],
    blueDeep: [0.10, 0.36, 0.96],
    blueLight: [0.60, 0.90, 1.0],
    rimWarm: [1.0, 0.52, 0.08],
    rimBlue: [0.46, 0.80, 1.0],
    rimTop: [0.48, 0.20, 0.44],
  },
];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function smoothstep01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/** Normalizes any hour value into [0, 24). */
export function normalizeHour(hour: number): number {
  if (!Number.isFinite(hour)) return 12;
  return ((hour % 24) + 24) % 24;
}

/** Returns the fractional local hour (0..24) for a Date. */
export function getFractionalHour(date: Date = new Date()): number {
  return date.getHours() + date.getMinutes() / 60;
}

/** Maps a named daytime preset to its representative hour. */
export function presetToHour(preset: string | null): number | undefined {
  switch (preset) {
    case 'morning':
      return 8;
    case 'midday':
      return 14;
    case 'evening':
      return 19;
    case 'night':
      return 1;
    default:
      return undefined;
  }
}

/**
 * Computes a smoothly interpolated orange + blue orb palette for the given
 * fractional hour of day (0..24).
 */
export function getDaytimeOrbPalette(hour: number): DaytimeOrbPalette {
  const h = normalizeHour(hour);

  // Locate surrounding stops on the 24-hour circle
  let prev = STOPS[STOPS.length - 1]!;
  let next = STOPS[0]!;
  let prevHour = prev.hour - 24;
  let nextHour = next.hour;

  for (let i = 0; i < STOPS.length; i++) {
    const curr = STOPS[i]!;
    const following = STOPS[(i + 1) % STOPS.length]!;
    const currH = curr.hour;
    const nextH = i + 1 < STOPS.length ? following.hour : following.hour + 24;
    const shiftedH = h < STOPS[0]!.hour ? h + 24 : h;

    if (shiftedH >= currH && shiftedH <= nextH) {
      prev = curr;
      next = following;
      prevHour = currH;
      nextHour = nextH;
      const span = Math.max(0.001, nextHour - prevHour);
      const t = smoothstep01((shiftedH - prevHour) / span);
      return {
        period: t < 0.5 ? prev.period : next.period,
        blueBalance: lerp(prev.blueBalance, next.blueBalance, t),
        coreDark: lerpRgb(prev.coreDark, next.coreDark, t),
        coreMid: lerpRgb(prev.coreMid, next.coreMid, t),
        orangeDeep: lerpRgb(prev.orangeDeep, next.orangeDeep, t),
        orangeBright: lerpRgb(prev.orangeBright, next.orangeBright, t),
        blueDeep: lerpRgb(prev.blueDeep, next.blueDeep, t),
        blueLight: lerpRgb(prev.blueLight, next.blueLight, t),
        rimWarm: lerpRgb(prev.rimWarm, next.rimWarm, t),
        rimBlue: lerpRgb(prev.rimBlue, next.rimBlue, t),
        rimTop: lerpRgb(prev.rimTop, next.rimTop, t),
      };
    }
  }

  const span = Math.max(0.001, nextHour - prevHour);
  const t = smoothstep01((h - prevHour) / span);
  return {
    period: t < 0.5 ? prev.period : next.period,
    blueBalance: lerp(prev.blueBalance, next.blueBalance, t),
    coreDark: lerpRgb(prev.coreDark, next.coreDark, t),
    coreMid: lerpRgb(prev.coreMid, next.coreMid, t),
    orangeDeep: lerpRgb(prev.orangeDeep, next.orangeDeep, t),
    orangeBright: lerpRgb(prev.orangeBright, next.orangeBright, t),
    blueDeep: lerpRgb(prev.blueDeep, next.blueDeep, t),
    blueLight: lerpRgb(prev.blueLight, next.blueLight, t),
    rimWarm: lerpRgb(prev.rimWarm, next.rimWarm, t),
    rimBlue: lerpRgb(prev.rimBlue, next.rimBlue, t),
    rimTop: lerpRgb(prev.rimTop, next.rimTop, t),
  };
}
