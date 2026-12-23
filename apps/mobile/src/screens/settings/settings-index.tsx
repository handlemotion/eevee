import { useRouter, type Href } from 'expo-router';
import { useEffect, type ComponentType } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PageHeader } from '@/components/header';
import {
  BrainIcon,
  ChevronRightIcon,
  ComputerIcon,
  ConnectionsIcon,
  GearIcon,
  TasksIcon,
  VaultIcon,
  VoiceIcon,
} from '@/components/icons';
import { Avatar, Card, Row, Section, Txt } from '@/components/kit';
import { PressableScale } from '@/components/pressable-scale';
import { useAccount } from '@/providers/eevee';
import { useSession } from '@/providers/session';
import { useSettings } from '@/providers/settings';
import { useTheme } from '@/theme';
import { confirmDestructive } from '@/utils/prompt';
import { isTaskActive, type Tone } from '@/utils/tasks';

interface Entry {
  title: string;
  subtitle: string;
  href: Href;
  Icon: ComponentType<{ size?: number; color?: string }>;
  value?: string;
  tone?: Tone;
  toneLabel?: string;
}

/** The page behind the avatar: every settings section, grouped. */
export function SettingsIndex({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { signOut } = useSession();
  const { user, tasks, connections } = useAccount();
  const { overview, refresh } = useSettings();

  useEffect(() => {
    if (visible) void refresh();
  }, [visible, refresh]);

  const activeTasks = tasks.filter(isTaskActive).length;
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
          title: 'Tasks',
          subtitle: 'What Eevee is working on',
          href: '/settings/tasks',
          Icon: TasksIcon,
          ...(activeTasks ? { value: `${activeTasks} active` } : {}),
        },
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
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <PageHeader title="Settings" backLabel="Back to chat" onBack={onClose} />
      <ScrollView
        contentContainerStyle={{ gap: 24, paddingHorizontal: 16, paddingTop: 12, paddingBottom: insets.bottom + 24 }}
      >
        <Card>
          <ProfileRow name={user?.name ?? ''} email={user?.email ?? ''} avatar={<Avatar user={user} size={44} />} onPress={() => router.push('/settings/general')} />
        </Card>
        {groups.map((group) => (
          <Section key={group.title} title={group.title}>
            {group.entries.map(({ Icon, href, ...entry }) => (
              <Row key={entry.title} {...entry} icon={<Icon size={18} color={colors.muted} />} onPress={() => router.push(href)} />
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
      </ScrollView>
    </View>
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
