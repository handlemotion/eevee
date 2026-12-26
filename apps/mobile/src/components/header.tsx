import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import { GlassSurface } from './glass';
import { ChevronRightIcon } from './icons';
import { Txt } from './kit';
import { PressableScale } from './pressable-scale';

/** Every control in a header is this size: the call button, the avatar and the back buttons. */
export const HEADER_BUTTON = 44;
/** Header height below the status bar. */
export const HEADER = 60;

export function HeaderButton({
  label,
  background,
  disabled,
  onPress,
  children,
}: {
  label: string;
  background?: string;
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const circle = {
    width: HEADER_BUTTON,
    height: HEADER_BUTTON,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    borderRadius: HEADER_BUTTON / 2,
  };
  return (
    <PressableScale onPress={onPress} disabled={disabled} hitSlop={8} accessibilityLabel={label} style={[circle, { opacity: disabled ? 0.5 : 1 }]}>
      <GlassSurface interactive tintColor={background} fallbackBg={background ?? colors.sendDisabledBg} style={circle}>
        {children}
      </GlassSurface>
    </PressableScale>
  );
}

/** Title bar of every settings page. */
export function PageHeader({ title, backLabel = 'Back', onBack }: { title: string; backLabel?: string; onBack: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ paddingTop: insets.top, backgroundColor: colors.bg }}>
      <View style={{ height: HEADER, justifyContent: 'center', paddingHorizontal: 14 + HEADER_BUTTON + 10 }}>
        <Txt size={16} weight="medium" color="ink" numberOfLines={1} accessibilityRole="header" style={{ textAlign: 'center' }}>
          {title}
        </Txt>
        <View style={{ position: 'absolute', left: 14 }}>
          <HeaderButton label={backLabel} onPress={onBack}>
            <View style={{ transform: [{ rotate: '180deg' }] }}>
              <ChevronRightIcon size={30} color={colors.text} />
            </View>
          </HeaderButton>
        </View>
      </View>
    </View>
  );
}
