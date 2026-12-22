import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DesktopHomeController } from '../src/reflex/home.js';
import { DesktopMediaController, escapeAppleScriptString } from '../src/reflex/media.js';
import { DesktopTimerManager, type ActiveTimerRecord, type TimerScheduler } from '../src/reflex/timers.js';

function createFakeScheduler() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; delayMs: number }>();
  const scheduler: TimerScheduler = {
    setTimeout(fn, delayMs) {
      const id = nextId++;
      tasks.set(id, { fn, delayMs });
      return id;
    },
    clearTimeout(handle) {
      tasks.delete(handle as number);
    },
  };
  return {
    scheduler,
    tasks,
    fireAll() {
      for (const [id, entry] of [...tasks.entries()]) {
        tasks.delete(id);
        entry.fn();
      }
    },
  };
}

describe('DesktopTimerManager lifecycle', () => {
  it('sets, lists, fires onTimerDone, persists across restarts, and cancels timers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eevee-desktop-timers-'));
    try {
      let clock = 1_800_000_000_000;
      const fake = createFakeScheduler();
      const completed: ActiveTimerRecord[] = [];

      const mgr = new DesktopTimerManager({
        stateDir: dir,
        now: () => clock,
        scheduler: fake.scheduler,
        onTimerDone: (t) => completed.push(t),
      });

      // Set two timers: 10m pasta and 90s tea
      const pastaRes = mgr.execute('set_timer', { durationMinutes: 10, label: 'Pasta' });
      assert.equal(pastaRes.isError, false);
      assert.equal(pastaRes.result.ok, true);
      assert.equal(pastaRes.result.formattedDuration, '10m');

      const teaRes = mgr.execute('set_timer', { duration: '1m 30s', label: 'Tea' });
      assert.equal(teaRes.isError, false);
      assert.equal(teaRes.result.formattedDuration, '1m 30s');

      // List timers sorted soonest-first after 30s elapsed
      clock += 30_000;
      const listed = mgr.execute('list_timers', {});
      assert.equal(listed.result.count, 2);
      const timers = listed.result.timers as Array<{ label: string; remainingSeconds: number }>;
      assert.equal(timers[0]!.label, 'Tea');
      assert.equal(timers[0]!.remainingSeconds, 60);
      assert.equal(timers[1]!.label, 'Pasta');
      assert.equal(timers[1]!.remainingSeconds, 570);

      // Restart simulation: new manager restores persisted timers
      const fake2 = createFakeScheduler();
      const completed2: ActiveTimerRecord[] = [];
      const restored = new DesktopTimerManager({
        stateDir: dir,
        now: () => clock,
        scheduler: fake2.scheduler,
        onTimerDone: (t) => completed2.push(t),
      });
      assert.equal(restored.listTimers().length, 2);

      // Cancel by fuzzy label ("pasta")
      const cancelPasta = restored.execute('cancel_timer', { label: 'pasta' });
      assert.equal(cancelPasta.result.ok, true);
      assert.equal(cancelPasta.result.remainingCount, 1);
      assert.equal(restored.listTimers()[0]!.label, 'Tea');

      // Fire remaining Tea timer -> triggers onTimerDone and clears active list
      clock += 60_000;
      fake2.fireAll();
      assert.equal(completed2.length, 1);
      assert.equal(completed2[0]!.label, 'Tea');
      assert.equal(restored.listTimers().length, 0);

      // Set one timer and cancel without specifying label/id (cancels sole active timer)
      restored.execute('set_timer', { durationSeconds: 45, label: 'Stretch' });
      const cancelSole = restored.execute('cancel_timer', {});
      assert.equal(cancelSole.result.ok, true);
      assert.equal(restored.listTimers().length, 0);

      mgr.dispose();
      restored.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('DesktopMediaController local reflex controls', () => {
  it('escapes AppleScript strings safely and executes macOS Spotify/Apple Music & volume actions', async () => {
    assert.equal(escapeAppleScriptString('Say "hi" \\ now\nplease'), 'Say \\"hi\\" \\\\ now please');

    const commands: Array<{ file: string; args: string[] }> = [];
    const controller = new DesktopMediaController({
      platform: 'darwin',
      runCommand: async (file, args) => {
        commands.push({ file, args });
        const script = args[1] ?? '';
        if (script.includes('is running') && script.includes('Spotify')) {
          return { stdout: 'Spotify\n', stderr: '' };
        }
        if (script.includes('name of current track')) {
          return { stdout: 'playing||Midnight City||M83||Hurry Up, We\'re Dreaming\n', stderr: '' };
        }
        if (script.includes('output volume of (get volume settings)')) {
          return { stdout: '65\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const np = await controller.execute({ action: 'now_playing' });
    assert.equal(np.isError, false);
    assert.equal(np.result.app, 'Spotify');
    assert.equal(np.result.track, 'Midnight City');
    assert.equal(np.result.artist, 'M83');

    const nextRes = await controller.execute({ action: 'next', app: 'spotify' });
    assert.equal(nextRes.isError, false);
    assert.ok(commands.some((c) => c.file === 'osascript' && c.args[1] === 'tell application "Spotify" to next track'));

    const volSet = await controller.execute({ action: 'set_volume', volume: 42 });
    assert.equal(volSet.isError, false);
    assert.equal(volSet.result.volume, 42);

    const volUp = await controller.execute({ action: 'volume_up', step: 15 });
    assert.equal(volUp.isError, false);
    assert.equal(volUp.result.volume, 65);

    const playUri = await controller.execute({
      action: 'play_query',
      app: 'spotify',
      query: 'spotify:track:12345',
    });
    assert.equal(playUri.isError, false);
    assert.ok(commands.some((c) => c.args[1] === 'tell application "Spotify" to play track "spotify:track:12345"'));
  });
});

describe('DesktopHomeController optional Hue & Home Assistant reflex controls', () => {
  it('stays unconfigured by default and controls Hue lights/rooms when configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eevee-desktop-home-'));
    try {
      const emptyCtrl = new DesktopHomeController({ stateDir: dir, env: {} });
      assert.equal(emptyCtrl.isConfigured(), false);

      writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
          hue: { bridgeIp: '192.168.1.50', apiKey: 'hue-secret-key' },
        }),
        'utf8',
      );

      const requests: Array<{ url: string; method: string; body?: string }> = [];
      const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        requests.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
        if (u.endsWith('/lights')) {
          return Response.json({ '1': { name: 'Desk Lamp', state: { on: true, bri: 200 } } });
        }
        if (u.endsWith('/groups')) {
          return Response.json({ '2': { name: 'Living Room', action: { on: true } } });
        }
        return Response.json([{ success: true }]);
      }) as unknown as typeof fetch;

      const hueCtrl = new DesktopHomeController({ stateDir: dir, env: {}, fetchImpl: mockFetch });
      assert.equal(hueCtrl.isConfigured(), true);

      const off = await hueCtrl.execute({ action: 'turn_off', target: 'living room' });
      assert.equal(off.isError, false);
      assert.equal(off.result.provider, 'hue');
      assert.equal(off.result.target, 'Living Room');
      assert.ok(requests.some((r) => r.method === 'PUT' && r.url.endsWith('/groups/2/action') && r.body === '{"on":false}'));

      const dim = await hueCtrl.execute({ action: 'set_brightness', target: 'desk lamp', brightness: 50 });
      assert.equal(dim.isError, false);
      assert.ok(requests.some((r) => r.method === 'PUT' && r.url.endsWith('/lights/1/state')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('controls Home Assistant entities via env config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eevee-desktop-ha-'));
    try {
      const requests: Array<{ url: string; method: string; body?: string }> = [];
      const mockFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        requests.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
        if (u.endsWith('/api/states')) {
          return Response.json([
            { entity_id: 'light.bedroom_lamp', state: 'off', attributes: { friendly_name: 'Bedroom Lamp' } },
            { entity_id: 'scene.movie_night', state: 'scening', attributes: { friendly_name: 'Movie Night' } },
          ]);
        }
        return Response.json([]);
      }) as unknown as typeof fetch;

      const haCtrl = new DesktopHomeController({
        stateDir: dir,
        env: { HOME_ASSISTANT_URL: 'http://homeassistant.local:8123', HOME_ASSISTANT_TOKEN: 'ha-tok' },
        fetchImpl: mockFetch,
      });
      assert.equal(haCtrl.isConfigured(), true);

      const on = await haCtrl.execute({ action: 'turn_on', target: 'bedroom lamp', brightness: 40 });
      assert.equal(on.isError, false);
      assert.equal(on.result.entityId, 'light.bedroom_lamp');
      assert.ok(
        requests.some(
          (r) =>
            r.method === 'POST' &&
            r.url.endsWith('/api/services/light/turn_on') &&
            r.body === JSON.stringify({ entity_id: 'light.bedroom_lamp', brightness_pct: 40 }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
