type OrbPhase = 'hidden' | 'connecting' | 'live' | 'muted';

function bootCallButton(): void {
  const btn = document.getElementById('call-btn') as HTMLButtonElement | null;
  if (btn === null) return;

  const params = new URLSearchParams(window.location.search);
  const action: 'mute' | 'end' = params.get('action') === 'end' ? 'end' : 'mute';
  const nativeGlass = params.get('nativeGlass') === '1';

  if (!nativeGlass) {
    document.body.classList.add('fallback-glass');
  }

  btn.dataset.action = action;

  let visible = false;
  let phase: OrbPhase = 'hidden';

  const sync = (): void => {
    btn.dataset.visible = visible ? 'true' : 'false';
    if (action === 'mute') {
      const isMuted = phase === 'muted';
      const canMute = phase === 'live' || phase === 'muted';
      btn.disabled = !canMute;
      btn.setAttribute('aria-pressed', isMuted ? 'true' : 'false');
      const label = isMuted ? 'Unmute microphone' : 'Mute microphone';
      btn.setAttribute('aria-label', label);
      btn.title = label;
    } else {
      btn.disabled = !visible;
      btn.setAttribute('aria-label', 'End Call Mode');
      btn.title = 'End Call Mode';
    }
  };

  sync();

  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    if (action === 'mute') {
      window.granola?.toggleMute();
    } else {
      window.granola?.endCall();
    }
  });

  window.granola?.onOrbUpdate((payload) => {
    visible = payload.visible;
    phase = payload.phase;
    sync();
  });
}

bootCallButton();
