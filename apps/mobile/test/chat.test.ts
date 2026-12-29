import { MESSAGE_GAP } from '@eevee/shared';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChatSse } from '../src/utils/chat-sse';
import { parseChatText, parseMarkdown, plainText } from '../src/utils/chat-text';
import { menuPosition } from '../src/utils/menu-position';
import { buildReplyThreadRows } from '../src/utils/reply-thread';
import { shimmerChunks } from '../src/utils/shimmer';
import { shouldCommitSwipeReply, swipeReplyConfig, swipeReplyDrag } from '../src/utils/swipe-reply';
import { buildTimeline, mergeEntries, toEntry, toRows, type ChatEntry } from '../src/utils/chat-timeline';
import {
  computeMobileCallStageMetrics,
  rubberbandMobileCallProgress,
  shouldExpandMobileCallStage,
} from '../src/utils/call-stage';
import { COMPOSER_GAP, clampProgress, dockTargetLift, dockTranslateY, restingInset, trayExtraPadding } from '../src/utils/keyboard-dock';
import { compactBootstrapForCache, fingerprintToken, MAX_CACHED_MESSAGES, MAX_CACHED_TASKS } from '../src/utils/bootstrap-cache-pure';

const HOUR = 3_600_000;
const user = (id: string, at: number, extra = {}): ChatEntry => ({ id, kind: 'user', text: id, at, ...extra });
const eevee = (id: string, at: number, extra = {}): ChatEntry => ({ id, kind: 'assistant', text: id, at, ...extra });

test('a server refresh never overwrites a reply that is still streaming', () => {
  const prev = [eevee('a', 1, { text: 'partial', streaming: true })];
  const merged = mergeEntries(prev, [eevee('a', 1, { text: 'stale' })]);
  assert.equal(merged[0]!.kind === 'assistant' && merged[0]!.text, 'partial');
});

test('images sent from this phone survive the server echo, which has no attachments', () => {
  const attachments = [{ id: 'i', name: 'a.jpg', mimeType: 'image/jpeg', dataBase64: 'x' }];
  const merged = mergeEntries([user('u', 1, { text: '', attachments })], [user('u', 1, { text: '[attachment]' })]);
  assert.deepEqual(merged[0], user('u', 1, { text: '', attachments }));
});

test('images sent from another device come with the synced message', () => {
  const images = [{ id: 'u-0', title: 'bill.jpg', attachmentId: 'u-0' }];
  const entry = toEntry({ id: 'u', role: 'user', text: '[attachment]', at: 1, meta: { images } });
  assert.deepEqual(entry.kind === 'user' && entry.images, images);
});

test('back-to-back calls become one row with the combined length, and a live call has no row', () => {
  const call = (id: string, startedAt: number, endedAt: number, status = 'ended') =>
    toEntry({ id, role: 'call', at: startedAt, text: JSON.stringify({ startedAt, endedAt, status }) });
  const items = buildTimeline([call('1', 0, 5_000), call('2', 9_000, 12_000), call('3', 20_000, 20_000, 'active')], [], [], false);
  assert.equal(items.length, 1);
  assert.ok(items[0]!.kind === 'call' && items[0]!.callCount === 2 && items[0]!.durationMs === 8_000);
});

test('spoken turns stored as bubbles fold into a call row', () => {
  const items = buildTimeline(
    [user('v1', 0, { voice: true }), eevee('v2', 60_000, { voice: true }), user('typed', 90_000)],
    [],
    [],
    false,
  );
  assert.deepEqual(items.map((i) => i.kind), ['call', 'user']);
});

test('tasks sit where they started; finished ones above the loaded page wait for it', () => {
  const task = (id: string, createdAt: number, status: string) =>
    ({ id, createdAt, status, description: id, target: 'cloud' }) as never;
  const tasks = [task('new', 6_000, 'completed'), task('old', 1_000, 'completed'), task('old-running', 2_000, 'running')];
  const ids = (hasMore: boolean) => buildTimeline([user('a', 5_000), eevee('b', 7_000)], tasks, [], hasMore).map((i) => i.id);
  assert.deepEqual(ids(true), ['task-old-running', 'a', 'task-new', 'b']);
  assert.deepEqual(ids(false), ['task-old', 'task-old-running', 'a', 'task-new', 'b']);
});

test('an hour of silence starts a new conversation; replies in a row sit together', () => {
  const rows = toRows([user('a', 0), eevee('b', 1_000), eevee('c', 2_000), user('d', 2_000 + HOUR)] as never);
  assert.deepEqual(rows.map((r) => r.dividerAt !== null), [true, false, false, true]);
  assert.deepEqual(rows.map((r) => r.isRun), [false, false, true, false]);
});

test('chat bubbles strip markdown but keep links tappable', () => {
  const [p] = parseChatText('## Hi **Ana**, see [**docs**](https://a.dev/x) or https://b.dev/y_z.');
  assert.ok(p?.kind === 'paragraph');
  assert.deepEqual(p.spans, [
    { text: 'Hi Ana, see ' },
    { text: 'docs', href: 'https://a.dev/x' },
    { text: ' or ' },
    { text: 'https://b.dev/y_z', href: 'https://b.dev/y_z' },
    { text: '.' },
  ]);
});

test('script links are shown as text, never opened', () => {
  const [p] = parseChatText('[tap](javascript:alert(1))');
  assert.ok(p?.kind === 'paragraph' && p.spans.every((s) => !s.href));
});

test('task results keep code blocks and tables', () => {
  const blocks = parseMarkdown('# Done\n- one\n- two\n\n```ts\nconst a = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | **2** |');
  assert.deepEqual(blocks.map((b) => b.kind), ['heading', 'list', 'code', 'table']);
});

test('a reply chunk split mid-line is finished by the next read', () => {
  const line = 'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}\n';
  const first = parseChatSse(line.slice(0, 30));
  assert.equal(first.event, null);
  assert.equal(parseChatSse(first.remainder + line.slice(30)).event?.text, 'hello');
});

test('a task preview shows its result without markdown', () => {
  assert.equal(plainText("**There's no 10 PM show.** Closest is 9:45.\n\nSee [seats](https://a.dev/x)"), "There's no 10 PM show. Closest is 9:45. See seats");
});

test('a shimmering label keeps its exact text and never splits what would break', () => {
  const long = 'Compare nonstop morning flights to Mexico City under $500 — “best” options';
  assert.equal(shimmerChunks(long).join(''), long);
  assert.ok(shimmerChunks(long).length <= 40);
  assert.ok(shimmerChunks(long).every((chunk) => chunk === chunk.trimEnd()));
  assert.deepEqual(shimmerChunks('Reservar ✈️ vuelo'), ['Reservar ✈️ vuelo']);
  assert.deepEqual(shimmerChunks('cafe\u0301'), ['cafe\u0301']);
});

test('a held bubble stays put near center, pulls toward center from edges, and clips long messages', () => {
  const screen = { menuHeight: 128, top: 60, bottom: 800 };
  // Near center: stays put and upscales slightly.
  assert.deepEqual(menuPosition({ y: 300, height: 50, ...screen }), { y: 300, height: 50, scale: 1.04 });
  // Too close to the bottom: pulled closer to center.
  const fromBottom = menuPosition({ y: 700, height: 50, ...screen });
  assert.equal(fromBottom.height, 50);
  assert.equal(fromBottom.scale, 1.04);
  assert.ok(fromBottom.y < 500 && fromBottom.y > 350, `expected centered bottom y, got ${fromBottom.y}`);
  // Too close to the top: pulled closer to center.
  const fromTop = menuPosition({ y: -40, height: 50, ...screen });
  assert.equal(fromTop.height, 50);
  assert.equal(fromTop.scale, 1.04);
  assert.ok(fromTop.y > 150 && fromTop.y < 300, `expected centered top y, got ${fromTop.y}`);
  // Huge message: clipped to fit above the menu, without upscaling.
  assert.deepEqual(menuPosition({ y: -900, height: 2000, ...screen }), { y: 60, height: 602, scale: 1 });
});

test('a synced reply keeps the message it quotes', () => {
  const replyTo = { id: 'a', role: 'assistant' as const, text: 'Want me to book it?' };
  const entry = toEntry({ id: 'b', role: 'user', text: 'yes', at: 1, meta: { replyTo } });
  assert.deepEqual(entry.kind === 'user' && entry.replyTo, replyTo);
  const assistantReply = toEntry({ id: 'c', role: 'assistant', text: 'Booked.', at: 2, meta: { replyTo } });
  assert.deepEqual(assistantReply.kind === 'assistant' && assistantReply.replyTo, replyTo);
});

test('replies connect with adjacent lines or quoted previews and count once on the latest reply', () => {
  const replyTo = { id: 'a', role: 'assistant' as const, text: 'Want me to book it?' };
  const rows = toRows([
    eevee('a', 1_000),
    user('b', 2_000, { replyTo }),
    eevee('c', 3_000, { replyTo }),
    user('d', 4_000),
    user('e', 5_000, { replyTo }),
  ]);
  assert.deepEqual(rows.map((r) => r.replyLink), ['none', 'adjacent', 'adjacent', 'none', 'quoted']);
  assert.deepEqual(rows.map((r) => r.replyParentSide), [null, 'left', 'right', null, 'left']);
  assert.deepEqual(rows.map((r) => r.threadCount), [0, 0, 0, 0, 3]);
});

test('mixed intro line and bullets parse as separate blocks with scannable lead-in labels', () => {
  const blocks = parseChatText(
    'two solid routes:\n- budget (~$25): ESP32-S3 + INMP441 mic\n- better voice (~$55): Seeed ReSpeaker Lite',
  );
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]?.kind, 'paragraph');
  assert.equal(blocks[1]?.kind, 'list');
  if (blocks[1]?.kind === 'list') {
    assert.equal(blocks[1].items.length, 2);
    assert.deepEqual(blocks[1].items[0], [
      { text: 'budget (~$25):', lead: true },
      { text: ' ESP32-S3 + INMP441 mic' },
    ]);
  }
});

test('link attachments stream over SSE and hydrate onto synced assistant entries', () => {
  const link = {
    id: 'link-1',
    url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
    title: 'ReSpeaker Lite',
    description: 'Dual mic voice kit',
    siteName: 'Seeed Studio',
    imageUrl: 'https://www.seeedstudio.com/og.png',
  };
  const sse = `data: ${JSON.stringify({ eeveeMeta: { links: [link, { url: 'javascript:alert(1)', title: 'bad' }] } })}\n`;
  const parsed = parseChatSse(sse);
  assert.deepEqual(parsed.event?.links, [link]);

  const entry = toEntry({ id: 'a1', role: 'assistant', text: 'two builds:', at: 1, meta: { links: [link] } });
  assert.equal(entry.kind, 'assistant');
  if (entry.kind === 'assistant') {
    assert.deepEqual(entry.links, [link]);
  }
});

test('swipe-to-reply pulls Eevee messages right and user messages left', () => {
  const eeveeCfg = swipeReplyConfig(false);
  assert.deepEqual(eeveeCfg, { dir: 1, activeOffsetX: 20, failOffsetX: -10 });
  assert.deepEqual(swipeReplyDrag(40, eeveeCfg.dir, 52, 72), { raw: 40, dragX: 40 });
  assert.deepEqual(swipeReplyDrag(60, eeveeCfg.dir, 52, 72), { raw: 60, dragX: 54 });
  assert.deepEqual(swipeReplyDrag(300, eeveeCfg.dir, 52, 72), { raw: 300, dragX: 72 });
  assert.deepEqual(swipeReplyDrag(-30, eeveeCfg.dir, 52, 72), { raw: 0, dragX: 0 });
  assert.equal(shouldCommitSwipeReply(false, 30, 700, eeveeCfg.dir), true);
  assert.equal(shouldCommitSwipeReply(false, -30, -700, eeveeCfg.dir), false);

  const selfCfg = swipeReplyConfig(true);
  assert.deepEqual(selfCfg, { dir: -1, activeOffsetX: -20, failOffsetX: 10 });
  assert.deepEqual(swipeReplyDrag(-40, selfCfg.dir, 52, 72), { raw: 40, dragX: -40 });
  assert.deepEqual(swipeReplyDrag(-60, selfCfg.dir, 52, 72), { raw: 60, dragX: -54 });
  assert.deepEqual(swipeReplyDrag(-300, selfCfg.dir, 52, 72), { raw: 300, dragX: -72 });
  assert.deepEqual(swipeReplyDrag(30, selfCfg.dir, 52, 72), { raw: 0, dragX: 0 });
  assert.equal(shouldCommitSwipeReply(false, -30, -700, selfCfg.dir), true);
  assert.equal(shouldCommitSwipeReply(false, 30, 700, selfCfg.dir), false);
  assert.equal(shouldCommitSwipeReply(true, -10, 0, selfCfg.dir), true);
});

test('reply thread rows compute chronological dividers and gaps then reverse for inverted display', () => {
  const root = { id: 'a', role: 'assistant' as const, text: 'Want me to book it?' };
  const rows = buildReplyThreadRows(
    [
      eevee('a', 1_000),
      user('b', 2_000, { replyTo: root }),
      user('c', 3_000, { replyTo: root }),
      eevee('d', 4_000), // Eevee's unquoted answer right after a user reply belongs to the thread
      user('unrelated', 5_000),
      user('e', 5_000 + HOUR, { replyTo: root }),
    ],
    root,
  );

  // Inverted order: newest reply first so the list opens anchored at the bottom of long threads.
  assert.deepEqual(
    rows.map((r) => ({ id: r.entry.id, showDivider: r.showDivider, marginTop: r.marginTop })),
    [
      { id: 'e', showDivider: true, marginTop: 0 },
      { id: 'd', showDivider: false, marginTop: MESSAGE_GAP.newSender },
      { id: 'c', showDivider: false, marginTop: MESSAGE_GAP.sameSender },
      { id: 'b', showDivider: false, marginTop: MESSAGE_GAP.newSender },
      { id: 'a', showDivider: false, marginTop: 0 },
    ],
  );
});

test('reply thread falls back to the quoted root when the original message is not loaded', () => {
  const root = { id: 'old-root', role: 'user' as const, text: 'Earlier note' };
  const rows = buildReplyThreadRows([eevee('r1', 10_000, { replyTo: root })], root);
  assert.deepEqual(
    rows.map((r) => ({ id: r.entry.id, kind: r.entry.kind, text: r.entry.text })),
    [
      { id: 'r1', kind: 'assistant', text: 'r1' },
      { id: 'old-root', kind: 'user', text: 'Earlier note' },
    ],
  );
});

test('keyboard dock collapses bottom safe-area slack and never double-lifts with the photo tray', () => {
  const rest = restingInset(34, COMPOSER_GAP);
  assert.equal(rest, 26);
  assert.equal(restingInset(0, COMPOSER_GAP), 0);

  // Closed: rests at zero translation.
  assert.equal(dockTranslateY(0, 0, 0, rest), 0);
  // Mid-open: half the safe-area slack collapsed.
  assert.equal(dockTranslateY(168, 0, 0.5, rest), -155);
  // Fully open: hugs keyboard with no extra safe-area gap.
  assert.equal(dockTranslateY(336, 0, 1, rest), -310);
  // Progress clamps cleanly outside [0, 1].
  assert.equal(dockTranslateY(336, 0, 1.4, rest), -310);
  assert.equal(dockTranslateY(0, 0, -0.2, rest), 0);

  // Unified height uses max(keyboard, photo tray) so handoffs never double-lift.
  assert.equal(dockTranslateY(336, 300, 1, rest), -310);
  assert.equal(dockTranslateY(336, 360, 1, rest), -334);
  assert.equal(trayExtraPadding(336, 300, rest), 0);
  assert.equal(trayExtraPadding(336, 360, rest), 24);
  assert.equal(trayExtraPadding(0, 300, rest), 274);
  assert.equal(dockTargetLift(336, 300, rest), 310);
  assert.equal(dockTargetLift(336, 360, rest), 334);
  assert.equal(clampProgress(150, 300), 0.5);
  assert.equal(clampProgress(0, 300), 0);
  assert.equal(clampProgress(400, 300), 1);
});

test('voice call orb stage centers above composer, shrinks on short screens, and settles on drag or flick', () => {
  // Standard iPhone portrait (844pt tall, 114pt top header+inset, 90pt composer bottom).
  const portrait = computeMobileCallStageMetrics(844, 114, 90, 68, 164, 16);
  assert.equal(portrait.stageHeight, 640);
  assert.equal(portrait.floatingCenterY, 140);
  assert.equal(portrait.expandedCenterY, 410);
  assert.equal(portrait.travelY, 270);
  assert.equal(portrait.floatingScale, 68 / 164);
  assert.equal(portrait.expandedScale, 1);

  // Tight viewport with keyboard open: orb stays centered above keyboard and shrinks cleanly if needed.
  const keyboardOpen = computeMobileCallStageMetrics(844, 114, 380, 68, 164, 16);
  assert.equal(keyboardOpen.stageHeight, 350);
  assert.equal(keyboardOpen.expandedCenterY, 555);
  assert.equal(keyboardOpen.expandedScale, 1);

  const veryShort = computeMobileCallStageMetrics(420, 100, 180, 68, 164, 16);
  assert.equal(veryShort.stageHeight, 140);
  assert.equal(veryShort.expandedScale, 112 / 164);

  // Rubber-band passes [0, 1] through unchanged and resists gently outside bounds.
  assert.equal(rubberbandMobileCallProgress(0.4), 0.4);
  const over = rubberbandMobileCallProgress(1.5);
  assert.ok(over > 1 && over < 1.14, `expected damped overshoot, got ${over}`);
  const under = rubberbandMobileCallProgress(-0.5);
  assert.ok(under < 0 && under > -0.14, `expected damped undershoot, got ${under}`);

  // Expand / collapse decisions respect both drag distance and vertical flick velocity.
  assert.equal(shouldExpandMobileCallStage(0.1, -600, false), true);
  assert.equal(shouldExpandMobileCallStage(0.9, 600, true), false);
  assert.equal(shouldExpandMobileCallStage(0.4, 0, false), true);
  assert.equal(shouldExpandMobileCallStage(0.2, 0, false), false);
  assert.equal(shouldExpandMobileCallStage(0.8, 0, true), true);
  assert.equal(shouldExpandMobileCallStage(0.6, 0, true), false);
});

test('bootstrap cache fingerprints tokens deterministically and trims payloads for fast cold launch', () => {
  const h1 = fingerprintToken('session-token-a');
  const h2 = fingerprintToken('session-token-b');
  assert.equal(h1, fingerprintToken('session-token-a'));
  assert.notEqual(h1, h2);
  assert.ok(!h1.includes('session-token'));

  const manyMessages = Array.from({ length: MAX_CACHED_MESSAGES + 15 }, (_, i) => ({
    id: `m-${i}`,
    role: 'user' as const,
    text: `msg ${i}`,
    at: i + 1,
  }));
  const manyTasks = Array.from({ length: MAX_CACHED_TASKS + 8 }, (_, i) => ({
    id: `t-${i}`,
    description: `task ${i}`,
    status: 'completed' as const,
    createdAt: i + 1,
    updatedAt: i + 1,
  }));
  const compact = compactBootstrapForCache({
    user: { id: 'u1', email: 'a@b.com', name: 'A', image: null },
    messages: manyMessages,
    hasMoreMessages: true,
    activeTurn: { messageId: 'm-1', replyId: 'r-1', status: 'running', startedAt: 10 },
    tasks: manyTasks,
    inputs: [],
    mcpConnections: [],
  });
  assert.equal(compact.messages.length, MAX_CACHED_MESSAGES);
  assert.equal(compact.messages[0]?.id, 'm-15');
  assert.equal(compact.tasks.length, MAX_CACHED_TASKS);
  assert.equal(compact.activeTurn, null);
});
