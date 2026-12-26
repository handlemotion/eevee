import { CHAT_CARD_PHONE_MAX_WIDTH, MESSAGE_BUBBLE } from '@eevee/shared';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { CheckIcon } from '@/components/icons';
import { Txt } from '@/components/kit';
import { SmoothHeight } from '@/components/smooth-height';
import { useTheme } from '@/theme';

/** Space around a card's content. A footer that reaches the edges undoes it with negative margins. */
export const CHAT_CARD_PADDING = 16;

/**
 * The card Eevee uses in the chat when it needs something: a header row, then an optional body.
 * Resizes smoothly as the body comes and goes.
 */
export function ChatCard({
  badge,
  title,
  subtitle,
  wrapSubtitle = false,
  trailing,
  children,
}: {
  badge?: ReactNode;
  title: string;
  subtitle?: string;
  /** Only for instructions the user must read in full. Card text otherwise stays on one line. */
  wrapSubtitle?: boolean;
  trailing?: ReactNode;
  children?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <SmoothHeight
      style={{
        width: '100%',
        maxWidth: CHAT_CARD_PHONE_MAX_WIDTH,
        borderRadius: MESSAGE_BUBBLE.borderRadius,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.cardBg,
      }}
    >
      <View style={{ gap: 16, padding: CHAT_CARD_PADDING }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {badge}
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Txt size={15} weight="medium" color="ink" numberOfLines={1}>
              {title}
            </Txt>
            {subtitle ? (
              <Txt size={13} color="muted" numberOfLines={wrapSubtitle ? undefined : 1}>
                {subtitle}
              </Txt>
            ) : null}
          </View>
          {trailing}
        </View>
        {children}
      </View>
    </SmoothHeight>
  );
}

export function StatusPill({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: 'neutral' | 'ok' | 'warn' | 'err';
}) {
  const { colors, scheme } = useTheme();
  const isOk = tone === 'ok';
  const isWarn = tone === 'warn';
  const isErr = tone === 'err';
  const bg = isOk
    ? colors.ok
    : isWarn
      ? 'rgba(255, 159, 10, 0.16)'
      : isErr
        ? 'rgba(255, 69, 58, 0.14)'
        : colors.btnBg;
  const textColor = isOk
    ? '#ffffff'
    : isWarn
      ? scheme === 'dark'
        ? '#ffb340'
        : '#c97a00'
      : isErr
        ? colors.err
        : undefined;
  return (
    <View
      style={{
        height: 30,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        paddingLeft: isOk ? 10 : 12,
        paddingRight: 12,
        borderRadius: 15,
        backgroundColor: bg,
      }}
    >
      {isOk ? <CheckIcon size={14} color="#ffffff" /> : null}
      <Txt
        size={13}
        weight={isOk || isWarn || isErr ? 'medium' : 'regular'}
        style={textColor ? { color: textColor } : undefined}
        color={textColor ? undefined : 'muted'}
      >
        {label}
      </Txt>
    </View>
  );
}
