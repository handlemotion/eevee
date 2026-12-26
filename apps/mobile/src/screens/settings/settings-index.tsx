import { useFocusEffect, useRouter, type Href } from 'expo-router';
import { useCallback, type ComponentType } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BrainIcon,
  ChevronRightIcon,
  ComputerIcon,
  ConnectionsIcon,
  GearIcon,
  VaultIcon,
  VoiceIcon,
} from '@/components/icons';
import { Avatar, Card, Row, Section, Txt } from '@/components/kit';
import { PressableScale } from '@/components/pressable-scale';
import { SheetHeader } from '@/components/sheet-chrome';
import { useAccount } from '@/providers/eevee';
import { useSession } from '@/providers/session';
import { useSettings } from '@/providers/settings';
import { useTheme } from '@/theme';
import { confirmDestructive } from '@/utils/prompt';
import type { Tone } from '@/utils/tasks';

interface Entry {
  title: string;
  subtitle: string;
  href: Href;
  Icon: ComponentType<{ size?: number; color?: string }>;
  value?: string;
  tone?: Tone;
  toneLabel?: string;
}

/**
 * Native iOS `formSheet` settings drawer behind the avatar: every settings section, grouped.
 * Renders directly as a root ScrollView with SheetHeader inside so react-native-screens sizes
 * the sheet cleanly to each detent on iOS 26.
 */
export function SettingsIndex() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { signOut } = useSession();
  const { user, connections } = useAccount();
  const { overview, refresh } = useSettings();

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const close = () => {
    if (router.canDismiss()) router.dismiss();
    else if (router.canGoBack()) router.back();
  };

  const open = (href: Href) => {
    if (router.canDismiss()) router.dismiss();
    router.push(href);
  };

  const connected = connections.filter((c) => c.enabled && c.state === 'connected').length;
  const needsSignIn = connections.some((c) => c.enabled && c.state === 'auth_required');
  const devices = overview?.computers.length ?? 0;

  const groups: { title: string; entries: Entry[] }[] = [
    {
      title: 'Eevee',
      entries: [
        { title: 'General', subtitle: 'Profile and appearance', href: '/settings/general', Icon: GearIcon },
        { title: 'Voice', subtitle: 'Calls, voice and recognition', href: '/settings/voice', Icon: VoiceIcon },
        { title: 'Models', subtitle: 'What powers chat and tasks', href: '/settings/models', Icon: BrainIcon },
      ],
    },
    {
      title: 'Workspace',
      entries: [
        {
          title: 'Connections',
          subtitle: 'Apps and services Eevee can use',
          href: '/settings/connections',
          Icon: ConnectionsIcon,
          ...(connected ? { value: String(connected) } : {}),
          ...(needsSignIn ? { tone: 'warn', toneLabel: 'Needs sign-in' } : {}),
        },
        { title: 'Vault', subtitle: 'Logins, cards and secrets', href: '/settings/vault', Icon: VaultIcon },
        {
          title: 'Devices',
          subtitle: 'Computers and TVs',
          href: '/settings/devices',
          Icon: ComputerIcon,
          ...(devices ? { value: String(devices) } : {}),
        },
      ],
    },
  ];

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ flexGrow: 1, paddingBottom: Math.max(insets.bottom, 16) + 12 }}
      showsVerticalScrollIndicator={false}
    >
      <SheetHeader title="Settings" closeLabel="Close settings" onClose={close} />
      <View style={{ gap: 24, paddingHorizontal: 16 }}>
        <Card>
          <ProfileRow
            name={user?.name ?? ''}
            email={user?.email ?? ''}
            avatar={<Avatar user={user} size={44} />}
            onPress={() => open('/settings/general')}
          />
        </Card>
        {groups.map((group) => (
          <Section key={group.title} title={group.title}>
            {group.entries.map(({ Icon, href, ...entry }) => (
              <Row key={entry.title} {...entry} icon={<Icon size={18} color={colors.muted} />} onPress={() => open(href)} />
            ))}
          </Section>
        ))}
        <Card>
          <Row
            title="Sign out"
            danger
            chevron={false}
            onPress={() =>
              confirmDestructive('Sign out of Eevee?', 'Your chat stays in your account.', 'Sign out', () => void signOut())
            }
          />
        </Card>
      </View>
    </ScrollView>
  );
}

function ProfileRow({ name, email, avatar, onPress }: { name: string; email: string; avatar: React.ReactNode; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <PressableScale
      onPress={onPress}
      accessibilityLabel={name ? `${name}, ${email}, profile` : `${email}, profile`}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
    >
      {avatar}
      <View style={{ flex: 1, gap: 1 }}>
        <Txt size={16} weight="medium" color="ink" numberOfLines={1}>
          {name || email}
        </Txt>
        {name ? (
          <Txt size={13} color="muted" numberOfLines={1}>
            {email}
          </Txt>
        ) : null}
      </View>
      <ChevronRightIcon size={18} color={colors.tertiary} />
    </PressableScale>
  );
}
