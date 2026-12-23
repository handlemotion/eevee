import type { ReactNode } from 'react';
import { View } from 'react-native';
import { CheckIcon } from '@/components/icons';
import { Txt } from '@/components/kit';
import { SmoothHeight } from '@/components/smooth-height';
import { useTheme } from '@/theme';

/**
 * The card Eevee uses in the chat when it needs something: a header row, then an optional body.
 * Resizes smoothly as the body comes and goes.
 */
export function ChatCard({
  badge,
  title,
  subtitle,
  trailing,
  children,
}: {
  badge?: ReactNode;
  title: string;
  subtitle?: string;
  trailing?: ReactNode;
  children?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <SmoothHeight
      style={{
        width: '82%',
        maxWidth: 380,
        borderRadius: 16,
        borderCurve: 'continuous',
        borderWidth: 1,
        borderColor: colors.cardBorder,
        backgroundColor: colors.bg,
      }}
    >
      <View style={{ gap: 14, paddingHorizontal: 16, paddingVertical: 14 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {badge}
          <View style={{ flex: 1, gap: 2 }}>
            <Txt size={15} weight="medium" color="ink" numberOfLines={2}>
              {title}
            </Txt>
            {subtitle ? (
              <Txt size={13} color="muted">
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

export function StatusPill({ label, tone = 'neutral' }: { label: string; tone?: 'neutral' | 'ok' }) {
  const { colors } = useTheme();
  const isOk = tone === 'ok';
  return (
    <View
      style={{
        height: 28,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        paddingLeft: isOk ? 10 : 12,
        paddingRight: 12,
        borderRadius: 14,
        backgroundColor: isOk ? colors.ok : colors.btnBg,
      }}
    >
      {isOk ? <CheckIcon size={14} color="#ffffff" /> : null}
      <Txt size={13} weight={isOk ? 'medium' : 'regular'} style={isOk ? { color: '#ffffff' } : undefined} color={isOk ? undefined : 'muted'}>
        {label}
      </Txt>
    </View>
  );
}
