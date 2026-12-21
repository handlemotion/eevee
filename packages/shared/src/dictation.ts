// Dictation types and Gemini Transcribe Live 1 language hints (adapted from handlemotion/dorks).

export const DICTATION_MODEL = 'gemini-transcribe-live-1';
export const DICTATION_SESSION_MINUTES = 10;
export const DICTATION_GOOGLE_API_VERSION = 'v1beta';

/** What one recording runs on: an ephemeral token locked to transcription. Never the raw API key. */
export interface DictationGrant {
  provider: 'google';
  model: string;
  /** Short-lived ephemeral token from Google's /v1beta/auth_tokens. */
  token: string;
  apiVersion: string;
  /** Epoch ms after which a new stream is refused. */
  startBy: number;
  /** Epoch ms after which the provider stops taking audio. */
  expiresAt: number;
  /** BCP-47 language hints; empty leaves language detection to the model. */
  languages: string[];
  /** Optional cap shorter than the model's 10-minute session. */
  maxSeconds?: number;
}

export type DictationFailureCode = 'no_key' | 'key_refused' | 'limit' | 'provider';

/**
 * Locales listed by Gemini Transcribe Live 1, with each language's primary locale first.
 * Only listed locales are sent as hints; the model auto-detects languages regardless.
 */
const LOCALES = [
  'af-ZA',
  'am-ET',
  'ar-EG',
  'hy-AM',
  'as-IN',
  'az-AZ',
  'be-BY',
  'bn-BD',
  'bn-IN',
  'bs-BA',
  'bg-BG',
  'my-MM',
  'ca-ES',
  'ceb',
  'km-KH',
  'hr-HR',
  'cs-CZ',
  'da-DK',
  'nl-NL',
  'en-US',
  'en-GB',
  'en-IN',
  'et-EE',
  'fa-IR',
  'fil-PH',
  'fi-FI',
  'fr-FR',
  'gl-ES',
  'ka-GE',
  'de-DE',
  'el-GR',
  'gu-IN',
  'ha-NG',
  'he-IL',
  'hi-IN',
  'hu-HU',
  'is-IS',
  'id-ID',
  'it-IT',
  'ja-JP',
  'jv-ID',
  'kea-CV',
  'kn-IN',
  'kk-KZ',
  'ko-KR',
  'ky-KG',
  'lv-LV',
  'ln-CD',
  'lt-LT',
  'mk-MK',
  'ms-MY',
  'ml-IN',
  'mt-MT',
  'mr-IN',
  'mn-MN',
  'ne-NP',
  'nb-NO',
  'or-IN',
  'pl-PL',
  'pt-BR',
  'pt-PT',
  'pa-IN',
  'ro-RO',
  'ru-RU',
  'sr-RS',
  'sk-SK',
  'sl-SI',
  'es-ES',
  'es-419',
  'es-US',
  'sw-KE',
  'sv-SE',
  'tg-TJ',
  'te-IN',
  'th-TH',
  'tr-TR',
  'uk-UA',
  'uz-UZ',
  'vi-VN',
  'cmn-Hans-CN',
  'yue-Hant-HK',
] as const;

const BY_TAG = new Map<string, string>(LOCALES.map((l) => [l.toLowerCase(), l]));
const BY_LANGUAGE = new Map<string, string>();
for (const l of LOCALES) {
  const lang = l.split('-')[0]!.toLowerCase();
  if (!BY_LANGUAGE.has(lang)) BY_LANGUAGE.set(lang, l);
}

const ALIASES: Record<string, string> = {
  zh: 'cmn-Hans-CN',
  'zh-cn': 'cmn-Hans-CN',
  'zh-sg': 'cmn-Hans-CN',
  'zh-hans': 'cmn-Hans-CN',
  'zh-hk': 'yue-Hant-HK',
  'zh-mo': 'yue-Hant-HK',
  yue: 'yue-Hant-HK',
  no: 'nb-NO',
  nn: 'nb-NO',
  iw: 'he-IL',
  tl: 'fil-PH',
  in: 'id-ID',
};

const MAX_HINTS = 3;

function mapLanguageHint(tag: string): string | undefined {
  const t = tag.trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(t)) return undefined;
  const [language, ...rest] = t.split('-') as [string, ...string[]];
  if (language === 'es') {
    return t === 'es' || t === 'es-es' ? 'es-ES' : t === 'es-us' ? 'es-US' : 'es-419';
  }
  if (language === 'zh' && (rest.includes('tw') || rest.includes('hant')) && !rest.includes('hk') && !rest.includes('mo')) {
    return undefined;
  }
  return BY_TAG.get(t) ?? ALIASES[t] ?? ALIASES[language] ?? BY_LANGUAGE.get(language);
}

/**
 * Converts preferred browser languages (`navigator.languages`) into at most three
 * supported Gemini Transcribe Live 1 locale hints. Empty leaves detection to the model.
 */
export function dictationLanguages(preferred: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const p of preferred) {
    const h = typeof p === 'string' ? mapLanguageHint(p) : undefined;
    if (h && !out.includes(h)) out.push(h);
    if (out.length === MAX_HINTS) break;
  }
  return out;
}
