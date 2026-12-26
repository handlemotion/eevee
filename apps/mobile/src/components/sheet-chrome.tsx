import { isLiquidGlassAvailable } from 'expo-glass-effect';
import { StyleSheet, Text, View } from 'react-native';
import { CrossIcon } from '@/components/icons';
import { PressableScale } from '@/components/pressable-scale';
import { fonts, useTheme } from '@/theme';

const CLOSE_SIZE = 34;
const sheetCornerRadius = isLiquidGlassAvailable() ? undefined : 32;

/**
 * Native iOS `formSheet` (`UISheetPresentationController`) screen options,
 * matching handlemotion/dorks's native drawer presentation.
 */
export function sheetOptions(backgroundColor: string, detents: number[]) {
  return {
    presentation: 'formSheet',
    sheetAllowedDetents: detents,
    sheetGrabberVisible: true,
    sheetExpandsWhenScrolledToEdge: true,
    ...(sheetCornerRadius !== undefined ? { sheetCornerRadius } : {}),
    contentStyle: { backgroundColor },
  } as const;
}

/**
 * Unified top bar rendered INSIDE the root ScrollView of every native `formSheet` (below the system grabber).
 * Keeping it inside the root ScrollView lets react-native-screens coerce the ScrollView to the exact sheet frame
 * without ever colliding with or overlapping the header on iOS 26.
 */
export function SheetHeader({
  title,
  titleColor,
  onClose,
  closeLabel = 'Close',
}: {
  title: string;
  titleColor?: string;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const { colors, scheme } = useTheme();
  const dark = scheme === 'dark';
  return (
    <View style={s.header}>
      <View style={s.spacer} />
      <Text numberOfLines={1} accessibilityRole="header" style={[s.title, { color: titleColor ?? colors.ink }]}>
        {title}
      </Text>
      {onClose ? (
        <PressableScale
          onPress={onClose}
          hitSlop={10}
          accessibilityLabel={closeLabel}
          style={[
            s.closeBtn,
            {
              backgroundColor: dark ? colors.surfaceElevated : colors.cardBg,
              borderColor: colors.cardBorder,
            },
          ]}
        >
          <CrossIcon size={16} color={colors.text} />
        </PressableScale>
      ) : (
        <View style={s.spacer} />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 22,
    paddingBottom: 14,
    gap: 10,
  },
  spacer: { width: CLOSE_SIZE, height: CLOSE_SIZE },
  title: {
    flex: 1,
    fontFamily: fonts.medium,
    fontSize: 17,
    lineHeight: 22,
    textAlign: 'center',
    letterSpacing: -0.2,
  },
  closeBtn: {
    width: CLOSE_SIZE,
    height: CLOSE_SIZE,
    borderRadius: CLOSE_SIZE / 2,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
