import { useLocalSearchParams } from 'expo-router';
import { TaskDetail } from '@/screens/settings/task-detail';

export default function TaskDetailRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <TaskDetail id={id} />;
}
