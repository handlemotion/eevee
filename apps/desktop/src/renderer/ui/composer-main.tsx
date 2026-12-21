import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChatAttachment } from '../../chat/types';
import { ComposerCard } from '../../../../server/src/client/components/ComposerCard';
import './theme.css';

function ComposerApp() {
  const bridge = window.granola;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
    }
    if (!bridge) {
      document.documentElement.classList.add('is-preview');
      if (params.get('filled') === '1') {
        setValue('Did my deploy finish?');
      }
      return;
    }
    const offFocus = bridge.onComposerFocus(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => offFocus();
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !shellRef.current) return;
    const obs = new ResizeObserver(() => {
      const h = Math.ceil(shellRef.current?.getBoundingClientRect().height ?? 74);
      bridge.resizeComposerWindow(h);
    });
    obs.observe(shellRef.current);
    return () => obs.disconnect();
  }, [bridge]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        bridge?.hideComposerWindow();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bridge]);

  const handleSubmit = async () => {
    const payload = {
      text: value.trim(),
      mode: 'chat' as const,
      thinking: 'auto' as const,
      attachments: [...attachments],
      fromComposer: true,
    };
    setValue('');
    setAttachments([]);
    await bridge?.sendChatPrompt(payload);
  };

  const handlePickImages = async () => {
    if (!bridge) return;
    const picked = await bridge.pickImageAttachments();
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked].slice(0, 6));
    }
    inputRef.current?.focus();
  };

  return (
    <div
      ref={shellRef}
      className={`p-3 ${
        bridge ? '' : 'mx-auto flex min-h-screen w-full max-w-[440px] flex-col justify-end p-4'
      }`}
    >
      <ComposerCard
        inputRef={inputRef}
        value={value}
        onChange={setValue}
        attachments={attachments}
        onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
        onPickImages={() => void handlePickImages()}
        onPasteImage={(att) => setAttachments((prev) => [...prev, att].slice(0, 6))}
        onSubmit={() => void handleSubmit()}
        onFallbackVoice={() => bridge?.toggleTalk()}
        onEscape={() => bridge?.hideComposerWindow()}
      />
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<ComposerApp />);
}
