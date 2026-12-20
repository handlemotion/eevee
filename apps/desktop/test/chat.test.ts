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
    assert.deepEqual(context[0], { role: 'user', text: 'New question' });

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

test('parseGeminiSseChunk extracts text deltas, search queries, and preserves incomplete trailing lines', () => {
  const input =
    'data: {"candidates":[{"content":{"parts":[{"text":"Hello "} ]}}]}\n\n' +
    'data: {"candidates":[{"content":{"parts":[{"text":"world"}]},"groundingMetadata":{"webSearchQueries":["eevee weather"]}}]}\n' +
    'data: {"candidates":[{"partial":true';

  const parsed = parseGeminiSseChunk(input);
  assert.equal(parsed.textDelta, 'Hello world');
  assert.deepEqual(parsed.searchQueries, ['eevee weather']);
  assert.equal(parsed.remainder, 'data: {"candidates":[{"partial":true');
});

test('ChatService streams chat replies via direct Gemini API key and appends voice turns', async () => {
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
    const mockFetch: typeof fetch = async () =>
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hi "}]}}]}\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"there!"}]},"groundingMetadata":{"webSearchQueries":["greeting"]}}]}\n',
      ]);

    const service = new ChatService({
      chatStore,
      desktopStore,
      getBackend: () => new BackendClient('http://127.0.0.1:0'),
      onStateChange: (snap) => snapshots.push(snap),
      fetchImpl: mockFetch,
    });

    await service.sendChatMessage({ text: 'Hey Eevee', thinking: 'auto' });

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

    service.appendVoiceTurn('user', 'Quick voice note');
    const last = chatStore.list().at(-1);
    assert.equal(last?.kind, 'user');
    if (last?.kind === 'user') {
      assert.equal(last.source, 'voice');
      assert.equal(last.text, 'Quick voice note');
    }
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
