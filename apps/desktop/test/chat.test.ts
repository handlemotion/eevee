import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BackendClient } from '../src/backend-client.js';
import { ChatService, parseGeminiSseChunk } from '../src/chat/service.js';
import { ChatStore } from '../src/chat/store.js';
import type { ChatStateSnapshot } from '../src/chat/types.js';
import { loadDesktopConfig } from '../src/config.js';
import { renderChatMarkdown } from '../src/renderer/chat-markdown.js';
import { DesktopStore, type SecretCipher } from '../src/secrets.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'eevee-chat-test-'));
}

function makeCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text, 'utf8'),
    decryptString: (buf) => buf.toString('utf8'),
  };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('ChatStore persists entries, caps at 500, isolates context after divider, and normalizes stale streaming', () => {
  const dir = makeTempDir();
  try {
    const store = new ChatStore(dir);
    store.append({
      id: 'u1',
      kind: 'user',
      text: 'Old question',
      at: 1000,
      source: 'text',
      mode: 'chat',
    });
    store.append({
      id: 'a1',
      kind: 'assistant',
      text: 'Old answer',
      at: 1001,
      source: 'text',
      streaming: true,
    });
    store.insertContextDivider('Fresh context');
    store.append({
      id: 'u2',
      kind: 'user',
      text: 'New question',
      at: 2000,
      source: 'voice',
      mode: 'chat',
    });

    // Reload from disk verifies persistence and stale streaming normalization
    const reloaded = new ChatStore(dir);
    const a1 = reloaded.getById('a1');
    assert.ok(a1 && a1.kind === 'assistant');
    assert.equal(a1.streaming, false);

    const context = reloaded.getRecentContextTurns(20);
    assert.equal(context.length, 1);
    assert.deepEqual(context[0], { id: 'u2', role: 'user', text: 'New question' });

    // Verify 500-entry cap
    for (let i = 0; i < 510; i++) {
      reloaded.append({
        id: `bulk-${i}`,
        kind: 'user',
        text: `msg ${i}`,
        at: 3000 + i,
        source: 'text',
        mode: 'chat',
      });
    }
    assert.equal(reloaded.list().length, 500);
    assert.equal(reloaded.list()[0]?.id, 'bulk-10');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseGeminiSseChunk extracts text deltas, search queries, startedTasks, and preserves incomplete trailing lines', () => {
  const input =
    'data: {"candidates":[{"content":{"parts":[{"text":"Hello "} ]}}]}\n\n' +
    'data: {"candidates":[{"content":{"parts":[{"text":"world"}]},"groundingMetadata":{"webSearchQueries":["eevee weather"]}}],"eeveeMeta":{"startedTasks":[{"taskId":"t-9","description":"Deploy site","target":"cloud","status":"provisioning"}]}}\n' +
    'data: {"candidates":[{"partial":true';

  const parsed = parseGeminiSseChunk(input);
  assert.equal(parsed.textDelta, 'Hello world');
  assert.deepEqual(parsed.searchQueries, ['eevee weather']);
  assert.deepEqual(parsed.startedTasks, [
    { taskId: 't-9', description: 'Deploy site', target: 'cloud', status: 'provisioning' },
  ]);
  assert.equal(parsed.remainder, 'data: {"candidates":[{"partial":true');
});

test('ChatService streams chat replies via helium medium (with fallback) and groups voice turns into a Call Card', async () => {
  const dir = makeTempDir();
  try {
    const chatStore = new ChatStore(dir);
    const desktopStore = new DesktopStore({
      userDataDir: dir,
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    desktopStore.saveApiKey('test-gemini-key');

    const snapshots: ChatStateSnapshot[] = [];
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      seenBodies.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hi "}]}}]}\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"there!"}]},"groundingMetadata":{"webSearchQueries":["greeting"]}}]}\n',
      ]);
    };

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => new BackendClient('http://127.0.0.1:0'),
      onStateChange: (snap) => snapshots.push(snap),
      fetchImpl: mockFetch,
    });

    await service.sendChatMessage({ text: 'Hey Eevee', thinking: 'auto' });

    assert.equal(seenBodies.length, 1);
    assert.match(seenBodies[0]!.url, /models\/gemini-helium:streamGenerateContent/);
    assert.deepEqual(
      (seenBodies[0]!.body.generationConfig as { thinkingConfig?: { thinkingLevel?: string } })?.thinkingConfig,
      { thinkingLevel: 'medium' },
    );

    const entries = chatStore.list();
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.kind, 'user');
    assert.equal(entries[1]?.kind, 'assistant');
    if (entries[1]?.kind === 'assistant') {
      assert.equal(entries[1].text, 'Hi there!');
      assert.equal(entries[1].streaming, false);
      assert.equal(entries[1].traces?.length, 1);
      assert.equal(entries[1].traces?.[0]?.label, 'Searched: greeting');
    }
    const streamingAssistants = snapshots
      .map((s) => s.entries.find((e) => e.kind === 'assistant'))
      .filter((e): e is Extract<ChatEntry, { kind: 'assistant' }> => e?.kind === 'assistant' && Boolean(e.streaming));
    assert.ok(streamingAssistants.length > 0);
    assert.ok(streamingAssistants.every((e) => e.text === ''));

    // Voice call lifecycle: turns are grouped inside a single CallChatEntry, not raw text bubbles.
    service.setVoiceState('live', false);
    service.appendVoiceTurn('user', 'Hey what is the weather?');
    service.appendVoiceTurn('model', 'Sunny and 72.');
    const activeCall = chatStore.list().at(-1);
    assert.equal(activeCall?.kind, 'call');
    if (activeCall?.kind === 'call') {
      assert.equal(activeCall.status, 'active');
      assert.equal(activeCall.turns.length, 2);
    }

    // Ending the call finalizes it with a summary and keeps raw turns out of text context.
    service.setVoiceState('idle', false);
    const finalizedCall = chatStore.list().at(-1);
    assert.equal(finalizedCall?.kind, 'call');
    if (finalizedCall?.kind === 'call') {
      assert.equal(finalizedCall.status, 'ended');
      assert.ok(typeof finalizedCall.endedAt === 'number');
      assert.equal(finalizedCall.summary, 'Hey what is the weather?');
      assert.equal(finalizedCall.turns.length, 2);

      // Call transcript turns do not pollute text chat context
      const ctx = chatStore.getRecentContextTurns(20);
      assert.equal(ctx.length, 2);

      // Dismissing an unwanted call deletes it cleanly
      service.deleteEntry(finalizedCall.id);
      assert.equal(chatStore.getById(finalizedCall.id), undefined);
    }

    // Accidental empty call (live -> idle with zero turns) is automatically discarded.
    const countBefore = chatStore.list().length;
    service.setVoiceState('live', false);
    service.setVoiceState('idle', false);
    assert.equal(chatStore.list().length, countBefore);

    // A failed call reaches the chat window with its reason, and the next call clears it.
    service.setVoiceError('Could not create session');
    service.setVoiceState('error', false);
    assert.equal(service.getSnapshot().voiceError?.message, 'Could not create session');
    service.setVoiceState('connecting', false);
    assert.equal(service.getSnapshot().voiceError, undefined);

    assert.ok(snapshots.length >= 2);
    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatService creates cloud task, polls until completed, and supports cancelling', async () => {
  const dir = makeTempDir();
  try {
    const chatStore = new ChatStore(dir);
    const desktopStore = new DesktopStore({
      userDataDir: dir,
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    desktopStore.saveCloudSession({ token: 'tok-123', email: 'a@b.com', name: 'Test' });

    let pollCount = 0;
    let cancelledTaskId: string | undefined;
    const mockBackend = {
      createTask: async () => ({ taskId: 'task-1', status: 'provisioning', target: 'cloud' as const }),
      getTask: async (id: string) => {
        pollCount += 1;
        if (id === 'task-1') {
          return {
            task: {
              id: 'task-1',
              sessionId: 'desktop-chat',
              description: 'Run build',
              status: pollCount >= 2 ? 'completed' : 'running',
              target: 'cloud' as const,
              stdout: pollCount >= 2 ? 'All green' : '',
              createdAt: 1000,
              updatedAt: 1000 + pollCount * 10,
              finishedAt: pollCount >= 2 ? 1200 : null,
            },
          };
        }
        return {
          task: {
            id,
            sessionId: 'desktop-chat',
            description: 'Cancel me',
            status: 'running',
            target: 'cloud' as const,
            createdAt: 1000,
            updatedAt: 1000,
          },
        };
      },
      cancelTask: async (id: string) => {
        cancelledTaskId = id;
        return { ok: true };
      },
    } as unknown as BackendClient;

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => mockBackend,
      onStateChange: () => undefined,
      taskPollIntervalMs: 15,
    });

    await service.sendTask({ description: 'Run build' });
    await new Promise((resolve) => setTimeout(resolve, 90));

    const taskEntry = chatStore.list().find((e) => e.kind === 'task');
    assert.ok(taskEntry && taskEntry.kind === 'task');
    assert.equal(taskEntry.status, 'completed');
    assert.equal(taskEntry.output, 'All green');

    // Cancel flow
    await service.sendTask({ description: 'Cancel me' });
    const secondTask = chatStore.list().filter((e) => e.kind === 'task')[1];
    assert.ok(secondTask && secondTask.kind === 'task');
    await service.cancelTask(secondTask.id);
    const updatedSecond = chatStore.getById(secondTask.id);
    assert.ok(updatedSecond && updatedSecond.kind === 'task');
    assert.equal(updatedSecond.status, 'cancelled');
    assert.equal(cancelledTaskId, 'task-1');

    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderChatMarkdown escapes XSS and renders code blocks, inline code, links, and lists', () => {
  const html = renderChatMarkdown(
    'Hello <script>alert(1)</script> **friend**\n\n' +
      'See [docs](https://example.com) and [bad](javascript:alert(1)).\n\n' +
      '- item `one`\n- item two\n\n' +
      '```ts\nconst x = 1 < 2;\n```',
  );
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<strong>friend</strong>'));
  assert.ok(html.includes('data-external-href="https://example.com"'));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes('<ul><li>item <code>one</code></li><li>item two</li></ul>'));
  assert.ok(html.includes('const x = 1 &lt; 2;'));
  assert.ok(html.includes('class="md-code-copy"'));
});

test('ChatService.syncFromCloud merges remote web messages chronologically and backfills valid local messages', async () => {
  const dir = makeTempDir();
  try {
    const chatStore = new ChatStore(dir);
    chatStore.append({
      id: 'local-u1',
      kind: 'user',
      text: 'from desktop',
      at: 1000,
      source: 'text',
      mode: 'chat',
    });
    chatStore.append({
      id: 'local-err',
      kind: 'assistant',
      text: '',
      at: 1001,
      source: 'text',
      error: '500 boom',
    });

    const desktopStore = new DesktopStore({
      userDataDir: dir,
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    desktopStore.saveCloudSession({ token: 'tok-sync', email: 'a@b.com', name: 'Test' });

    const pushed: Array<{ id: string; role: string; text: string }> = [];
    const mockBackend = {
      listChatMessages: async () => ({
        messages: [
          { id: 'web-u1', role: 'user' as const, text: 'from web', source: 'text' as const, at: 2000 },
          { id: 'web-a1', role: 'assistant' as const, text: 'reply on web', source: 'text' as const, at: 2005 },
        ],
      }),
      saveChatMessages: async (msgs: Array<{ id: string; role: string; text: string }>) => {
        pushed.push(...msgs);
        return { ok: true, count: msgs.length };
      },
    } as unknown as BackendClient;

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => mockBackend,
      onStateChange: () => undefined,
    });

    await service.syncFromCloud({ backfillLocal: true });

    const ids = chatStore.list().map((e) => e.id);
    assert.deepEqual(ids, ['local-u1', 'local-err', 'web-u1', 'web-a1']);
    // Only valid non-error local messages should be backfilled to D1.
    assert.deepEqual(
      pushed.map((m) => m.id),
      ['local-u1'],
    );
    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatService.syncFromCloud merges cloud tasks without duplicating local tasks and polls active ones', async () => {
  const dir = makeTempDir();
  try {
    const chatStore = new ChatStore(dir);
    chatStore.append({
      id: 'local-entry-1',
      kind: 'task',
      taskId: 'cloud-t1',
      description: 'Already local',
      target: 'cloud',
      status: 'running',
      createdAt: 1000,
      updatedAt: 1000,
    });

    const desktopStore = new DesktopStore({
      userDataDir: dir,
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    desktopStore.saveCloudSession({ token: 'tok-tasks', email: 'a@b.com', name: 'Test' });

    let polledTaskId: string | undefined;
    const mockBackend = {
      listChatMessages: async () => ({ messages: [] }),
      listTasks: async () => ({
        tasks: [
          {
            id: 'cloud-t1',
            sessionId: 'desktop-chat',
            description: 'Already local',
            status: 'completed',
            target: 'cloud' as const,
            stdout: 'Finished on server',
            createdAt: 1000,
            updatedAt: 1500,
            finishedAt: 1500,
          },
          {
            id: 'web-t2',
            sessionId: 'web-chat',
            description: 'Search the user\'s "chow mein" emails',
            status: 'running',
            target: 'cloud' as const,
            createdAt: 2000,
            updatedAt: 2000,
          },
        ],
      }),
      getTask: async (id: string) => {
        polledTaskId = id;
        return {
          task: {
            id,
            sessionId: 'web-chat',
            description: 'Search the user\'s "chow mein" emails',
            status: 'completed',
            target: 'cloud' as const,
            stdout: 'Found 3 emails',
            createdAt: 2000,
            updatedAt: 2500,
            finishedAt: 2500,
          },
        };
      },
    } as unknown as BackendClient;

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => mockBackend,
      onStateChange: () => undefined,
      taskPollIntervalMs: 15,
    });

    await service.syncFromCloud();

    const tasks = chatStore.list().filter((e) => e.kind === 'task');
    assert.equal(tasks.length, 2);
    const localUpdated = tasks.find((t) => t.taskId === 'cloud-t1');
    assert.ok(localUpdated);
    assert.equal(localUpdated.id, 'local-entry-1');
    assert.equal(localUpdated.status, 'completed');
    assert.equal(localUpdated.output, 'Finished on server');

    const syncedFromWeb = tasks.find((t) => t.taskId === 'web-t2');
    assert.ok(syncedFromWeb);
    assert.equal(syncedFromWeb.id, 'task-web-t2');
    assert.equal(syncedFromWeb.status, 'running');

    // Active synced task should automatically poll to completion
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(polledTaskId, 'web-t2');
    const afterPoll = chatStore.getById('task-web-t2');
    assert.ok(afterPoll && afterPoll.kind === 'task');
    assert.equal(afterPoll.status, 'completed');
    assert.equal(afterPoll.output, 'Found 3 emails');

    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatService uploads desktop attachments to the server bucket, saves meta.images, and streams attachmentIds', async () => {
  const dir = makeTempDir();
  try {
    const chatStore = new ChatStore(dir);
    const desktopStore = new DesktopStore({
      userDataDir: dir,
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    desktopStore.saveCloudSession({
      token: 'tok-123',
      user: { id: 'u-1', email: 'rodrigo@handlemotion.com', name: 'Rodrigo' },
    });

    const uploaded: Array<{ messageId?: string; name?: string; mimeType: string; size: number }> = [];
    const savedBatches: Array<Array<Record<string, unknown>>> = [];
    let streamMessages: unknown[] = [];

    const mockBackend = {
      uploadChatAttachment: async (input: { messageId?: string; name?: string; mimeType: string; bytes: Uint8Array }) => {
        uploaded.push({
          messageId: input.messageId,
          name: input.name,
          mimeType: input.mimeType,
          size: input.bytes.byteLength,
        });
        return {
          attachment: {
            id: 'att-r2-1',
            title: input.name ?? 'Image',
            mimeType: input.mimeType,
            attachmentId: 'att-r2-1',
            sizeBytes: input.bytes.byteLength,
          },
        };
      },
      saveChatMessages: async (messages: Array<Record<string, unknown>>) => {
        savedBatches.push(messages);
        if (savedBatches.length === 1) throw new Error('transient network error');
        return { ok: true, count: messages.length };
      },
      ingestSessionMemory: async () => ({ accepted: true }),
      streamChat: async (
        input: { messages: unknown[] },
        onDelta: (delta: string, queries: string[]) => void,
        _signal?: AbortSignal,
        _fetchImpl?: typeof fetch,
        onOpen?: () => void,
      ) => {
        streamMessages = input.messages;
        onOpen?.();
        onDelta('Nice photo!', []);
      },
    } as unknown as BackendClient;

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => mockBackend,
      onStateChange: () => undefined,
    });

    await service.sendChatMessage({
      text: '',
      thinking: 'auto',
      attachments: [
        {
          id: 'local-1',
          name: 'desk.png',
          mimeType: 'image/png',
          dataBase64: Buffer.from([137, 80, 78, 71]).toString('base64'),
          kind: 'image',
        },
      ],
    });

    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0]!.mimeType, 'image/png');
    assert.equal(uploaded[0]!.size, 4);

    // Stream received attachmentIds instead of re-sending base64 bytes.
    const lastTurn = streamMessages.at(-1) as { attachmentIds?: string[]; attachments?: unknown[] };
    assert.deepEqual(lastTurn.attachmentIds, ['att-r2-1']);
    assert.equal(lastTurn.attachments, undefined);

    // Because the first saveChatMessages threw, the post-reply save retried with meta.images intact.
    assert.equal(savedBatches.length, 2);
    const retriedUserMsg = savedBatches[1]![0] as { meta?: { images?: Array<{ attachmentId: string }> } };
    assert.equal(retriedUserMsg.meta?.images?.[0]?.attachmentId, 'att-r2-1');

    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop durable outbox holds Sending (clock) across network drops with no error bubble and delivers on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eevee-durable-outbox-'));
  try {
    const chatStore = new ChatStore(dir);
    const desktopStore = {
      getCloudSession: () => ({ token: 'tok', user: { id: 'u1', email: 'a@b.com', name: 'A' } }),
      getOrCreateDeviceId: () => 'mac-1',
      getApiKey: () => ({}),
      getSettings: () => ({ systemInstruction: '' }),
    } as unknown as DesktopStore;

    let attempts = 0;
    const deliveredIds: string[] = [];
    const mockBackend = {
      sendDurableChatMessage: async (input: { id: string; text: string }) => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('fetch failed: The network connection was lost.');
        }
        deliveredIds.push(input.id);
        return {
          ok: true as const,
          status: 'accepted' as const,
          message: { id: input.id, role: 'user' as const, text: input.text, at: Date.now() },
          turn: { id: 'turn-1', userMessageId: input.id, replyId: 'reply-1', status: 'queued' as const },
        };
      },
      listChatMessages: async () => ({ messages: [], activeTurn: null }),
      listTasks: async () => ({ tasks: [] }),
    } as unknown as BackendClient;

    const snapshots: Array<{ receiptPhase?: string; errorCount: number }> = [];
    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => mockBackend,
      onStateChange: (snap) => {
        snapshots.push({
          receiptPhase: snap.receipt?.phase,
          errorCount: snap.entries.filter((e) => e.kind === 'assistant' && Boolean(e.error)).length,
        });
      },
    });

    await service.sendChatMessage({ text: 'Ship it', thinking: 'auto' });

    // First attempt hit network loss: item remains persisted in outbox, receipt stays 'sending', ZERO error bubbles!
    assert.equal(attempts, 1);
    assert.equal(chatStore.listOutbox().length, 1);
    assert.equal(service.getSnapshot().receipt?.phase, 'sending');
    assert.ok(snapshots.every((s) => s.errorCount === 0));

    // Network comes back (e.g. WS reconnect / flushOutbox(true)): delivers cleanly, clears outbox, moves to 'sent'!
    await service.flushOutbox(true);
    assert.equal(attempts, 2);
    assert.equal(deliveredIds.length, 1);
    assert.equal(chatStore.listOutbox().length, 0);
    assert.equal(service.getSnapshot().receipt?.phase, 'sent');
    assert.ok(snapshots.every((s) => s.errorCount === 0));

    service.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop sendChatMessage preserves replyTo on durable cloud and local streaming paths', async () => {
  const dir = makeTempDir();
  try {
    const replyTo = { id: 'a1', role: 'assistant' as const, text: 'nope, paid Grok plans include API access' };

    // 1. Durable cloud path: stores replyTo on the local user entry and sends it to /v1/chat/send
    const cloudStore = new ChatStore(join(dir, 'cloud'));
    const cloudDesktopStore = {
      getCloudSession: () => ({ token: 'tok', user: { id: 'u1', email: 'a@b.com', name: 'A' } }),
      getOrCreateDeviceId: () => 'mac-1',
      getApiKey: () => ({}),
      getSettings: () => ({ systemInstruction: '' }),
    } as unknown as DesktopStore;

    const sentPayloads: Array<{ id: string; text: string; replyTo?: unknown }> = [];
    const mockBackend = {
      sendDurableChatMessage: async (input: { id: string; text: string; replyTo?: unknown }) => {
        sentPayloads.push(input);
        return {
          ok: true as const,
          status: 'accepted' as const,
          message: { id: input.id, role: 'user' as const, text: input.text, at: Date.now() },
          turn: { id: 'turn-1', userMessageId: input.id, replyId: 'reply-1', status: 'queued' as const },
        };
      },
      listChatMessages: async () => ({ messages: [], activeTurn: null }),
      listTasks: async () => ({ tasks: [] }),
    } as unknown as BackendClient;

    const cloudService = new ChatService({
      chatStore: cloudStore,
      desktopStore: cloudDesktopStore,
      getBackend: () => mockBackend,
      onStateChange: () => undefined,
    });

    await cloudService.sendChatMessage({ text: 'good to know', thinking: 'auto', replyTo });
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(sentPayloads[0]?.replyTo, replyTo);
    const savedUser = cloudStore.list().find((e) => e.kind === 'user');
    assert.ok(savedUser && savedUser.kind === 'user');
    assert.deepEqual(savedUser.replyTo, replyTo);
    cloudService.dispose();

    // 2. Local streaming path: stores replyTo on user entry and passes reply context to the model
    const localStore = new ChatStore(join(dir, 'local'));
    const localDesktopStore = new DesktopStore({
      userDataDir: join(dir, 'local'),
      cipher: makeCipher(),
      defaults: loadDesktopConfig(),
      env: {},
    });
    localDesktopStore.saveApiKey('test-gemini-key');

    const seenBodies: Array<Record<string, unknown>> = [];
    const localService = new ChatService({
      chatStore: localStore,
      desktopStore: localDesktopStore,
      getBackend: () => new BackendClient('http://127.0.0.1:0'),
      onStateChange: () => undefined,
      fetchImpl: async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return makeSseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"Got it"}]}}]}\n']);
      },
    });

    await localService.sendChatMessage({ text: 'what about OpenAI?', thinking: 'auto', replyTo });
    const localUser = localStore.list().find((e) => e.kind === 'user');
    assert.ok(localUser && localUser.kind === 'user');
    assert.deepEqual(localUser.replyTo, replyTo);
    const contents = seenBodies[0]?.contents as Array<{ parts?: Array<{ text?: string }> }> | undefined;
    const sentText = contents?.[0]?.parts?.[0]?.text ?? '';
    assert.match(sentText, /Replying to your message: "nope, paid Grok plans include API access"/);
    assert.match(sentText, /what about OpenAI\?/);
    localService.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
