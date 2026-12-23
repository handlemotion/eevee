import { deriveTaskTitle, formatDuration, type TaskArtifact, type TaskArtifactSummary, type TaskStep } from '@eevee/shared';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { api, errorMessage } from '@/api/client';
import { InputRequestCard } from '@/components/cards/input-request-card';
import { PausedTaskCard } from '@/components/cards/paused-task-card';
import { CheckIcon, FileIcon, ImageIcon, TableIcon } from '@/components/icons';
import { Button, Card, Notice, Page, Row, Section, StatusDot, Txt } from '@/components/kit';
import { RichText } from '@/components/rich-text';
import { useTask } from '@/hooks/use-task';
import { useAccount } from '@/providers/eevee';
import { fonts, useTheme } from '@/theme';
import { parseMarkdown } from '@/utils/chat-text';
import { formatListDate } from '@/utils/format';
import { confirmDestructive } from '@/utils/prompt';
import { imageSource, TASK_STATUS_LABEL, taskStatus, taskTone } from '@/utils/tasks';

export function TaskDetail({ id }: { id: string }) {
  const { inputs, taskAction } = useAccount();
  const { task, error, load } = useTask(id);
  const { colors } = useTheme();
  const [fullPrompt, setFullPrompt] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const bodyText = { fontFamily: fonts.regular, fontSize: 15, lineHeight: 22, color: colors.text } as const;

  if (!task) {
    return (
      <Page>
        {error ? <Notice title="Could not load this task" detail={error} action={{ title: 'Try again', onPress: () => void load() }} /> : <Notice busy />}
      </Page>
    );
  }

  const status = taskStatus(task);
  const title = deriveTaskTitle(task.description, task.title);
  const prompt = task.description.trim();
  const steps = task.steps ?? [];
  const result = task.result?.trim() ?? '';
  const logs = [task.stdout, task.stderr].filter(Boolean).join('\n\n').trim();
  const pending = inputs.filter((r) => r.taskId === task.id && r.status === 'pending');
  const act = async (action: 'pause' | 'cancel') => {
    await taskAction(task, action);
    await load();
  };

  const facts = [
    TASK_STATUS_LABEL[status],
    task.target === 'computer' ? 'Computer' : 'Cloud',
    task.model,
    task.durationMs ? formatDuration(task.durationMs) : null,
    formatListDate(task.createdAt),
  ].filter(Boolean);

  return (
    <Page>
      <View style={{ gap: 8 }}>
        <Txt size={21} weight="semibold" color="ink" selectable accessibilityRole="header">
          {title}
        </Txt>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <StatusDot tone={taskTone(task)} />
          <Txt size={13.5} color="muted" style={{ flexShrink: 1 }}>
            {facts.join(' · ')}
          </Txt>
        </View>
        {prompt !== title ? (
          <Pressable accessibilityRole="button" accessibilityHint="Shows the whole request" onPress={() => setFullPrompt((v) => !v)}>
            <Txt size={14} color="muted" numberOfLines={fullPrompt ? undefined : 3}>
              {prompt}
            </Txt>
          </Pressable>
        ) : null}
        {status === 'running' || status === 'queued' || status === 'provisioning' ? (
          <View style={{ flexDirection: 'row', gap: 8, paddingTop: 4 }}>
            {status === 'running' ? <Button title="Pause" onPress={() => void act('pause')} /> : null}
            <Button
              title="Cancel"
              onPress={() => confirmDestructive('Cancel this task?', 'Eevee stops working on it.', 'Cancel task', () => void act('cancel'))}
            />
          </View>
        ) : null}
      </View>

      {pending.map((request) => (
        <InputRequestCard key={request.id} request={request} />
      ))}
      {status === 'paused' && pending.length === 0 ? <PausedTaskCard task={task} /> : null}
      {task.error ? (
        <Section title="Error">
          <Txt size={14} color="err" selectable style={{ padding: 14 }}>
            {task.error}
          </Txt>
        </Section>
      ) : null}

      {steps.length > 0 ? <Steps steps={steps} /> : null}

      {result ? (
        <Section title="Result" action={<Button title="Copy" onPress={() => void Clipboard.setStringAsync(result)} />}>
          <View style={{ padding: 14 }}>
            <RichText blocks={parseMarkdown(result)} style={bodyText} />
          </View>
        </Section>
      ) : null}

      {task.artifacts?.length ? (
        <Section title="Files">
          {task.artifacts.map((a) => (
            <Artifact key={a.id} artifact={a} />
          ))}
        </Section>
      ) : null}

      {task.updates?.length ? (
        <Section title="Updates">
          {task.updates.map((u) => (
            <View key={u.id} style={{ gap: 2, paddingHorizontal: 14, paddingVertical: 11 }}>
              <Txt size={14}>{u.message}</Txt>
              <Txt size={12.5} color="muted">
                {formatListDate(u.createdAt)}
              </Txt>
            </View>
          ))}
        </Section>
      ) : null}

      {logs ? (
        <Section title="Logs" action={<Button title={showLogs ? 'Hide' : 'Show'} onPress={() => setShowLogs((v) => !v)} />}>
          {showLogs ? (
            <Txt size={12} weight="mono" selectable style={{ padding: 14 }}>
              {logs.slice(-20_000)}
            </Txt>
          ) : (
            <Row title="Raw output" value={`${logs.split('\n').length} lines`} />
          )}
        </Section>
      ) : null}
    </Page>
  );
}

function Steps({ steps }: { steps: TaskStep[] }) {
  const { colors } = useTheme();
  const done = steps.filter((s) => s.status === 'completed').length;
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 4 }}>
        <Txt size={14} color="muted">
          Steps
        </Txt>
        <Txt size={14} color="muted" style={{ fontVariant: ['tabular-nums'] }}>
          {done} of {steps.length}
        </Txt>
      </View>
      <Card>
        <View style={{ gap: 12, padding: 14 }}>
          <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.iconBg }}>
            <View style={{ width: `${(done / steps.length) * 100}%`, height: 4, borderRadius: 2, backgroundColor: colors.ok }} />
          </View>
          {steps.map((step, i) => (
            <View key={i} accessible accessibilityLabel={`${step.content}, ${step.status.replace('_', ' ')}`} style={{ flexDirection: 'row', gap: 10 }}>
              <View
                style={{
                  width: 18,
                  height: 18,
                  marginTop: 1,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 9,
                  borderWidth: 1.5,
                  borderColor: step.status === 'completed' ? colors.ok : step.status === 'in_progress' ? colors.warn : colors.tertiary,
                }}
              >
                {step.status === 'completed' ? <CheckIcon size={13} color={colors.ok} /> : null}
                {step.status === 'in_progress' ? (
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.warn }} />
                ) : null}
              </View>
              <Txt size={14} color={step.status === 'pending' ? 'muted' : 'text'} style={{ flex: 1 }}>
                {step.content}
              </Txt>
            </View>
          ))}
        </View>
      </Card>
    </View>
  );
}

const ARTIFACT_ICON = { doc: FileIcon, file: FileIcon, table: TableIcon, image: ImageIcon };

/** A file the task made; its content loads when opened. */
function Artifact({ artifact }: { artifact: TaskArtifactSummary }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState('');
  const Icon = ARTIFACT_ICON[artifact.kind];

  const toggle = async () => {
    setOpen((v) => !v);
    if (open || content !== null) return;
    setError('');
    try {
      const res = await api<{ artifact: TaskArtifact }>(
        `/v1/tasks/${encodeURIComponent(artifact.taskId)}/artifacts/${encodeURIComponent(artifact.id)}`,
      );
      setContent(res.artifact.content);
    } catch (err) {
      setError(errorMessage(err, 'Could not load this file.'));
    }
  };

  return (
    <View>
      <Row
        title={artifact.title}
        subtitle={artifact.summary}
        icon={<Icon size={18} color={colors.muted} />}
        chevron={false}
        trailing={
          <Txt size={13} color="muted">
            {open ? 'Hide' : 'Show'}
          </Txt>
        }
        onPress={() => void toggle()}
      />
      {open ? (
        <View style={{ gap: 10, paddingHorizontal: 14, paddingBottom: 14 }}>
          {error ? <Txt color="err">{error}</Txt> : null}
          {content === null && !error ? <Notice busy /> : null}
          {content === null ? null : artifact.kind === 'image' ? (
            <Image
              source={imageSource(content, artifact.mimeType)}
              accessibilityLabel={artifact.title}
              contentFit="contain"
              style={{ width: '100%', height: 260 }}
            />
          ) : artifact.kind === 'file' ? (
            <Txt size={12.5} weight="mono" selectable>
              {content}
            </Txt>
          ) : (
            <RichText blocks={parseMarkdown(content)} style={{ fontFamily: fonts.regular, fontSize: 15, lineHeight: 22, color: colors.text }} />
          )}
          {content !== null && artifact.kind !== 'image' ? (
            <View style={{ alignItems: 'flex-end' }}>
              <Button title="Copy" onPress={() => void Clipboard.setStringAsync(content)} />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
