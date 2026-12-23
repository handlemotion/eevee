import { Alert, type KeyboardTypeOptions } from 'react-native';
import { errorMessage } from '@/api/client';

interface PromptOptions {
  title: string;
  message?: string;
  submit?: string;
  initial?: string;
  secret?: boolean;
  keyboardType?: KeyboardTypeOptions;
  onSubmit(value: string): Promise<void>;
}

/** Asks for one value in a system prompt. If saving fails it asks again, keeping what was typed. */
export function promptForValue(options: PromptOptions, error?: string) {
  Alert.prompt(
    options.title,
    error ?? options.message,
    [
      { text: 'Cancel', style: 'cancel' },
      {
        text: options.submit ?? 'Save',
        isPreferred: true,
        onPress: (input?: string) => {
          const value = input?.trim() ?? '';
          if (!value) return;
          options.onSubmit(value).catch((err: unknown) => {
            promptForValue({ ...options, initial: value }, errorMessage(err));
          });
        },
      },
    ],
    options.secret ? 'secure-text' : 'plain-text',
    options.initial,
    options.keyboardType,
  );
}

/** Asks before something that cannot be undone. */
export function confirmDestructive(title: string, message: string, action: string, onConfirm: () => void) {
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: action, style: 'destructive', onPress: onConfirm },
  ]);
}
