import { DEFAULT_OPENAI_VOICE, DEFAULT_VOICE, GEMINI_VOICES, OPENAI_VOICES } from '@eevee/shared';
import type { AccountSettings } from '@/api/types';

export const VOICE_MODELS: { value: AccountSettings['model']; label: string }[] = [
  { value: 'gemini-live-duplex-1', label: 'Gemini Live Duplex 1' },
  { value: 'gemini-live-1', label: 'Gemini Live 1 (Turn-based)' },
  { value: 'gpt-live-1.2', label: 'GPT-Live 1.2 (Duplex)' },
  { value: 'gpt-live-1', label: 'GPT-Live 1 (Duplex)' },
  { value: 'gpt-realtime', label: 'GPT-Realtime' },
];

export const isOpenAiVoice = (model: string) => model.startsWith('gpt-');

export function voiceOptions(model: string): { value: string; label: string }[] {
  const openAi = isOpenAiVoice(model);
  const fallback = openAi ? DEFAULT_OPENAI_VOICE : DEFAULT_VOICE;
  return (openAi ? OPENAI_VOICES : GEMINI_VOICES).map((v) => {
    const name = v.charAt(0).toUpperCase() + v.slice(1);
    return { value: v, label: v === fallback ? `${name} (Default)` : name };
  });
}

/** The two providers have different voices, so switching between them also resets the voice. */
export function withModel(settings: AccountSettings, model: AccountSettings['model']): Partial<AccountSettings> {
  if (isOpenAiVoice(settings.model) === isOpenAiVoice(model)) return { model };
  return { model, voice: isOpenAiVoice(model) ? DEFAULT_OPENAI_VOICE : DEFAULT_VOICE };
}
