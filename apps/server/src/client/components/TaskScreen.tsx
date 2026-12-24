import { finalScreenOf, isTaskScreenLive, type TaskArtifact, type TaskArtifactSummary } from '@eevee/shared';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { attachLiveScreen, paintLastFrame, type ScreenState } from '../lib/live-screen.js';
import type { TaskBubbleEntry } from './ChatBubbles.js';
import { EeveeOrb } from './Orb.js';

const finalFrames = new Map<string, string>();

/** The frame a stopped task froze on, once loaded. */
function useFinalFrame(taskId: string, artifactId: string | undefined): string | null {
  const [loaded, setLoaded] = useState<{ id: string; src: string } | null>(null);
  useEffect(() => {
    if (!artifactId || finalFrames.has(artifactId)) return;
    let cancelled = false;
    api<{ artifact?: TaskArtifact }>(
      `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}`,
    )
      .then(({ artifact }) => {
        if (!artifact?.content.startsWith('data:image/')) return;
        finalFrames.set(artifactId, artifact.content);
        if (!cancelled) setLoaded({ id: artifactId, src: artifact.content });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [taskId, artifactId]);
  if (!artifactId) return null;
  return finalFrames.get(artifactId) ?? (loaded?.id === artifactId ? loaded.src : null);
}

/**
 * Eevee's Machine working on a task, and nothing else: the live stream, then the last frame once the task stops.
 * Saved screenshots, files and results go to the chat.
 */
export function TaskScreen({
  task,
  artifacts = task.artifacts,
  interactive = false,
  onLiveChange,
}: {
  task: TaskBubbleEntry;
  artifacts?: TaskArtifactSummary[];
  interactive?: boolean;
  onLiveChange?: (live: boolean) => void;
}) {
  const { taskId } = task;
  const streaming = isTaskScreenLive(task.status);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const stillRef = useRef<HTMLCanvasElement | null>(null);
  const attached = useRef<ReturnType<typeof attachLiveScreen> | null>(null);
  const [screen, setScreen] = useState<ScreenState>({ live: false, hasFrame: false });
  const finalFrame = useFinalFrame(taskId, streaming ? undefined : finalScreenOf(artifacts)?.id);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const still = stillRef.current;
    if (!slot || !still) return;
    if (!streaming) {
      setScreen({ live: false, hasFrame: paintLastFrame(taskId, still) });
      return;
    }
    const link = attachLiveScreen(taskId, slot, still, setScreen);
    attached.current = link;
    return () => {
      attached.current = null;
      link.detach();
    };
  }, [taskId, streaming]);

  useEffect(() => attached.current?.setInteractive(interactive), [interactive, streaming, taskId]);
  useEffect(() => onLiveChange?.(streaming && screen.live), [onLiveChange, streaming, screen.live]);

  return (
    <div className="relative h-full w-full bg-[#0d0d0f]" data-testid={`task-screen-${taskId}`} data-live={screen.live}>
      <canvas ref={stillRef} aria-hidden="true" className="absolute inset-0 h-full w-full object-contain" />
      <div ref={slotRef} className={`absolute inset-0 ${interactive ? '' : 'pointer-events-none'}`} />
      {finalFrame ? (
        <img
          src={finalFrame}
          alt="The screen as Eevee left it"
          draggable={false}
          className="absolute inset-0 h-full w-full object-contain"
        />
      ) : null}
      {streaming && !screen.hasFrame ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
          <EeveeOrb size="sm" dark />
          <span className="text-[12px] font-medium text-white/75">
            {task.status === 'running' ? "Connecting to Eevee's Machine…" : "Waking Eevee's Machine…"}
          </span>
        </div>
      ) : null}
    </div>
  );
}
