import * as Haptics from 'expo-haptics';
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated, { Easing, FadeInUp, FadeOutUp, ReduceMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fonts, useTheme } from '@/theme';

interface Toast {
  id: number;
  tone: 'success' | 'error';
  title: string;
  detail?: string;
}

interface ToastApi {
  success(title: string, detail?: string): void;
  error(title: string, detail?: string): void;
}

const ToastContext = createContext<ToastApi | null>(null);
const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);

export function useToast(): ToastApi {
  const toast = use(ToastContext);
  if (!toast) throw new Error('useToast needs ToastProvider');
  return toast;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);

  const value = useMemo<ToastApi>(() => {
    const show = (tone: Toast['tone'], title: string, detail?: string) => {
      setToast({ id: Date.now(), tone, title, ...(detail && detail !== title ? { detail } : {}) });
      void Haptics.notificationAsync(
        tone === 'success' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
      );
    };
    return {
      success: (title, detail) => show('success', title, detail),
      error: (title, detail) => show('error', title, detail),
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.tone === 'error' ? 6_000 : 3_000);
    return () => clearTimeout(timer);
  }, [toast]);

  return (
    <ToastContext value={value}>
      {children}
      {toast ? <ToastView key={toast.id} toast={toast} onDismiss={() => setToast(null)} /> : null}
    </ToastContext>
  );
}

function ToastView({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Animated.View
      entering={FadeInUp.duration(220).easing(EASE_OUT).reduceMotion(ReduceMotion.System)}
      exiting={FadeOutUp.duration(160).easing(EASE_OUT).reduceMotion(ReduceMotion.System)}
      pointerEvents="box-none"
      style={{ position: 'absolute', top: insets.top + 6, left: 16, right: 16, alignItems: 'center' }}
    >
      <Pressable
        onPress={onDismiss}
        accessibilityRole="alert"
        accessibilityHint="Dismisses this message"
        style={{
          maxWidth: 440,
          flexDirection: 'row',
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderRadius: 16,
          borderCurve: 'continuous',
          borderWidth: 1,
          borderColor: colors.cardBorder,
          backgroundColor: colors.surfaceElevated,
          boxShadow: scheme === 'dark' ? '0 4px 16px rgba(0,0,0,0.22)' : '0 3px 14px rgba(0,0,0,0.055)',
        }}
      >
        <View
          style={{
            width: 7,
            height: 7,
            marginTop: 6,
            borderRadius: 4,
            backgroundColor: toast.tone === 'success' ? colors.ok : colors.err,
          }}
        />
        <View style={{ flexShrink: 1, gap: 1 }}>
          <Text style={{ fontFamily: fonts.medium, fontSize: 14, lineHeight: 19, color: colors.ink }}>{toast.title}</Text>
          {toast.detail ? (
            <Text numberOfLines={3} style={{ fontFamily: fonts.regular, fontSize: 13, lineHeight: 18, color: colors.muted }}>
              {toast.detail}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </Animated.View>
  );
}
