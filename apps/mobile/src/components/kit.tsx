import { Host, Picker, Switch } from '@expo/ui';
import { Image } from 'expo-image';
import { Children, Fragment, isValidElement, useState, type ComponentRef, type ReactElement, type ReactNode, type Ref } from 'react';
import {
  ActivityIndicator,
  Pressable,
  Text,
  TextInput,
  View,
  type RefreshControlProps,
  type TextInputProps,
  type TextProps,
  type TextStyle,
} from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import Animated from 'react-native-reanimated';
import { faviconPath } from '@eevee/shared';
import { API_URL } from '@/api/client';
import type { SessionUser } from '@/api/types';
import { fonts, useTheme, type Colors } from '@/theme';
import type { Tone } from '@/utils/tasks';
import { ChevronRightIcon, EyeIcon, EyeOffIcon } from './icons';
import { PressableScale } from './pressable-scale';
import { PullRefreshIndicator, usePullToRefresh } from './pull-to-refresh';

/** The native version of the web client's SettingsKit. */

interface TxtProps extends TextProps {
  size?: number;
  weight?: 'regular' | 'medium' | 'semibold' | 'mono';
  color?: keyof Colors;
}

export function Txt({ size = 15, weight = 'regular', color = 'text', style, ...props }: TxtProps) {
  const { colors } = useTheme();
  return (
    <Text
      {...props}
      style={[
        { fontFamily: fonts[weight], fontSize: size, lineHeight: Math.round(size * 1.38), color: colors[color] },
        style,
      ]}
    />
  );
}

/** Scrolling body of a settings page. Pass `onRefresh` for Eevee's on-brand pull-to-refresh. */
export function Page({
  children,
  refreshControl,
  onRefresh,
}: {
  children: ReactNode;
  refreshControl?: ReactElement<RefreshControlProps>;
  onRefresh?: () => Promise<void> | void;
}) {
  const { colors } = useTheme();
  const pull = usePullToRefresh({ onRefresh, enabled: Boolean(onRefresh) && !refreshControl });
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {onRefresh && !refreshControl ? <PullRefreshIndicator state={pull.indicator} topOffset={-14} /> : null}
      <Animated.View style={[{ flex: 1 }, pull.contentStyle]}>
        <KeyboardAwareScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          alwaysBounceVertical={Boolean(onRefresh)}
          bottomOffset={24}
          refreshControl={refreshControl}
          onScroll={onRefresh && !refreshControl ? pull.scrollHandler : undefined}
          scrollEventThrottle={16}
          style={{ flex: 1, backgroundColor: 'transparent' }}
          contentContainerStyle={{ gap: 24, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 40 }}
        >
          {children}
        </KeyboardAwareScrollView>
      </Animated.View>
    </View>
  );
}

export function Section({ title, action, footer, children }: { title?: string; action?: ReactNode; footer?: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      {title || action ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 4 }}>
          <Txt size={14} color="muted" accessibilityRole="header">
            {title}
          </Txt>
          {action}
        </View>
      ) : null}
      <Card>{children}</Card>
      {footer ? (
        <Txt size={13} color="muted" style={{ paddingHorizontal: 4 }}>
          {footer}
        </Txt>
      ) : null}
    </View>
  );
}

/** Rounded card that puts a hairline between its rows. */
export function Card({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const rows = Children.toArray(children).filter((child) => isValidElement(child));
  return (
    <View
      style={{
        overflow: 'hidden',
        borderRadius: 14,
        borderCurve: 'continuous',
        borderWidth: 0.75,
        borderColor: colors.cardBorder,
        backgroundColor: colors.cardBg,
      }}
    >
      {rows.map((row, index) => (
        <Fragment key={isValidElement(row) && row.key !== null ? row.key : index}>
          {index > 0 ? <RowDivider /> : null}
          {row}
        </Fragment>
      ))}
    </View>
  );
}

export function RowDivider() {
  const { colors } = useTheme();
  return <View style={{ height: 1, backgroundColor: colors.rowDivider }} />;
}

export function IconBadge({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        borderRadius: 9,
        borderCurve: 'continuous',
        backgroundColor: colors.iconBg,
      }}
    >
      {children}
    </View>
  );
}

export function StatusDot({ tone }: { tone: Tone }) {
  const { colors } = useTheme();
  const color = tone === 'ok' ? colors.ok : tone === 'warn' ? colors.warn : tone === 'err' ? colors.err : colors.tertiary;
  return <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />;
}

interface RowProps {
  title: string;
  subtitle?: string;
  subtitleColor?: keyof Colors;
  icon?: ReactNode;
  tone?: Tone;
  /** Spoken in place of the colored dot, e.g. "Connected". */
  toneLabel?: string;
  /** Muted text at the end of the row. */
  value?: string;
  trailing?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
  danger?: boolean;
  /** Rows that act in place, rather than open a page, hide the chevron. */
  chevron?: boolean;
}

export function Row({
  title,
  subtitle,
  subtitleColor = 'muted',
  icon,
  tone,
  toneLabel,
  value,
  trailing,
  onPress,
  onLongPress,
  danger,
  chevron = Boolean(onPress),
}: RowProps) {
  const { colors } = useTheme();
  const label = [title, toneLabel, subtitle, value].filter(Boolean).join(', ');
  const body = (
    <>
      {icon ? <IconBadge>{icon}</IconBadge> : null}
      <View style={{ flex: 1, gap: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          <Txt numberOfLines={1} color={danger ? 'err' : 'text'} style={{ flexShrink: 1 }}>
            {title}
          </Txt>
          {tone ? <StatusDot tone={tone} /> : null}
        </View>
        {subtitle ? (
          <Txt size={13} color={subtitleColor} numberOfLines={2}>
            {subtitle}
          </Txt>
        ) : null}
      </View>
      {value ? (
        <Txt color="muted" numberOfLines={1} style={{ flexShrink: 1, maxWidth: '55%' }}>
          {value}
        </Txt>
      ) : null}
      {trailing}
      {chevron ? <ChevronRightIcon size={18} color={colors.tertiary} /> : null}
    </>
  );
  const layout = {
    minHeight: icon ? 60 : 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  } as const;
  if (!onPress) return <View style={layout}>{body}</View>;
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [layout, pressed ? { backgroundColor: colors.rowPressed } : null]}
    >
      {body}
    </Pressable>
  );
}

export type ButtonVariant = 'default' | 'primary' | 'danger';

export function Button({
  title,
  onPress,
  variant = 'default',
  size = 'sm',
  busy,
  disabled,
  icon,
  accessibilityLabel,
}: {
  title: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: 'sm' | 'lg';
  busy?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  accessibilityLabel?: string;
}) {
  const { colors } = useTheme();
  const background = { default: colors.btnBg, primary: colors.sendBg, danger: colors.dangerBg }[variant];
  const color = { default: colors.text, primary: colors.sendFg, danger: '#fff' }[variant];
  const off = disabled || busy;
  return (
    <PressableScale
      onPress={onPress}
      disabled={off}
      hitSlop={size === 'sm' ? 7 : 0}
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: Boolean(off), busy: Boolean(busy) }}
      style={{
        height: size === 'sm' ? 34 : 48,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: size === 'sm' ? 12 : 18,
        borderRadius: 24,
        backgroundColor: background,
        opacity: off ? 0.5 : 1,
      }}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : icon}
      <Text numberOfLines={1} style={{ fontFamily: fonts.medium, fontSize: size === 'sm' ? 14 : 16, color }}>
        {title}
      </Text>
    </PressableScale>
  );
}

interface FieldProps extends TextInputProps {
  label?: string;
  /** Hides the text behind a show/hide button. */
  secret?: boolean;
  mono?: boolean;
  ref?: Ref<ComponentRef<typeof TextInput>>;
}

export function Field({ label, secret, mono, style, ref, ...props }: FieldProps) {
  const { colors } = useTheme();
  const [shown, setShown] = useState(false);
  const Eye = shown ? EyeOffIcon : EyeIcon;
  const base: TextStyle = {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    paddingRight: secret ? 44 : 12,
    borderRadius: 10,
    borderCurve: 'continuous',
    backgroundColor: colors.inputBg,
    fontFamily: mono ? fonts.mono : fonts.regular,
    fontSize: 16,
    color: colors.ink,
  };
  return (
    <View style={{ gap: 6 }}>
      {label ? (
        <Txt size={13} color="muted">
          {label}
        </Txt>
      ) : null}
      <View>
        <TextInput
          ref={ref}
          accessibilityLabel={label ?? props.placeholder}
          placeholderTextColor={colors.muted}
          selectionColor={colors.link}
          {...(secret ? { autoCapitalize: 'none', autoCorrect: false, spellCheck: false } : {})}
          {...props}
          secureTextEntry={Boolean(secret) && !shown}
          style={[base, style]}
        />
        {secret ? (
          <Pressable
            onPress={() => setShown((s) => !s)}
            accessibilityRole="button"
            accessibilityLabel={shown ? 'Hide' : 'Show'}
            style={{ position: 'absolute', right: 0, top: 0, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Eye size={18} color={colors.muted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function Toggle({ value, onChange, disabled, label }: { value: boolean; onChange: (next: boolean) => void; disabled?: boolean; label: string }) {
  const { scheme } = useTheme();
  return (
    <View accessibilityLabel={label}>
      <Host matchContents colorScheme={scheme}>
        <Switch value={value} onValueChange={onChange} {...(disabled ? { disabled } : {})} />
      </Host>
    </View>
  );
}

/** A settings row whose value opens the system menu. */
export function SelectRow<T extends string | number>({
  title,
  value,
  options,
  onChange,
  disabled,
}: {
  title: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  const { scheme, colors } = useTheme();
  return (
    <Row
      title={title}
      trailing={
        <Host matchContents colorScheme={scheme} seedColor={colors.muted} style={{ marginRight: -8 }}>
          <Picker<T> selectedValue={value} onValueChange={onChange} enabled={!disabled} accessibilityLabel={title}>
            {options.map((o) => (
              <Picker.Item key={o.value} label={o.label} value={o.value} />
            ))}
          </Picker>
        </Host>
      }
    />
  );
}

export function Favicon({
  url,
  name,
  size = 20,
  fallback,
}: {
  url: string;
  name: string;
  size?: number;
  /** Stands in when the site has no logo. Defaults to the first letter of its name. */
  fallback?: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const path = faviconPath(url);
  if (failed || !path) {
    if (fallback) return fallback;
    return (
      <Txt size={13} weight="semibold" color="muted">
        {name.slice(0, 1).toUpperCase()}
      </Txt>
    );
  }
  return (
    <Image
      source={`${API_URL}${path}`}
      style={{ width: size, height: size, borderRadius: size >= 30 ? 8 : 4 }}
      onError={() => setFailed(true)}
      accessible={false}
    />
  );
}

/** `floating` is the one over the chat: white like the other buttons there. On a card it would vanish, so there it is grey. */
export function Avatar({ user, size, floating = false }: { user: SessionUser | null; size: number; floating?: boolean }) {
  const { colors } = useTheme();
  const initial = (user?.name || user?.email || '').slice(0, 1).toUpperCase();
  return (
    <View
      style={{
        width: size,
        height: size,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        borderRadius: size / 2,
        backgroundColor: floating ? colors.userAvatarBg : colors.btnBg,
      }}
    >
      {user?.image ? (
        <Image source={user.image} style={{ width: size, height: size }} contentFit="cover" accessible={false} />
      ) : (
        <Text allowFontScaling={false} style={{ fontFamily: fonts.medium, fontSize: size * 0.42, color: colors.ink }}>
          {initial}
        </Text>
      )}
    </View>
  );
}

/** Loading, error and empty states inside a card. */
export function Notice({ title, detail, busy, action }: { title?: string; detail?: string; busy?: boolean; action?: { title: string; onPress: () => void } }) {
  const { colors } = useTheme();
  return (
    <View style={{ alignItems: 'center', gap: 6, paddingHorizontal: 24, paddingVertical: 28 }}>
      {busy ? <ActivityIndicator color={colors.muted} /> : null}
      {title ? (
        <Txt weight="medium" color="ink" style={{ textAlign: 'center' }}>
          {title}
        </Txt>
      ) : null}
      {detail ? (
        <Txt size={13.5} color="muted" style={{ textAlign: 'center' }}>
          {detail}
        </Txt>
      ) : null}
      {action ? (
        <View style={{ paddingTop: 8 }}>
          <Button title={action.title} onPress={action.onPress} />
        </View>
      ) : null}
    </View>
  );
}

export function FormError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <Txt size={13.5} color="err" selectable accessibilityLiveRegion="polite">
      {message}
    </Txt>
  );
}
