import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DesktopClientAction, DesktopContext } from '@eevee/shared';
import type { BackendClient } from '../src/backend-client.js';
import { ChatService, parseGeminiSseChunk } from '../src/chat/service.js';
import { ChatStore } from '../src/chat/store.js';
import type { ChatAttachment } from '../src/chat/types.js';
import { loadDesktopConfig } from '../src/config.js';
import {
  ActiveWindowTracker,
  buildMacDetailScript,
  parseLsappinfo,
  parseMacDetailOutput,
  parseWindowsForegroundOutput,
  readFrontmostApp,
  type ActiveWindowInfo,
  type ExecText,
} from '../src/context/active-window.js';
import {
  buildDesktopContext,
  buildScreenDescriptionRequest,
  detectDesktopIntent,
  executeDesktopLocalTool,
  extractGeminiText,
  readClipboardSnapshot,
  writeClipboardText,
  type ClipboardLike,
  type DesktopToolDeps,
} from '../src/context/desktop-context.js';
import { DesktopStore, type SecretCipher } from '../src/secrets.js';

function makeClipboard(initial = ''): ClipboardLike & { value: string } {
  const cb = {
    value: initial,
    readText: async () => cb.value,
    writeText: async (text: string) => {
      cb.value = text;
    },
    has: async () => false,
  };
  return cb;
}

const LSAPPINFO_CHROME = `"Google Chrome" ASN:0x0-0x1d01d:
    bundleID="com.google.Chrome"
    bundle path="/Applications/Google Chrome.app"
    executable path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    pid = 715 type="Foreground" flavor=3 Version="131.0.6778.86" fileType="APPL" creator="rimZ" Arch=ARM64
`;

test('parseLsappinfo reads app name, bundle id and pid', () => {
  assert.deepEqual(parseLsappinfo(LSAPPINFO_CHROME), {
    app: 'Google Chrome',
    bundleId: 'com.google.Chrome',
    pid: 715,
  });
  assert.deepEqual(parseLsappinfo('"LSDisplayName"="Notes"'), { app: 'Notes' });
  assert.equal(parseLsappinfo(''), null);
});

test('buildMacDetailScript asks browsers for tab title and URL, other apps for the window title', () => {
  const chrome = buildMacDetailScript({ bundleId: 'com.google.Chrome', pid: 715 });
  assert.match(chrome ?? '', /tell application id "com\.google\.Chrome"/);
  assert.match(chrome ?? '', /URL of t/);
  const safari = buildMacDetailScript({ bundleId: 'com.apple.Safari' });
  assert.match(safari ?? '', /URL of front document/);
  const other = buildMacDetailScript({ bundleId: 'com.microsoft.VSCode', pid: 42 });
  assert.match(other ?? '', /System Events/);
  assert.match(other ?? '', /unix id is 42/);
  assert.equal(buildMacDetailScript({}), null);

  assert.deepEqual(parseMacDetailOutput('Pull requests · eevee\nhttps://github.com/handlemotion/eevee/pulls\n'), {
    windowTitle: 'Pull requests · eevee',
    url: 'https://github.com/handlemotion/eevee/pulls',
  });
  assert.deepEqual(parseMacDetailOutput('main.ts — eevee'), { windowTitle: 'main.ts — eevee' });
  assert.deepEqual(parseMacDetailOutput('Title\njavascript:alert(1)'), { windowTitle: 'Title' });
});

test('parseWindowsForegroundOutput splits name, pid and title', () => {
  assert.deepEqual(parseWindowsForegroundOutput('Visual Studio Code\t4321\tmain.ts - eevee\r\n'), {
    app: 'Visual Studio Code',
    pid: 4321,
    windowTitle: 'main.ts - eevee',
  });
  assert.equal(parseWindowsForegroundOutput('garbage'), null);
});

test('readFrontmostApp on macOS uses lsappinfo only (no AppleScript prompt)', async () => {
  const calls: string[] = [];
  const exec: ExecText = async (file, args) => {
    calls.push([file, ...args].join(' '));
    if (args[0] === 'front') return 'ASN:0x0-0x1d01d:\n';
    return LSAPPINFO_CHROME;
  };
  const info = await readFrontmostApp({ platform: 'darwin', exec, now: () => 1000 });
  assert.deepEqual(info, { app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 715, sampledAt: 1000 });
  assert.deepEqual(calls, ['/usr/bin/lsappinfo front', '/usr/bin/lsappinfo info ASN:0x0-0x1d01d:']);

  const failing: ExecText = async () => {
    throw new Error('not found');
  };
  assert.equal(await readFrontmostApp({ platform: 'darwin', exec: failing }), null);
});

test('ActiveWindowTracker ignores Eevee itself and fills in title and URL on demand', async () => {
  let now = 10_000;
  let ownFocused = false;
  const reads: ActiveWindowInfo[] = [
    { app: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 715, sampledAt: now },
    { app: 'Eevee', bundleId: 'com.handlemotion.eevee', pid: 1, sampledAt: now },
  ];
  let detailCalls = 0;
  const tracker = new ActiveWindowTracker({
    platform: 'darwin',
    pollIntervalMs: 0,
    now: () => now,
    isOwnAppFocused: () => ownFocused,
    isOwnApp: (info) => info.bundleId === 'com.handlemotion.eevee',
    readFrontmost: async () => reads.shift() ?? null,
    readDetails: async () => {
      detailCalls += 1;
      return { windowTitle: 'Fix login bug · PR #54', url: 'https://github.com/handlemotion/eevee/pull/54' };
    },
  });

  await tracker.sample();
  await tracker.sample(); // Eevee comes to the front: keep Chrome.
  assert.equal(tracker.peek()?.app, 'Google Chrome');

  ownFocused = true; // While Eevee has focus, no new sample is taken.
  const current = await tracker.current();
  assert.equal(current?.app, 'Google Chrome');
  assert.equal(current?.windowTitle, 'Fix login bug · PR #54');
  assert.equal(current?.url, 'https://github.com/handlemotion/eevee/pull/54');
  assert.equal(detailCalls, 1);

  now += 11 * 60_000; // Stale context is not shared as "right now".
  assert.equal(await tracker.current(), null);
});

test('ActiveWindowTracker.current never waits longer than its timeout', async () => {
  const tracker = new ActiveWindowTracker({
    platform: 'darwin',
    pollIntervalMs: 0,
    isOwnAppFocused: () => false,
    isOwnApp: () => false,
    readFrontmost: async () => ({ app: 'Slack', pid: 9, sampledAt: Date.now() }),
    readDetails: () => new Promise(() => undefined), // e.g. blocked on a permission prompt
  });
  const started = Date.now();
  const current = await tracker.current(50);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(current?.app, 'Slack');
  assert.equal(current?.windowTitle, undefined);
});

test('detectDesktopIntent gates the clipboard and screenshots on what the user said', () => {
  assert.deepEqual(detectDesktopIntent('summarize what I just copied'), { clipboard: true, screen: false });
  assert.deepEqual(detectDesktopIntent('save the link I copied'), { clipboard: true, screen: false });
  assert.deepEqual(detectDesktopIntent("what's on my clipboard?"), { clipboard: true, screen: false });
  assert.deepEqual(detectDesktopIntent('look at this'), { clipboard: false, screen: true });
  assert.deepEqual(detectDesktopIntent('can you fix this error'), { clipboard: false, screen: true });
  assert.deepEqual(detectDesktopIntent('what am I looking at?'), { clipboard: false, screen: true });
  assert.deepEqual(detectDesktopIntent("what's this?"), { clipboard: false, screen: true });
  assert.deepEqual(detectDesktopIntent('what is the weather tomorrow'), { clipboard: false, screen: false });
  assert.deepEqual(detectDesktopIntent('copy that reply'), { clipboard: false, screen: false });
  assert.deepEqual(detectDesktopIntent(''), { clipboard: false, screen: false });
  // A message that already carries the pasted error does not need a screenshot.
  const pasted = `fix this error: ${'TypeError: cannot read properties of undefined (reading "map") at render '.repeat(3)}`;
  assert.equal(detectDesktopIntent(pasted).screen, false);
});

test('readClipboardSnapshot truncates long text and writeClipboardText validates input', async () => {
  const cb = makeClipboard('a'.repeat(50));
  const snap = await readClipboardSnapshot(cb, 10);
  assert.equal(snap.text, 'a'.repeat(10));
  assert.equal(snap.truncated, true);
  assert.equal(snap.charCount, 50);

  assert.deepEqual(await writeClipboardText(cb, 'https://eevee.work'), { ok: true, chars: 18 });
  assert.equal(cb.value, 'https://eevee.work');
  assert.equal((await writeClipboardText(cb, '')).ok, false);
  assert.equal((await writeClipboardText(cb, 42)).ok, false);
  assert.equal(cb.value, 'https://eevee.work');

  const broken: ClipboardLike = {
    readText: async () => {
      throw new Error('denied');
    },
    writeText: async () => {
      throw new Error('denied');
    },
  };
  assert.equal((await readClipboardSnapshot(broken)).text, '');
  assert.deepEqual(await writeClipboardText(broken, 'x'), { ok: false, error: 'denied' });
});

test('buildDesktopContext sends text metadata and clipboard only when given', () => {
  const window: ActiveWindowInfo = {
    app: 'Google Chrome',
    windowTitle: 'Stripe Dashboard',
    url: 'https://dashboard.stripe.com/payments',
    bundleId: 'com.google.Chrome',
    pid: 715,
    sampledAt: 1234,
  };
  assert.deepEqual(buildDesktopContext({ window, capabilities: ['set_clipboard'] }), {
    app: 'Google Chrome',
    windowTitle: 'Stripe Dashboard',
    url: 'https://dashboard.stripe.com/payments',
    capturedAt: 1234,
    capabilities: ['set_clipboard'],
  });
  const withClip = buildDesktopContext({
    window: null,
    clipboard: { text: 'hello', truncated: true, charCount: 9000, hasImage: false },
  });
  assert.deepEqual(withClip, { clipboardText: 'hello', clipboardTruncated: true });
  assert.equal(buildDesktopContext({}), undefined);
});

function makeToolDeps(overrides: Partial<DesktopToolDeps> = {}): DesktopToolDeps & { clipboard: ReturnType<typeof makeClipboard> } {
  return {
    clipboard: makeClipboard('https://example.com/article'),
    getActiveWindow: async () => ({ app: 'Safari', windowTitle: 'Example', url: 'https://example.com', sampledAt: 1 }),
    captureScreen: async () => ({ id: 's', name: 'Screen', mimeType: 'image/png', dataBase64: 'iVBOR', kind: 'screen' }),
    describeScreen: async (_img, q) => `Saw: ${q ?? 'nothing asked'}`,
    ...overrides,
  } as DesktopToolDeps & { clipboard: ReturnType<typeof makeClipboard> };
}

test('executeDesktopLocalTool runs clipboard, active window and on-demand screen tools', async () => {
  const deps = makeToolDeps();
  assert.deepEqual(await executeDesktopLocalTool('get_clipboard', {}, deps), {
    isError: false,
    result: { text: 'https://example.com/article', truncated: false, charCount: 27 },
  });
  assert.deepEqual(await executeDesktopLocalTool('set_clipboard', { text: 'Thanks, see you Thursday!' }, deps), {
    isError: false,
    result: { ok: true, chars: 25 },
  });
  assert.equal(deps.clipboard.value, 'Thanks, see you Thursday!');
  assert.equal((await executeDesktopLocalTool('set_clipboard', {}, deps))?.isError, true);
  assert.deepEqual(await executeDesktopLocalTool('get_active_window', {}, deps), {
    isError: false,
    result: { app: 'Safari', windowTitle: 'Example', url: 'https://example.com' },
  });
  assert.deepEqual(await executeDesktopLocalTool('capture_screen', { question: 'what is this error?' }, deps), {
    isError: false,
    result: { description: 'Saw: what is this error?' },
  });
  assert.equal(await executeDesktopLocalTool('web_search', {}, deps), null);

  deps.clipboard.value = '';
  const empty = await executeDesktopLocalTool('get_clipboard', {}, deps);
  assert.equal(empty?.result.empty, true);

  const noScreen = makeToolDeps({ captureScreen: async () => null });
  const failed = await executeDesktopLocalTool('capture_screen', {}, noScreen);
  assert.equal(failed?.isError, true);
  assert.match(String(failed?.result.error), /Screen Recording/);
});

test('screen description request carries the screenshot and response text is extracted', () => {
  const req = buildScreenDescriptionRequest({ mimeType: 'image/png', dataBase64: 'iVBOR' }, '  why is the build red? ');
  const parts = (req.contents[0] as { parts: Array<Record<string, unknown>> }).parts;
  assert.equal(parts[0]!.text, 'why is the build red?');
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: 'iVBOR' } });
  assert.equal(
    extractGeminiText({
      candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'The test ' }, { text: 'failed.' }] } }],
    }),
    'The test failed.',
  );
  assert.equal(extractGeminiText({}), '');
});

test('parseGeminiSseChunk reads set_clipboard and tv_control client actions from eeveeMeta', () => {
  const parsed = parseGeminiSseChunk(
    'data: {"eeveeMeta":{"startedTasks":[],"clientActions":[{"type":"set_clipboard","text":"See you at 3"},{"type":"tv_control","action":"launch_app","app":"netflix"},{"type":"rm_rf","text":"/"}]}}\n',
  );
  assert.deepEqual(parsed.clientActions, [
    { type: 'set_clipboard', text: 'See you at 3' },
    { type: 'tv_control', action: 'launch_app', app: 'netflix' },
  ]);
});

test('ChatService sends desktop context with cloud chat turns and applies client actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eevee-desktop-context-'));
  try {
    const cipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(text, 'utf8'),
      decryptString: (buf) => buf.toString('utf8'),
    };
    const chatStore = new ChatStore(dir);
    const desktopStore = new DesktopStore({ userDataDir: dir, cipher, defaults: loadDesktopConfig(), env: {} });
    desktopStore.saveCloudSession({ token: 'tok', email: 'a@b.com', name: 'Test' });

    let sentContext: DesktopContext | undefined;
    let sentMessageId = '';
    const backend = new Proxy(
      {
        sendDurableChatMessage: async (input: { id: string; text: string; desktopContext?: DesktopContext }) => {
          sentContext = input.desktopContext;
          sentMessageId = input.id;
          return {
            ok: true as const,
            status: 'accepted' as const,
            message: { id: input.id, role: 'user' as const, text: input.text, at: Date.now() },
            turn: { id: 'turn-ctx', userMessageId: input.id, replyId: 'reply-ctx', status: 'queued' as const },
          };
        },
      },
      {
        get: (target, prop) =>
          prop in target ? target[prop as keyof typeof target] : async () => ({ ok: true, messages: [] }),
      },
    ) as unknown as BackendClient;

    const applied: DesktopClientAction[] = [];
    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => backend,
      onStateChange: () => undefined,
      onClientActions: (actions) => applied.push(...actions),
    });

    const attachments: ChatAttachment[] = [];
    await service.sendChatMessage({
      text: 'copy a reply saying thursday works',
      thinking: 'auto',
      attachments,
      desktopContext: Promise.resolve({ app: 'Slack', windowTitle: 'Alex (DM)', capabilities: ['set_clipboard'] }),
    });

    // Simulate server delivering the durable reply and client action over the chat WebSocket.
    (service as unknown as { handleSyncEvent: (ev: Record<string, unknown>) => void }).handleSyncEvent({
      type: 'chat.upsert',
      messages: [{ id: 'reply-ctx', role: 'assistant', text: 'Copied it.', source: 'text', at: Date.now() + 10 }],
    });
    (service as unknown as { handleSyncEvent: (ev: Record<string, unknown>) => void }).handleSyncEvent({
      type: 'chat.turn',
      status: 'completed',
      messageId: sentMessageId,
      replyId: 'reply-ctx',
      clientActions: [{ type: 'set_clipboard', text: 'Sounds good, Thursday works.' }],
    });

    assert.deepEqual(sentContext, { app: 'Slack', windowTitle: 'Alex (DM)', capabilities: ['set_clipboard'] });
    assert.deepEqual(applied, [{ type: 'set_clipboard', text: 'Sounds good, Thursday works.' }]);
    const last = chatStore.list().at(-1);
    assert.equal(last?.kind === 'assistant' ? last.text : '', 'Copied it.');
    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
