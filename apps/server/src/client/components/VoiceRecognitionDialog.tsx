import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SPEAKER_EMBEDDING_MODEL_ID,
  speakerCosineSimilarity,
  type VoiceProfileSummary,
} from '@eevee/shared';
import { api } from '../api.js';
import { CheckIcon, TrashIcon } from '../icons.js';
import {
  Button,
  RowDivider,
  SettingsCard,
  SettingsDialog,
  StatusDot,
  ToggleSwitch,
} from './SettingsKit.js';
import { notify } from './Toast.js';

interface SpeakerEngineState {
  status: 'loading' | 'downloading' | 'ready' | 'unavailable';
  percent?: number | null;
  detail?: string;
}

interface DesktopSpeakerBridge {
  getVoiceProfileStatus?: () => Promise<{ engine: SpeakerEngineState; profile: VoiceProfileSummary }>;
  ensureSpeakerModels?: () => Promise<SpeakerEngineState>;
  onSpeakerEngineStatus?: (handler: (status: SpeakerEngineState) => void) => () => void;
  extractSpeakerEmbedding?: (samples: Float32Array) => Promise<{
    ok: boolean;
    embedding?: number[];
    dim?: number;
    voicedMs: number;
    modelId?: string;
    error?: string;
  }>;
  saveVoiceProfile?: (input: {
    label: string;
    embeddings: number[][];
    dim: number;
    modelId?: string;
    requireVoiceAuth?: boolean;
    append?: boolean;
  }) => Promise<{ ok: boolean; profile?: VoiceProfileSummary; error?: string }>;
  setVoiceAuthRequired?: (required: boolean) => Promise<{ ok: boolean; profile?: VoiceProfileSummary }>;
  removeKnownSpeaker?: (speakerId: string) => Promise<{ ok: boolean; profile?: VoiceProfileSummary }>;
  clearVoiceProfile?: () => Promise<{ ok: boolean }>;
  testVoiceProfile?: (samples: Float32Array) => Promise<{
    ok: boolean;
    matched: boolean;
    similarity: number;
    voicedMs: number;
    label: string;
    error?: string;
  }>;
}

interface DesktopUpdateBridge {
  checkForUpdates?: () => Promise<{ phase?: string; message?: string } | void>;
  installOrOpenUpdate?: () => Promise<unknown>;
}

function getDesktopWindowBridge(): (DesktopSpeakerBridge & DesktopUpdateBridge) | undefined {
  return (window as unknown as { granola?: DesktopSpeakerBridge & DesktopUpdateBridge }).granola;
}

function getSpeakerBridge(): DesktopSpeakerBridge | undefined {
  const g = getDesktopWindowBridge();
  return g && typeof g.extractSpeakerEmbedding === 'function' ? g : undefined;
}

const ENROLL_PROMPTS = [
  'Hey Eevee, what is on my calendar for tomorrow?',
  'Order a USB-C cable on Amazon and confirm the total with me.',
  'Thanks Eevee, that is everything I needed for now.',
  'Set a ten minute timer and check if it will rain later.',
] as const;

const EXTRA_MIC_PROMPTS = [
  'Hey Eevee, check my recent emails and summarize anything urgent.',
  'Buy a bag of coffee beans and let me know when it arrives.',
] as const;

const TARGET_SAMPLE_RATE = 16_000;
const RECORD_MAX_MS = 4_500;
const TEST_MAX_MS = 3_000;

function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (Math.abs(inputSampleRate - TARGET_SAMPLE_RATE) < 50) {
    return new Float32Array(input);
  }
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.ceil((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count += 1;
    }
    out[i] = count > 0 ? sum / count : input[start] ?? 0;
  }
  return out;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

interface ActiveCapture {
  stop: () => Float32Array;
}

async function startPcm16kCapture(onLevel: (level: number) => void): Promise<ActiveCapture> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone access is not available.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    video: false,
  });

  const context = new AudioContext();
  if (context.state === 'suspended') {
    await context.resume();
  }
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const silentSink = context.createGain();
  silentSink.gain.value = 0;

  const chunks: Float32Array[] = [];
  let stopped = false;

  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (stopped) return;
    const mono = event.inputBuffer.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < mono.length; i++) {
      const s = mono[i]!;
      sumSq += s * s;
    }
    onLevel(Math.min(1, Math.sqrt(sumSq / mono.length) * 5.5));
    chunks.push(downsampleTo16k(mono, context.sampleRate));
  };

  source.connect(processor);
  processor.connect(silentSink);
  silentSink.connect(context.destination);

  return {
    stop() {
      if (stopped) return concatFloat32(chunks);
      stopped = true;
      processor.onaudioprocess = null;
      try {
        source.disconnect();
        processor.disconnect();
        silentSink.disconnect();
      } catch {
        // ignore
      }
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      void context.close().catch(() => undefined);
      onLevel(0);
      return concatFloat32(chunks);
    },
  };
}

type DialogMode = 'manage' | 'enroll' | 'add-mic';

export function VoiceRecognitionDialog({
  open,
  onOpenChange,
  profile,
  userName,
  onProfileChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: VoiceProfileSummary | null;
  userName: string;
  onProfileChange: (next: VoiceProfileSummary) => void;
}) {
  const desktopBridge = getDesktopWindowBridge();
  const isDesktopApp = Boolean(desktopBridge);
  const speakerBridge = getSpeakerBridge();
  const canEnrollLocally = Boolean(speakerBridge);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const [mode, setMode] = useState<DialogMode>('manage');
  const [engineState, setEngineState] = useState<SpeakerEngineState>({ status: 'loading' });
  const [recording, setRecording] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [stepIndex, setStepIndex] = useState(0);
  const [capturedEmbeddings, setCapturedEmbeddings] = useState<number[][]>([]);
  const [capturedDim, setCapturedDim] = useState(0);
  const [errorText, setErrorText] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [testResult, setTestResult] = useState<{
    matched: boolean;
    similarity: number;
    voicedMs: number;
    label: string;
  } | null>(null);

  const captureRef = useRef<ActiveCapture | null>(null);
  const autoStopTimerRef = useRef<number | null>(null);

  const stopAnyRecording = useCallback(() => {
    if (autoStopTimerRef.current !== null) {
      window.clearTimeout(autoStopTimerRef.current);
      autoStopTimerRef.current = null;
    }
    const active = captureRef.current;
    captureRef.current = null;
    setRecording(false);
    setMicLevel(0);
    return active ? active.stop() : new Float32Array(0);
  }, []);

  useEffect(() => {
    if (!open) {
      stopAnyRecording();
      setErrorText('');
      setTestResult(null);
      setStepIndex(0);
      setCapturedEmbeddings([]);
      setCapturedDim(0);
      setMode('manage');
      return;
    }

    setMode(profile?.enrolled ? 'manage' : 'enroll');
    if (!speakerBridge) return;

    let cancelled = false;
    void speakerBridge.getVoiceProfileStatus?.().then((res) => {
      if (cancelled || !res) return;
      setEngineState(res.engine);
      if (res.profile) {
        onProfileChange(res.profile);
        setMode(res.profile.enrolled ? 'manage' : 'enroll');
      }
    });

    const unsub = speakerBridge.onSpeakerEngineStatus?.((next) => {
      if (!cancelled) setEngineState(next);
    });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [open, profile?.enrolled, speakerBridge, onProfileChange, stopAnyRecording]);

  const prompts = mode === 'add-mic' ? EXTRA_MIC_PROMPTS : ENROLL_PROMPTS;
  const activePrompt = prompts[stepIndex] ?? prompts[0];
  const ownerLabel = profile?.label || userName.trim().split(/\s+/)[0] || 'Owner';

  async function finishEnrollRecording() {
    if (!speakerBridge?.extractSpeakerEmbedding) return;
    const pcm = stopAnyRecording();
    setProcessing(true);
    setErrorText('');
    try {
      const res = await speakerBridge.extractSpeakerEmbedding(pcm);
      if (!res.ok || !res.embedding || !res.dim) {
        setErrorText(res.error || 'Could not capture enough clear speech. Try reading the phrase again.');
        return;
      }

      // Check voice consistency against previously captured samples so noisy clips are caught immediately.
      if (capturedEmbeddings.length > 0) {
        const sims = capturedEmbeddings.map((prev) => speakerCosineSimilarity(res.embedding!, prev));
        const bestSim = Math.max(...sims);
        if (bestSim < 0.42) {
          setErrorText(
            'This sample sounded different from your previous samples (background noise or another voice). Please re-record this phrase.',
          );
          return;
        }
      }

      const nextEmbeddings = [...capturedEmbeddings, res.embedding];
      const dim = capturedDim || res.dim;
      setCapturedEmbeddings(nextEmbeddings);
      setCapturedDim(dim);

      if (nextEmbeddings.length < prompts.length) {
        setStepIndex(nextEmbeddings.length);
        return;
      }

      // All samples collected — persist locally and sync to D1!
      const saved = await speakerBridge.saveVoiceProfile?.({
        label: ownerLabel,
        embeddings: nextEmbeddings,
        dim,
        modelId: res.modelId ?? SPEAKER_EMBEDDING_MODEL_ID,
        requireVoiceAuth: profile?.requireVoiceAuth ?? true,
        append: mode === 'add-mic',
      });
      if (!saved?.ok || !saved.profile) {
        setErrorText(saved?.error || 'Could not save voiceprint.');
        return;
      }
      onProfileChange(saved.profile);
      setCapturedEmbeddings([]);
      setCapturedDim(0);
      setStepIndex(0);
      setMode('manage');
      notify.success(mode === 'add-mic' ? 'Additional mic samples saved' : 'Voice recognition enabled');
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Failed to process voice sample.');
    } finally {
      setProcessing(false);
    }
  }

  async function handleStartEnrollRecord() {
    if (!speakerBridge) return;
    setErrorText('');

    if (engineState.status !== 'ready' && speakerBridge.ensureSpeakerModels) {
      setProcessing(true);
      try {
        const ready = await speakerBridge.ensureSpeakerModels();
        setEngineState(ready);
        if (ready.status !== 'ready') {
          setErrorText(ready.status === 'unavailable' ? ready.detail ?? 'Model unavailable.' : 'Still preparing model…');
          return;
        }
      } finally {
        setProcessing(false);
      }
    }

    try {
      const cap = await startPcm16kCapture(setMicLevel);
      captureRef.current = cap;
      setRecording(true);
      autoStopTimerRef.current = window.setTimeout(() => {
        void finishEnrollRecording();
      }, RECORD_MAX_MS);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not open microphone.');
    }
  }

  async function finishTestRecording() {
    if (!speakerBridge?.testVoiceProfile) return;
    const pcm = stopAnyRecording();
    setProcessing(true);
    setErrorText('');
    try {
      const res = await speakerBridge.testVoiceProfile(pcm);
      if (!res.ok) {
        setErrorText(res.error || 'Could not test voice clip.');
        return;
      }
      setTestResult({
        matched: res.matched,
        similarity: res.similarity,
        voicedMs: res.voicedMs,
        label: res.label,
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Voice test failed.');
    } finally {
      setProcessing(false);
    }
  }

  async function handleStartTestVoice() {
    if (!speakerBridge) return;
    setErrorText('');
    setTestResult(null);
    try {
      const cap = await startPcm16kCapture(setMicLevel);
      captureRef.current = cap;
      setRecording(true);
      autoStopTimerRef.current = window.setTimeout(() => {
        void finishTestRecording();
      }, TEST_MAX_MS);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not open microphone.');
    }
  }

  async function handleToggleRequireVoiceAuth(next: boolean) {
    setBusyAction(true);
    setErrorText('');
    try {
      if (speakerBridge?.setVoiceAuthRequired) {
        const res = await speakerBridge.setVoiceAuthRequired(next);
        if (res.profile) onProfileChange(res.profile);
      } else {
        const res = await api<{ summary: VoiceProfileSummary }>('/v1/voice-profile/settings', {
          method: 'PATCH',
          body: JSON.stringify({ requireVoiceAuth: next }),
        });
        if (res.summary) onProfileChange(res.summary);
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not update setting.');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleRemoveKnownSpeaker(speakerId: string) {
    setBusyAction(true);
    setErrorText('');
    try {
      if (speakerBridge?.removeKnownSpeaker) {
        const res = await speakerBridge.removeKnownSpeaker(speakerId);
        if (res.profile) onProfileChange(res.profile);
      } else {
        const res = await api<{ summary: VoiceProfileSummary }>(
          `/v1/voice-profile/speakers/${encodeURIComponent(speakerId)}`,
          { method: 'DELETE' },
        );
        if (res.summary) onProfileChange(res.summary);
      }
      notify.success('Learned voice removed');
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not remove learned voice.');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleClearVoiceprint() {
    setBusyAction(true);
    setErrorText('');
    try {
      if (speakerBridge?.clearVoiceProfile) {
        await speakerBridge.clearVoiceProfile();
      } else {
        await api('/v1/voice-profile', { method: 'DELETE' });
      }
      onProfileChange({
        enrolled: false,
        label: '',
        modelId: SPEAKER_EMBEDDING_MODEL_ID,
        sampleCount: 0,
        requireVoiceAuth: true,
        knownSpeakers: [],
        updatedAt: null,
      });
      setTestResult(null);
      setMode('enroll');
      notify.success('Voiceprint removed');
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Could not remove voiceprint.');
    } finally {
      setBusyAction(false);
    }
  }

  const isEnrolling = mode === 'enroll' || mode === 'add-mic';

  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Voice recognition"
      description="Recognize your voice on calls, step back when two people talk to each other, and require your voice for purchases and private actions."
      maxWidth={420}
    >
      <div className="flex flex-col gap-3">
        {engineState.status === 'downloading' ? (
          <div className="rounded-[10px] bg-[var(--input-bg)] px-3 py-2.5 text-[12px] text-[var(--muted)]">
            <div className="flex items-center justify-between gap-2">
              <span>{engineState.detail ?? 'Downloading offline voice model…'}</span>
              {engineState.percent !== null && engineState.percent !== undefined ? (
                <span className="tabular-nums text-[var(--text)]">{engineState.percent}%</span>
              ) : null}
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--card-border)]">
              <div
                className="h-full rounded-full bg-[var(--text)] transition-[width] duration-200"
                style={{ width: `${engineState.percent ?? 15}%` }}
              />
            </div>
          </div>
        ) : null}

        {isEnrolling ? (
          canEnrollLocally ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between text-[12px] text-[var(--muted)]">
                <span>
                  {mode === 'add-mic' ? 'Additional mic sample' : 'Sample'} {stepIndex + 1} of {prompts.length}
                </span>
                <div className="flex items-center gap-1.5">
                  {prompts.map((_, i) => (
                    <span
                      key={i}
                      className={`h-1.5 w-5 rounded-full transition-colors ${
                        i < capturedEmbeddings.length
                          ? 'bg-[var(--ok)]'
                          : i === stepIndex
                            ? 'bg-[var(--text)]'
                            : 'bg-[var(--card-border)]'
                      }`}
                    />
                  ))}
                </div>
              </div>

              <div className="rounded-[11px] bg-[var(--input-bg)] px-3.5 py-3.5 text-center">
                <p className="m-0 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">
                  Read aloud naturally
                </p>
                <p className="mt-1.5 mb-0 text-[14px] font-medium leading-snug text-[var(--text)]">
                  “{activePrompt}”
                </p>
                <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--card-border)]">
                  <div
                    className="h-full rounded-full bg-[var(--ok)] transition-[width] duration-75"
                    style={{ width: `${Math.round(micLevel * 100)}%` }}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                {profile?.enrolled ? (
                  <Button
                    disabled={processing}
                    onClick={() => {
                      stopAnyRecording();
                      setCapturedEmbeddings([]);
                      setStepIndex(0);
                      setErrorText('');
                      setMode('manage');
                    }}
                  >
                    Back
                  </Button>
                ) : (
                  <span className="text-[11.5px] text-[var(--muted)]">Processed 100% locally · ~5 KB vector</span>
                )}

                {recording ? (
                  <Button variant="primary" onClick={() => void finishEnrollRecording()}>
                    Stop & save phrase
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    disabled={processing}
                    onClick={() => void handleStartEnrollRecord()}
                  >
                    {processing ? 'Analyzing…' : 'Record phrase'}
                  </Button>
                )}
              </div>
            </div>
          ) : isDesktopApp ? (
            <div className="flex flex-col gap-3">
              <div className="rounded-[10px] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--muted)]">
                Update <span className="text-[var(--text)] font-medium">Eevee Desktop</span> to enroll your voiceprint offline. This installed desktop build does not include the local speaker recognition engine yet.
              </div>
              {desktopBridge?.checkForUpdates ? (
                <div className="flex items-center justify-end">
                  <Button
                    variant="primary"
                    disabled={checkingUpdate}
                    onClick={async () => {
                      setCheckingUpdate(true);
                      setErrorText('');
                      try {
                        const res = await desktopBridge.checkForUpdates?.();
                        if (res && typeof res === 'object' && res.phase === 'up-to-date') {
                          notify.info('No newer desktop release published yet');
                        } else {
                          notify.info('Checking for Eevee Desktop updates…');
                        }
                      } catch (err) {
                        setErrorText(err instanceof Error ? err.message : 'Could not check for updates.');
                      } finally {
                        setCheckingUpdate(false);
                      }
                    }}
                  >
                    {checkingUpdate ? 'Checking…' : 'Check for updates'}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="rounded-[10px] bg-[var(--input-bg)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--muted)]">
              Open <span className="text-[var(--text)] font-medium">Eevee Desktop</span> to enroll your voiceprint offline. Once enrolled, your voiceprint syncs automatically across devices.
            </div>
          )
        ) : (
          <div className="flex flex-col gap-3">
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[54px] px-3">
                <div className="flex flex-col gap-0.5 min-w-0">
                  <div className="flex items-center gap-[7px]">
                    <span className="text-[13.5px] text-[var(--text)] truncate">
                      {profile?.label || ownerLabel}
                    </span>
                    <StatusDot tone="connected" title="Voiceprint active" />
                  </div>
                  <span className="text-[12px] text-[var(--muted)]">
                    {profile?.sampleCount ?? 0} voice sample{profile?.sampleCount === 1 ? '' : 's'} enrolled
                  </span>
                </div>
                {canEnrollLocally ? (
                  recording ? (
                    <Button variant="primary" onClick={() => void finishTestRecording()}>
                      Stop test
                    </Button>
                  ) : (
                    <Button disabled={processing || busyAction} onClick={() => void handleStartTestVoice()}>
                      {processing ? 'Checking…' : 'Test voice'}
                    </Button>
                  )
                ) : null}
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 min-h-[54px] px-3 py-2">
                <div className="flex flex-col gap-0.5 min-w-0 pr-2">
                  <span className="text-[13.5px] text-[var(--text)]">Protect sensitive actions</span>
                  <span className="text-[12px] text-[var(--muted)] leading-snug">
                    Require your verified voice for purchases, delegated tasks, and private email/calendar/memory tools.
                  </span>
                </div>
                <ToggleSwitch
                  checked={profile?.requireVoiceAuth !== false}
                  disabled={busyAction}
                  ariaLabel="Protect sensitive actions"
                  onChange={(next) => void handleToggleRequireVoiceAuth(next)}
                />
              </div>
              {profile?.knownSpeakers && profile.knownSpeakers.length > 0 ? (
                <>
                  <RowDivider />
                  <div className="flex flex-col gap-1.5 px-3 py-2.5">
                    <span className="text-[12px] text-[var(--muted)]">
                      Learned voices (non-owner · recognized by name)
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {profile.knownSpeakers.map((s) => (
                        <span
                          key={s.id}
                          className="inline-flex items-center gap-1.5 h-6 pl-2.5 pr-1.5 rounded-full bg-[var(--input-bg)] text-[12px] text-[var(--text)]"
                        >
                          <span>{s.label}</span>
                          <button
                            type="button"
                            disabled={busyAction}
                            aria-label={`Remove ${s.label}`}
                            onClick={() => void handleRemoveKnownSpeaker(s.id)}
                            className="inline-flex items-center justify-center w-4 h-4 rounded-full border-0 bg-transparent text-[var(--muted)] hover:text-[var(--err)] cursor-pointer p-0"
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                </>
              ) : null}
            </SettingsCard>

            {recording ? (
              <div className="rounded-[10px] bg-[var(--input-bg)] px-3 py-2.5 text-[12px] text-[var(--muted)]">
                <span>Speak a quick sentence to test verification…</span>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--card-border)]">
                  <div
                    className="h-full rounded-full bg-[var(--ok)] transition-[width] duration-75"
                    style={{ width: `${Math.round(micLevel * 100)}%` }}
                  />
                </div>
              </div>
            ) : null}

            {testResult ? (
              <div className="flex items-center justify-between gap-2 rounded-[10px] bg-[var(--input-bg)] px-3 py-2 text-[12.5px]">
                <span className="inline-flex items-center gap-1.5 text-[var(--text)]">
                  {testResult.matched ? <CheckIcon className="text-[var(--ok)]" /> : null}
                  {testResult.matched
                    ? `Verified as ${testResult.label}`
                    : `Did not match ${testResult.label}`}
                </span>
                <span className="tabular-nums text-[var(--muted)]">
                  {Math.round(testResult.similarity * 100)}% · {(testResult.voicedMs / 1000).toFixed(1)}s
                </span>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-0.5">
              {canEnrollLocally ? (
                <div className="flex items-center gap-2">
                  <Button
                    disabled={processing || busyAction || recording}
                    onClick={() => {
                      setCapturedEmbeddings([]);
                      setCapturedDim(0);
                      setStepIndex(0);
                      setErrorText('');
                      setTestResult(null);
                      setMode('add-mic');
                    }}
                  >
                    Add another mic
                  </Button>
                  <Button
                    disabled={processing || busyAction || recording}
                    onClick={() => {
                      setCapturedEmbeddings([]);
                      setCapturedDim(0);
                      setStepIndex(0);
                      setErrorText('');
                      setTestResult(null);
                      setMode('enroll');
                    }}
                  >
                    Re-enroll
                  </Button>
                </div>
              ) : (
                <span className="text-[11.5px] text-[var(--muted)]">
                  {isDesktopApp ? 'Update Eevee Desktop to re-enroll' : 'Enroll or update in Eevee Desktop'}
                </span>
              )}

              <Button
                variant="danger"
                disabled={processing || busyAction || recording}
                onClick={() => void handleClearVoiceprint()}
              >
                <TrashIcon />
                Remove
              </Button>
            </div>
          </div>
        )}

        {errorText ? (
          <p className="m-0 text-[12px] leading-snug text-[var(--err)]">{errorText}</p>
        ) : null}
      </div>
    </SettingsDialog>
  );
}
