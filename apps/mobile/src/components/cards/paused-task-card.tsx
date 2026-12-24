import { deriveTaskTitle } from '@eevee/shared';
import { useState } from 'react';
import { View } from 'react-native';
import type { CloudTask } from '@/api/types';
import { Button, Field, StatusDot } from '@/components/kit';
import { useAccount } from '@/providers/eevee';
import { ChatCard } from './chat-card';

/** A task waiting on the person, e.g. "click Yes on Gmail". Continuing keeps its progress. */
export function PausedTaskCard({ task }: { task: CloudTask }) {
  const { taskAction } = useAccount();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const act = async (action: 'resume' | 'cancel') => {
    if (busy) return;
    setBusy(true);
    await taskAction(task, action, action === 'resume' ? note.trim() || undefined : undefined);
    setBusy(false);
  };

  return (
    <ChatCard
      badge={<StatusDot tone="warn" />}
      title={deriveTaskTitle(task.description, task.title)}
      wrapSubtitle
      subtitle={
        task.pauseMessage?.trim() ||
        (task.pauseKind === 'user'
          ? 'This task is paused. Continue whenever you are ready.'
          : 'Waiting on your confirmation to continue.')
      }
    >
      <Field
        value={note}
        onChangeText={setNote}
        editable={!busy}
        placeholder="Optional note (e.g. Clicked yes on Gmail)"
        returnKeyType="done"
      />
      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
        <Button title="Cancel" disabled={busy} onPress={() => void act('cancel')} />
        <Button title={busy ? 'Working…' : 'Continue'} variant="primary" disabled={busy} onPress={() => void act('resume')} />
      </View>
    </ChatCard>
  );
}
