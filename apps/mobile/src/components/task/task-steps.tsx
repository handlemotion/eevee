import type { TaskStep } from '@eevee/shared';
import { View } from 'react-native';
import { CheckIcon } from '../icons';
import { Txt } from '../kit';

const DONE = '#30d158';
const NOW = '#ff9f0a';
const LATER = 'rgba(255,255,255,0.3)';

/** A task's to-do list, for the dark task preview (web: TaskSteps.tsx). */
export function TaskSteps({ steps: saved, active }: { steps: TaskStep[]; active: boolean }) {
  // Once the task stops, no step is still in progress.
  const steps = active
    ? saved
    : saved.map((s) => (s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s));
  return (
    <View style={{ gap: 8 }}>
      {steps.map((step, i) => (
        <View
          key={i}
          accessible
          accessibilityLabel={`${step.content}, ${step.status.replace('_', ' ')}`}
          style={{ flexDirection: 'row', gap: 10 }}
        >
          <View
            style={{
              width: 14,
              height: 14,
              marginTop: 2,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 7,
              ...(step.status === 'completed'
                ? { backgroundColor: DONE }
                : step.status === 'pending'
                  ? { borderWidth: 1.4, borderColor: LATER, borderStyle: 'dashed' }
                  : {}),
            }}
          >
            {step.status === 'completed' ? <CheckIcon size={12} color="#fff" /> : null}
            {step.status === 'in_progress' ? (
              <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: NOW }} />
            ) : null}
          </View>
          <Txt
            size={13}
            {...(step.status === 'in_progress' ? { weight: 'medium' as const } : {})}
            style={{
              flex: 1,
              color:
                step.status === 'in_progress'
                  ? 'rgba(255,255,255,0.95)'
                  : step.status === 'completed'
                    ? 'rgba(255,255,255,0.55)'
                    : 'rgba(255,255,255,0.45)',
            }}
          >
            {step.content}
          </Txt>
        </View>
      ))}
    </View>
  );
}
