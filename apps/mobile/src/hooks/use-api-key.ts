import { api, errorMessage } from '@/api/client';
import { useSettings } from '@/providers/settings';
import { useToast } from '@/providers/toast';
import { confirmDestructive, promptForValue } from '@/utils/prompt';

export type ApiKeyName = 'OPENAI_API_KEY' | 'GEMINI_API_KEY';
const LABEL: Record<ApiKeyName, string> = { OPENAI_API_KEY: 'OpenAI API key', GEMINI_API_KEY: 'Gemini API key' };

/** Row props for a saved API key. Tapping adds or replaces it, holding removes it. */
export function useApiKeyRow(name: ApiKeyName) {
  const toast = useToast();
  const { overview, refresh } = useSettings();
  const saved = Boolean(overview?.secrets.some((s) => s.name === name));

  const remove = async () => {
    try {
      await api(`/v1/secrets/${name}`, { method: 'DELETE' });
      await refresh();
    } catch (err) {
      toast.error('Could not remove the key', errorMessage(err));
    }
  };

  return {
    title: LABEL[name],
    subtitle: saved ? 'Saved · Hold to remove' : 'Not set',
    tone: saved ? ('ok' as const) : ('idle' as const),
    onPress: () =>
      promptForValue({
        title: LABEL[name],
        message: saved ? 'Paste a new key to replace the saved one.' : 'It is encrypted and only Eevee can use it.',
        secret: true,
        onSubmit: async (value) => {
          await api('/v1/secrets', { method: 'PUT', body: { name, value } });
          await refresh();
          toast.success(`${LABEL[name]} saved`);
        },
      }),
    ...(saved
      ? {
          onLongPress: () =>
            confirmDestructive(`Remove ${LABEL[name]}?`, 'Anything using it stops working.', 'Remove', () => void remove()),
        }
      : {}),
  };
}
