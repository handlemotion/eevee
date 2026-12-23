import Svg, { Circle, Path, Rect } from 'react-native-svg';
import type { TaskStatus } from '@/utils/tasks';

/** The web client's marks for a task that is not running. */
export function TaskStatusIcon({ status, size }: { status: TaskStatus; size: number }) {
  const line = { strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' } as const;
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16">
      {status === 'completed' ? <Path d="M3.2 8.4L6.4 11.5L12.8 4.8" stroke="#30d158" strokeWidth={2.1} {...line} /> : null}
      {status === 'failed' ? <Path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="#ff453a" strokeWidth={2} {...line} /> : null}
      {status === 'paused' ? (
        <>
          <Rect x={4} y={3.5} width={2.6} height={9} rx={1.1} fill="#ff9f0a" />
          <Rect x={9.4} y={3.5} width={2.6} height={9} rx={1.1} fill="#ff9f0a" />
        </>
      ) : null}
      {status === 'cancelled' ? (
        <>
          <Circle cx={8} cy={8} r={5.5} stroke="#8e8e93" strokeWidth={1.6} fill="none" />
          <Path d="M5 11L11 5" stroke="#8e8e93" strokeWidth={1.6} {...line} />
        </>
      ) : null}
    </Svg>
  );
}
