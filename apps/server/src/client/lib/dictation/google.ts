// Dictation on Google's Gemini Transcribe Live 1 via @google/genai (adapted from handlemotion/dorks).
// Lazy-loaded on the first dictation so the SDK stays out of the initial bundle.
import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { DICTATION_RATE, pcmBase64 } from './pcm.js';
import type { DictationTransport } from './session.js';

/** How long the session has to confirm setupComplete before failing. */
const SETUP_MS = 8000;

export const googleTransport: DictationTransport = {
  async open(grant, on) {
    const ai = new GoogleGenAI({
      apiKey: grant.token,
      httpOptions: { apiVersion: grant.apiVersion || 'v1beta' },
    });
    let session: Session | undefined;
    let ready = false;
    let closing = false;
    let leaving = false;
    let settle: { resolve: () => void; reject: (e: Error) => void } | undefined;
    const setup = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });

    const ended = (why: string) => {
      if (!ready) {
        settle!.reject(new Error(`Google closed the stream before it was set up: ${why}`));
        return;
      }
      if (!closing) on.closed(leaving ? 'limit' : 'lost');
    };

    const onmessage = (m: LiveServerMessage) => {
      if (m.setupComplete) {
        ready = true;
        settle!.resolve();
      }
      if (m.goAway) leaving = true;
      const content = m.serverContent as
        | {
            interimInputTranscription?: { text?: string };
            inputTranscription?: { text?: string };
          }
        | undefined;
      if (content?.interimInputTranscription?.text) {
        on.interim(content.interimInputTranscription.text);
      }
      if (content?.inputTranscription) {
        on.final(content.inputTranscription.text ?? '');
      }
    };

    const timer = setTimeout(
      () => settle!.reject(new Error('Google did not set the stream up in time')),
      SETUP_MS,
    );

    try {
      session = await ai.live.connect({
        model: grant.model,
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: grant.languages.length
            ? { languageCodes: grant.languages }
            : {},
        },
        callbacks: {
          onmessage,
          onerror: () => ended('error'),
          onclose: (e) => ended(String(e?.code ?? 'closed')),
        },
      });
      await setup;
    } catch (e) {
      closing = true;
      session?.close();
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const live = session;
    return {
      send: (pcm) =>
        live.sendRealtimeInput({
          audio: {
            data: pcmBase64(pcm),
            mimeType: `audio/pcm;rate=${DICTATION_RATE}`,
          },
        }),
      finish: () => live.sendRealtimeInput({ audioStreamEnd: true }),
      close() {
        closing = true;
        live.close();
      },
    };
  },
};
