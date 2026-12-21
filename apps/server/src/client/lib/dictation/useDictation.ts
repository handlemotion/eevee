// Composer dictation hook (adapted from handlemotion/dorks):
// - Streams 16 kHz PCM from the microphone to Gemini Transcribe Live 1 via ephemeral token.
// - Writes interim & final transcript live at the caret.
// - Enter accepts (leaves text in the box, does not auto-send); Escape cancels (restores text).
// - ⇧⌘D (Ctrl+⇧+D) toggles dictation.
import type { DictationGrant } from '@eevee/shared';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../../api.js';
import { browserMicrophone } from './microphone.js';
import { DictationFailed, startDictation, type DictationControls } from './session.js';

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const isShortcut = (e: KeyboardEvent) =>
  e.code === 'KeyD' && e.shiftKey && !e.altKey && (MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

/** Only one active dictation in a window at a time. */
let recordingIn: object | null = null;

const typesElsewhere = (el: Element | null, mine: Element | null) =>
  !!el &&
  el !== mine &&
  el !== document.body &&
  (el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable));

export type DictationPhase = 'idle' | 'starting' | 'listening' | 'finishing';
export type Dictation = ReturnType<typeof useDictation>;

async function requestDictationGrant(languages: readonly string[]): Promise<DictationGrant> {
  try {
    return await api<DictationGrant>('/v1/dictation/session', {
      method: 'POST',
      body: JSON.stringify({ languages }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Dictation could not start. Try again in a moment.';
    const problem = /api key/i.test(message) ? 'not-connected' : 'unavailable';
    throw new DictationFailed(problem, message);
  }
}

export function useDictation({
  text,
  setText,
  textRef,
  disabled,
  main = true,
}: {
  text: string;
  setText: (text: string) => void;
  textRef: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  main?: boolean;
}) {
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [notice, setNotice] = useState<string>();
  const controls = useRef<DictationControls | undefined>(undefined);
  const self = useRef({});
  const latest = useRef({ text, setText, disabled, main });
  latest.current = { text, setText, disabled, main };

  const start = useCallback(() => {
    const { text: currentText, disabled: isDisabled } = latest.current;
    if (controls.current || recordingIn || isDisabled) return;

    const languages = navigator.languages?.length
      ? Array.from(navigator.languages)
      : navigator.language
        ? [navigator.language]
        : [];
    setNotice(undefined);

    const el = textRef.current;
    const focused = !!el && document.activeElement === el;
    const from = focused ? el.selectionStart : currentText.length;
    const to = focused ? el.selectionEnd : currentText.length;

    recordingIn = self.current;
    setPhase('starting');

    controls.current = startDictation({
      before: currentText.slice(0, from),
      after: currentText.slice(to),
      microphone: browserMicrophone(),
      grant: () => requestDictationGrant(languages),
      transport: async () => (await import('./google.js')).googleTransport,
      onText: (next) => latest.current.setText(next),
      onListening: () => setPhase((p) => (p === 'starting' ? 'listening' : p)),
      onEnd: (outcome) => {
        controls.current = undefined;
        if (recordingIn === self.current) recordingIn = null;
        setPhase('idle');
        if (outcome.kind === 'failed') {
          setNotice(outcome.message);
        } else if (outcome.kind === 'accepted' && outcome.notice) {
          setNotice(outcome.notice);
        }
        const caret = outcome.kind === 'accepted' ? outcome.caret : from;
        requestAnimationFrame(() => {
          const box = textRef.current;
          if (!box || latest.current.disabled) return;
          box.focus();
          box.setSelectionRange(caret, caret);
        });
      },
    });
  }, [textRef]);

  const accept = useCallback(() => {
    if (!controls.current) return;
    setPhase('finishing');
    controls.current.accept();
  }, []);

  const cancel = useCallback(() => {
    controls.current?.cancel();
  }, []);

  const level = useCallback(() => controls.current?.level() ?? 0, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (controls.current) {
        const act = e.key === 'Escape' ? cancel : e.key === 'Enter' || isShortcut(e) ? accept : undefined;
        if (!act) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        act();
        return;
      }
      if (!isShortcut(e) || recordingIn) return;
      const active = document.activeElement;
      const mine = active === textRef.current || (!!latest.current.main && !typesElsewhere(active, textRef.current));
      if (!mine || document.querySelector('[role=dialog][aria-modal=true], [role=alertdialog]')) return;
      e.preventDefault();
      start();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [accept, cancel, start, textRef]);

  useEffect(() => () => controls.current?.cancel(), []);

  return {
    phase,
    recording: phase !== 'idle',
    start,
    accept,
    cancel,
    level,
    notice,
    dismissNotice: useCallback(() => setNotice(undefined), []),
  };
}
