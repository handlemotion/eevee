import { deriveTaskTitle } from '@eevee/shared';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Card, Field, Notice, Page, Row, Section } from '@/components/kit';
import { useAccount } from '@/providers/eevee';
import type { CloudTask } from '@/api/types';
import { formatListDate } from '@/utils/format';
import { isTaskActive, TASK_STATUS_LABEL, taskStatus, taskTone } from '@/utils/tasks';

export function Tasks() {
  const router = useRouter();
  const { tasks, refreshTasks } = useAccount();
  const [query, setQuery] = useState('');

  useFocusEffect(
    useCallback(() => {
      void refreshTasks().catch(() => undefined);
    }, [refreshTasks]),
  );

  const needle = query.trim().toLowerCase();
  const found = tasks.filter((t) => `${t.title ?? ''} ${t.description}`.toLowerCase().includes(needle));
  const active = found.filter(isTaskActive);
  const done = found.filter((t) => !isTaskActive(t));

  const row = (task: CloudTask) => (
    <Row
      key={task.id}
      title={deriveTaskTitle(task.description, task.title)}
      subtitle={`${TASK_STATUS_LABEL[taskStatus(task)]} · ${formatListDate(task.finishedAt ?? task.updatedAt ?? task.createdAt)}`}
      tone={taskTone(task)}
      onPress={() => router.push({ pathname: '/settings/tasks/[id]', params: { id: task.id } })}
    />
  );

  return (
    <Page>
      {tasks.length > 0 ? (
        <Field placeholder="Search tasks" value={query} onChangeText={setQuery} returnKeyType="search" autoCorrect={false} clearButtonMode="while-editing" />
      ) : null}
      {active.length > 0 ? <Section title="Active">{active.map(row)}</Section> : null}
      {done.length > 0 ? <Section title="Recent">{done.map(row)}</Section> : null}
      {found.length === 0 ? (
        <Card>
          {needle ? (
            <Notice title="No matching tasks" />
          ) : (
            <Notice title="No tasks yet" detail="Ask Eevee to do something that takes a while and it will show up here." />
          )}
        </Card>
      ) : null}
    </Page>
  );
}
