import { deriveTaskTitle, TASK_PILL, taskHasScreen } from '@eevee/shared';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import Animated, { interpolate, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import type { CloudTask } from '@/api/types';
import { useArtifactImage } from '@/hooks/use-artifact-image';
import { useTask } from '@/hooks/use-task';
import { fonts, useTheme } from '@/theme';
import { plainText } from '@/utils/chat-text';
import { isTaskActive, taskStatus } from '@/utils/tasks';
import { Txt } from '../kit';
import { Orb } from '../orb';
import { PressableScale } from '../pressable-scale';
import { ShimmerText } from '../shimmer-text';
import { RESIZE_SPRING } from '../smooth-height';
import { TaskStatusIcon } from './task-status-icon';

const SCREEN = '#0d0d0f';
const CHAT_PADDING = 14;
const MINIMIZE = TASK_PILL.height;

const PILL_TEXT = { fontFamily: fonts.medium, fontSize: TASK_PILL.fontSize, lineHeight: TASK_PILL.lineHeight } as const;

/** A task in the conversation: a pill that grows into a preview of its screen, then opens the task. */
export function TaskPill({ task }: { task: CloudTask }) {
  const { colors } = useTheme();
  const router = useRouter();
  const { width: windowWidth } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  /** Stays up until the pill has finished shrinking. */
  const [previewMounted, setPreviewMounted] = useState(false);
  const [measured, setMeasured] = useState(false);
  const progress = useSharedValue(0);
  const pillWidth = useSharedValue(0);
  const pillHeight = useSharedValue<number>(TASK_PILL.height);

  const available = windowWidth - CHAT_PADDING * 2;
  const cardWidth = Math.min(440, available);
  const cardHeight = (cardWidth * 10) / 16;
  const status = taskStatus(task);
  const running = status === 'queued' || status === 'provisioning' || status === 'running';
  const title = deriveTaskTitle(task.description, task.title, 72);

  const resize = (open: boolean) => {
    setExpanded(open);
    if (open) setPreviewMounted(true);
    progress.set(
      withSpring(open ? 1 : 0, RESIZE_SPRING, (finished) => {
        if (finished && !open) scheduleOnRN(setPreviewMounted, false);
      }),
    );
  };
  const hasScreen = taskHasScreen({ status, target: task.target, artifacts: task.artifacts });
  useEffect(() => {
    if (expanded && !hasScreen) resize(false);
  }, [expanded, hasScreen]);
  const openTask = () => router.push({ pathname: '/settings/tasks/[id]', params: { id: task.id } });

  const frame = useAnimatedStyle(() => ({
    width: interpolate(progress.get(), [0, 1], [pillWidth.get(), cardWidth]),
    height: interpolate(progress.get(), [0, 1], [pillHeight.get(), cardHeight]),
    borderRadius: interpolate(progress.get(), [0, 1], [pillHeight.get() / 2, 16]),
  }));
  const surface = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, progress.get())) }));
  const bar = useAnimatedStyle(() => ({
    bottom: interpolate(progress.get(), [0, 1], [0, 10]),
    paddingHorizontal: Math.max(0, progress.get() * 12),
  }));
  const minimize = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.get()));
    return { width: p * MINIMIZE, marginLeft: p * 8, opacity: p };
  });

  const content = (
    <>
      {running ? <Orb size={TASK_PILL.orb.size} /> : <TaskStatusIcon status={status} size={TASK_PILL.icon.size} />}
      <PillTitle title={title} running={running} dimmed={status === 'cancelled'} />
    </>
  );
  const row = {
    flexDirection: 'row',
    alignItems: 'center',
    gap: TASK_PILL.gap,
    paddingVertical: (TASK_PILL.height - TASK_PILL.lineHeight) / 2,
    paddingLeft: (running ? TASK_PILL.orb : TASK_PILL.icon).inset,
    paddingRight: TASK_PILL.endInset,
  } as const;

  return (
    <View style={{ alignItems: 'flex-start' }}>
      {/* Sets the size the pill grows from and shrinks back to. */}
      <View
        accessibilityElementsHidden
        pointerEvents="none"
        style={[row, { position: 'absolute', opacity: 0, maxWidth: available * 0.86 }]}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          pillWidth.set(measured ? withSpring(Math.ceil(width), RESIZE_SPRING) : Math.ceil(width));
          pillHeight.set(height);
          setMeasured(true);
        }}
      >
        {content}
      </View>

      <Animated.View style={[{ overflow: 'hidden', borderCurve: 'continuous', opacity: measured ? 1 : 0 }, frame]}>
        {previewMounted ? (
          <Animated.View style={[{ position: 'absolute', inset: 0 }, surface]} pointerEvents={expanded ? 'auto' : 'none'}>
            <Pressable
              onPress={openTask}
              accessibilityRole="button"
              accessibilityLabel={`Open task: ${title}`}
              style={{
                flex: 1,
                overflow: 'hidden',
                borderRadius: 16,
                borderCurve: 'continuous',
                borderWidth: 1,
                borderColor: colors.cardBorder,
                backgroundColor: SCREEN,
              }}
            >
              <TaskScreen task={task} />
            </Pressable>
          </Animated.View>
        ) : null}

        <Animated.View
          pointerEvents="box-none"
          style={[{ position: 'absolute', left: 0, right: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }, bar]}
        >
          <View style={{ flexShrink: 1 }}>
            <PressableScale
              onPress={() => (expanded || !hasScreen ? openTask() : resize(true))}
              hitSlop={expanded ? 0 : 4}
              accessibilityLabel={title}
              accessibilityHint={expanded || !hasScreen ? 'Opens the task' : 'Shows a preview'}
              style={[row, { overflow: 'hidden', borderRadius: 100, backgroundColor: TASK_PILL.background }]}
            >
              <PillRim />
              {content}
            </PressableScale>
          </View>
          {previewMounted ? (
            <Animated.View style={[{ overflow: 'hidden' }, minimize]}>
              <PressableScale
                onPress={() => resize(false)}
                hitSlop={6}
                accessibilityLabel="Minimize preview"
                style={{ width: MINIMIZE, height: MINIMIZE, alignItems: 'center', justifyContent: 'center', borderRadius: MINIMIZE / 2, backgroundColor: TASK_PILL.background }}
              >
                <PillRim />
                <Svg width={14} height={14} viewBox="0 0 16 16">
                  <Path d="M6.5 2.5V6.5H2.5M9.5 13.5V9.5H13.5" stroke="#fff" strokeOpacity={0.85} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                </Svg>
              </PressableScale>
            </Animated.View>
          ) : null}
        </Animated.View>
      </Animated.View>
    </View>
  );
}

function PillTitle({ title, running, dimmed }: { title: string; running: boolean; dimmed: boolean }) {
  if (running) return <ShimmerText text={title} style={PILL_TEXT} />;
  return (
    <Text numberOfLines={1} style={[PILL_TEXT, { flexShrink: 1, color: dimmed ? '#949496' : '#f4f4f5' }]}>
      {title}
    </Text>
  );
}

function PillRim() {
  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', inset: 0, borderRadius: 100, borderWidth: 1, borderColor: TASK_PILL.border }}
    />
  );
}

/** The last thing on the task's screen, or what it is doing until there is a picture. */
function TaskScreen({ task: summary }: { task: CloudTask }) {
  const { task: detail, loaded, error } = useTask(summary.id);
  const task = detail ?? summary;
  const lastImage = task.artifacts?.findLast((a) => a.kind === 'image');
  const { src, failed } = useArtifactImage(summary.id, lastImage?.id);
  const status = taskStatus(task);
  const active = isTaskActive(task);

  if (src) return <Image source={src} accessibilityLabel={lastImage?.title ?? 'Last screen'} contentFit="contain" style={{ flex: 1 }} />;

  const waiting = (!loaded && !error) || (lastImage && !failed);
  const step = task.steps?.find((s) => s.status === 'in_progress')?.content;
  const text = active
    ? task.pauseMessage?.trim() || step || (status === 'running' ? 'Working on it…' : 'Getting started…')
    : waiting
      ? null
      : plainText(task.result?.trim() || task.error || task.description);
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 24, paddingBottom: TASK_PILL.height + 10 }}>
      {active || waiting ? <Orb size={32} live /> : <TaskStatusIcon status={status} size={22} />}
      {text ? (
        <Txt size={13} numberOfLines={3} style={{ textAlign: 'center', color: '#a9a9ad' }}>
          {text}
        </Txt>
      ) : null}
    </View>
  );
}
