import { deriveTaskTitle, finalScreenOf, isTaskScreenLive, TASK_PILL, taskHasScreen, taskStatusLine } from '@eevee/shared';
import { Image } from 'expo-image';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { RTCView } from 'react-native-webrtc';
import Animated, { interpolate, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import Svg, { Path, Rect } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';
import type { CloudTask } from '@/api/types';
import { useArtifactImage } from '@/hooks/use-artifact-image';
import { hasLastFrame, useLiveScreen, useLiveScreenRtc } from '@/hooks/use-live-screen';
import { useTask } from '@/hooks/use-task';
import { useAccount } from '@/providers/eevee';
import { fonts, useTheme } from '@/theme';
import { followResize } from '@/utils/chat-slide';
import { isTaskActive, taskStatus } from '@/utils/tasks';
import { Txt } from '../kit';
import { Orb } from '../orb';
import { PressableScale } from '../pressable-scale';
import { ShimmerText } from '../shimmer-text';
import { RESIZE_SPRING } from '../smooth-height';
import { TaskStatusIcon } from './task-status-icon';
import { TaskSteps } from './task-steps';

const SCREEN = '#0d0d0f';
const CHAT_PADDING = 14;
const ROUND_BUTTON = TASK_PILL.height;

const PILL_TEXT = { fontFamily: fonts.medium, fontSize: TASK_PILL.fontSize, lineHeight: TASK_PILL.lineHeight } as const;

/** A task in the conversation: a pill that grows into its screen. A tap swaps the screen for the steps and Stop. */
export function TaskPill({ task }: { task: CloudTask }) {
  const { colors } = useTheme();
  const { taskAction } = useAccount();
  const { width: windowWidth } = useWindowDimensions();
  const [expanded, setExpanded] = useState(false);
  /** Stays up until the pill has finished shrinking. */
  const [previewMounted, setPreviewMounted] = useState(false);
  const [measured, setMeasured] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stepsAsked, setStepsAsked] = useState(false);
  const progress = useSharedValue(0);
  const pillWidth = useSharedValue(0);
  const pillHeight = useSharedValue<number>(TASK_PILL.height);

  const available = windowWidth - CHAT_PADDING * 2;
  const cardWidth = Math.min(440, available);
  /** Follows the preview's own height as its steps come in. */
  const cardHeight = useSharedValue((cardWidth * 10) / 16);
  const status = taskStatus(task);
  const running = status === 'queued' || status === 'provisioning' || status === 'running';
  const title = deriveTaskTitle(task.description, task.title, 72);

  const resize = (open: boolean) => {
    followResize();
    setExpanded(open);
    if (open) {
      setPreviewMounted(true);
      setStepsAsked(false);
    }
    progress.set(
      withSpring(open ? 1 : 0, RESIZE_SPRING, (finished) => {
        if (finished && !open) scheduleOnRN(setPreviewMounted, false);
      }),
    );
  };
  const hasScreen = taskHasScreen({ status, target: task.target, artifacts: task.artifacts }) || hasLastFrame(task.id);
  /** Work on the user's own computer has no screen, so its steps are all there is. */
  const showSteps = stepsAsked || !hasScreen;
  const showStop = showSteps && isTaskActive(task);
  useEffect(() => {
    if (expanded && !hasScreen) resize(false);
  }, [hasScreen]);
  const stop = async () => {
    setStopping(true);
    await taskAction(task, 'cancel');
    setStopping(false);
  };

  const frame = useAnimatedStyle(() => ({
    width: interpolate(progress.get(), [0, 1], [pillWidth.get(), cardWidth]),
    height: interpolate(progress.get(), [0, 1], [pillHeight.get(), cardHeight.get()]),
    borderRadius: interpolate(progress.get(), [0, 1], [pillHeight.get() / 2, 16]),
  }));
  const surface = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, progress.get())) }));
  const bar = useAnimatedStyle(() => ({
    bottom: interpolate(progress.get(), [0, 1], [0, 10]),
    paddingHorizontal: Math.max(0, progress.get() * 12),
  }));
  const roundButton = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, progress.get()));
    return { width: p * ROUND_BUTTON, marginLeft: p * 8, opacity: p };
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
            <View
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
              <TaskPreview
                task={task}
                width={cardWidth - 2}
                showSteps={showSteps}
                {...(hasScreen ? { onPress: () => setStepsAsked((v) => !v) } : {})}
                onHeight={(height) => {
                  followResize();
                  cardHeight.set(progress.get() > 0.9 ? withSpring(height + 2, RESIZE_SPRING) : height + 2);
                }}
              />
            </View>
          </Animated.View>
        ) : null}

        <Animated.View
          pointerEvents="box-none"
          style={[{ position: 'absolute', left: 0, right: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }, bar]}
        >
          <View
            style={{
              flexShrink: 1,
              // Leaves room for the buttons: the moving title does not shrink by itself.
              ...(expanded ? { maxWidth: cardWidth - 24 - (showStop ? 2 : 1) * (ROUND_BUTTON + 8) } : {}),
            }}
          >
            <PressableScale
              onPress={() => (expanded && hasScreen ? setStepsAsked((v) => !v) : resize(!expanded))}
              hitSlop={expanded ? 0 : 4}
              accessibilityLabel={title}
              accessibilityHint={!expanded ? 'Shows a preview' : !hasScreen ? 'Closes the preview' : stepsAsked ? 'Shows the screen' : 'Shows the steps'}
              accessibilityState={{ expanded }}
              style={[row, { overflow: 'hidden', borderRadius: 100, backgroundColor: TASK_PILL.background }]}
            >
              <PillRim />
              {content}
            </PressableScale>
          </View>
          {previewMounted && showStop ? (
            <RoundButton label="Stop this task" frame={roundButton} disabled={stopping} onPress={() => void stop()}>
              <Rect x={3} y={3} width={10} height={10} rx={2.5} fill="#fff" fillOpacity={0.85} />
            </RoundButton>
          ) : null}
          {previewMounted ? (
            <RoundButton label="Minimize preview" frame={roundButton} onPress={() => resize(false)}>
              <Path d="M6.5 2.5V6.5H2.5M9.5 13.5V9.5H13.5" stroke="#fff" strokeOpacity={0.85} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" fill="none" />
            </RoundButton>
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

/** A round control beside the open pill, drawn on a 16pt grid. */
function RoundButton({
  label,
  frame,
  disabled = false,
  onPress,
  children,
}: {
  label: string;
  frame: ComponentProps<typeof Animated.View>['style'];
  disabled?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Animated.View style={[{ overflow: 'hidden' }, frame]}>
      <PressableScale
        onPress={onPress}
        disabled={disabled}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={label}
        style={{ width: ROUND_BUTTON, height: ROUND_BUTTON, alignItems: 'center', justifyContent: 'center', borderRadius: ROUND_BUTTON / 2, backgroundColor: TASK_PILL.background, opacity: disabled ? 0.5 : 1 }}
      >
        <PillRim />
        <Svg width={14} height={14} viewBox="0 0 16 16">
          {children}
        </Svg>
      </PressableScale>
    </Animated.View>
  );
}

/** Eevee's screen or the task's steps, never both. Reports its height so the card can follow. */
function TaskPreview({
  task: summary,
  width,
  showSteps,
  onPress,
  onHeight,
}: {
  task: CloudTask;
  width: number;
  showSteps: boolean;
  onPress?: () => void;
  onHeight: (height: number) => void;
}) {
  const { task: detail } = useTask(summary.id);
  const task = detail ?? summary;
  const status = taskStatus(task);
  const steps = task.steps ?? [];
  const line = taskStatusLine({ ...task, status });
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      accessibilityRole={onPress ? 'button' : 'none'}
      accessibilityLabel={onPress ? (showSteps ? 'Show the screen' : 'Show the steps') : undefined}
      style={{ position: 'absolute', top: 0, left: 0, width }}
      onLayout={(e) => onHeight(e.nativeEvent.layout.height)}
    >
      {showSteps ? (
        <View style={{ gap: 10, paddingHorizontal: 16, paddingTop: 16, paddingBottom: TASK_PILL.height + 24 }}>
          {steps.length > 0 ? <TaskSteps steps={steps} active={isTaskActive(task)} /> : null}
          {steps.length === 0 || status === 'failed' || status === 'paused' ? (
            <Txt size={13} numberOfLines={4} style={{ color: 'rgba(255,255,255,0.6)' }}>
              {line}
            </Txt>
          ) : null}
        </View>
      ) : (
        <View style={{ width, height: (width * 10) / 16 }}>
          <TaskScreen task={task} />
        </View>
      )}
    </Pressable>
  );
}

/** Eevee's Machine at work, and nothing else: live WebRTC video (or JPEG fallback), then the last frame once stopped. */
function TaskScreen({ task }: { task: CloudTask }) {
  const status = taskStatus(task);
  const live = isTaskScreenLive(status);
  const rtcStreamUrl = useLiveScreenRtc(task.id, live);
  const lastFrame = useLiveScreen(task.id, live && !rtcStreamUrl);
  const { src: finalFrame } = useArtifactImage(task.id, live ? undefined : finalScreenOf(task.artifacts)?.id);
  const src = (live ? null : finalFrame) ?? lastFrame;

  if (live && rtcStreamUrl) {
    return (
      <RTCView
        streamURL={rtcStreamUrl}
        objectFit="contain"
        accessibilityLabel="Eevee's Machine, live"
        style={{ flex: 1 }}
      />
    );
  }

  if (src) {
    return (
      <Image
        source={src}
        accessibilityLabel={live ? "Eevee's Machine, live" : 'The screen as Eevee left it'}
        cachePolicy="none"
        contentFit="contain"
        style={{ flex: 1 }}
      />
    );
  }
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 24, paddingBottom: TASK_PILL.height + 10 }}>
      <Orb size={32} live />
      {live ? (
        <Txt size={13} style={{ textAlign: 'center', color: '#a9a9ad' }}>
          {status === 'running' ? "Connecting to Eevee's Machine…" : "Waking Eevee's Machine…"}
        </Txt>
      ) : null}
    </View>
  );
}
