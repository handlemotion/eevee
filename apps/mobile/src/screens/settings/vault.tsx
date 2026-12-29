import { useRouter } from 'expo-router';
import { PlusIcon } from '@/components/icons';
import { Favicon, Notice, Page, Row, Section } from '@/components/kit';
import { useVault } from '@/hooks/use-vault';
import { useTheme } from '@/theme';
import { formatListDate, hostOf } from '@/utils/format';
import { VAULT_GROUPS } from '@/utils/vault';

export function Vault() {
  const { colors } = useTheme();
  const router = useRouter();
  const { items, error, load } = useVault();
  const open = (id: string) => router.push({ pathname: '/settings/vault/[id]', params: { id } });

  if (!items) {
    return (
      <Page onRefresh={load}>
        {error ? <Notice title="Could not load your vault" detail={error} action={{ title: 'Try again', onPress: () => void load() }} /> : <Notice busy />}
      </Page>
    );
  }
  return (
    <Page onRefresh={load}>
      {VAULT_GROUPS.map(({ kind, title, add, hint, Icon }) => (
        <Section key={kind} title={title}>
          {items
            .filter((item) => item.kind === kind)
            .map((item) => (
              <Row
                key={item.id}
                title={item.title}
                subtitle={item.url ? hostOf(item.url) : item.lastUsedAt ? `Used ${formatListDate(item.lastUsedAt)}` : 'Never used'}
                icon={item.url ? <Favicon url={item.url} name={item.title} /> : <Icon size={18} color={colors.muted} />}
                onPress={() => open(item.id)}
              />
            ))}
          <Row title={add} subtitle={hint} icon={<PlusIcon size={18} color={colors.muted} />} onPress={() => open(`new:${kind}`)} />
        </Section>
      ))}
    </Page>
  );
}
