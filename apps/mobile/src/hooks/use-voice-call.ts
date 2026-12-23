import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '@/api/client';
import { useToast } from '@/providers/toast';
import { startVoiceCall, type CallHandle, type CallPhase, type CallRecord } from '@/utils/voice-call';

export function useVoiceCall(opts: { idleTimeoutMs?: number; onRecord(record: CallRecord): void }) {
  const toast = useToast();
  const [phase, setPhase] = useState<CallPhase>('idle');
  const [muted, setMuted] = useState(false);
  const handle = useRef<CallHandle | null>(null);
  /** Set when the person hangs up while the call is still connecting. */
  const cancelled = useRef(false);
  const { idleTimeoutMs, onRecord } = opts;

  const start = useCallback(async () => {
    setPhase('connecting');
    setMuted(false);
    cancelled.current = false;
    try {
      const call = await startVoiceCall({
        ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
        onLive: () => setPhase('live'),
        onError: (message) => toast.error('Voice call error', message),
        onEnded: (record) => {
          handle.current = null;
          setPhase('idle');
          setMuted(false);
          if (record) onRecord(record);
        },
      });
      handle.current = call;
      if (cancelled.current) call.end();
    } catch (err) {
      setPhase('idle');
      if (!cancelled.current) toast.error('Could not start the call', errorMessage(err));
    }
  }, [idleTimeoutMs, onRecord, toast]);

  const end = useCallback(() => {
    cancelled.current = true;
    if (handle.current) handle.current.end();
    else setPhase('idle');
  }, []);

  const toggleMute = useCallback(() => {
    const next = !muted;
    handle.current?.setMuted(next);
    setMuted(next);
  }, [muted]);

  useEffect(() => () => handle.current?.end(), []);

  return { phase, muted, active: phase !== 'idle', start, end, toggleMute };
}
