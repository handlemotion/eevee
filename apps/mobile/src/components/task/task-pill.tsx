import { deriveTaskTitle } from '@eevee/shared';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import Animated, { interpolate, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated';
import Svg, { Defs, Ellipse, Path, RadialGradient, Stop } from 'react-native-svg';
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
import { RESIZE_SPRING } from '../smooth-height';
import { TaskStatusIcon } from './task-status-icon';

/** The pill is dark in both themes, like on the web. */
const PILL = '#141416';
const SCREEN = '#0d0d0f';
const CHAT_PADDING = 14;
const MINIMIZE = 34;

const shimmer = { from: { opacity: 0.6 }, to: { opacity: 1 } };
const driftRight = { from: { left: '-20%', opacity: 0.55 }, to: { left: '65%', opacity: 1 } } as const;
const driftLeft = { from: { left: '65%', opacity: 1 }, to: { left: '-20%', opacity: 0.55 } } as const;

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
  const pillHeight = useSharedValue(36);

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
      {running ? <Orb size={18} /> : <TaskStatusIcon status={status} size={15} />}
      <PillTitle title={title} running={running} dimmed={status === 'cancelled'} />
    </>
  );
  const row = {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    paddingLeft: running ? 10 : 14,
    paddingRight: 16,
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
              onPress={() => (expanded ? openTask() : resize(true))}
              hitSlop={expanded ? 0 : 4}
              accessibilityLabel={title}
              accessibilityHint={expanded ? 'Opens the task' : 'Shows a preview'}
              style={[row, { overflow: 'hidden', borderRadius: 100, backgroundColor: PILL }]}
            >
              {running ? <PillGlow /> : <PillRim />}
              {content}
            </PressableScale>
          </View>
          {previewMounted ? (
            <Animated.View style={[{ overflow: 'hidden' }, minimize]}>
              <PressableScale
                onPress={() => resize(false)}
                hitSlop={6}
                accessibilityLabel="Minimize preview"
                style={{ width: MINIMIZE, height: MINIMIZE, alignItems: 'center', justifyContent: 'center', borderRadius: MINIMIZE / 2, backgroundColor: PILL }}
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
  const reduced = useReducedMotion();
  return (
    <Animated.Text
      numberOfLines={1}
      style={[
        { flexShrink: 1, fontFamily: fonts.medium, fontSize: 14, lineHeight: 18, color: dimmed ? '#949496' : '#f4f4f5' },
        running && !reduced
          ? {
              animationName: shimmer,
              animationDuration: 1100,
              animationIterationCount: 'infinite',
              animationDirection: 'alternate',
              animationTimingFunction: 'ease-in-out',
            }
          : null,
      ]}
    >
      {title}
    </Animated.Text>
  );
}

function PillRim() {
  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', inset: 0, borderRadius: 100, borderWidth: 1, borderColor: 'rgba(255,255,255,0.08)' }}
    />
  );
}

/** Warm and cool light drifting along the rim, standing in for the web's shader. */
function PillGlow() {
  return (
    <View pointerEvents="none" style={{ position: 'absolute', inset: 0, borderRadius: 100, overflow: 'hidden' }}>
      <Glow color="#ff7312" animation={driftRight} seconds={5} />
      <Glow color="#66dbff" animation={driftLeft} seconds={7} />
      <View
        style={{ position: 'absolute', inset: 5, borderRadius: 100, backgroundColor: PILL, boxShadow: `0 0 4px 2px ${PILL}` }}
      />
      <PillRim />
    </View>
  );
}

function Glow({ color, animation, seconds }: { color: string; animation: typeof driftRight | typeof driftLeft; seconds: number }) {
  const reduced = useReducedMotion();
  const id = `glow${color.slice(1)}`;
  return (
    <Animated.View
      style={[
        { position: 'absolute', top: 0, bottom: 0, width: '55%', left: animation.from.left },
        reduced
          ? null
          : {
              animationName: animation,
              animationDuration: `${seconds}s`,
              animationIterationCount: 'infinite',
              animationDirection: 'alternate',
              animationTimingFunction: 'ease-in-out',
            },
      ]}
    >
      <Svg width="100%" height="100%" viewBox="0 0 100 40" preserveAspectRatio="none">
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor={color} stopOpacity={1} />
            <Stop offset="100%" stopColor={color} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Ellipse cx={50} cy={20} rx={50} ry={36} fill={`url(#${id})`} />
      </Svg>
    </Animated.View>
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
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 24, paddingBottom: 44 }}>
      {active || waiting ? <Orb size={32} live /> : <TaskStatusIcon status={status} size={22} />}
      {text ? (
        <Txt size={13} numberOfLines={3} style={{ textAlign: 'center', color: '#a9a9ad' }}>
          {text}
        </Txt>
      ) : null}
    </View>
  );
}
