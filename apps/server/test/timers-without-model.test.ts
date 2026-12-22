import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverDueDirectReminders } from '../src/proactive/engine.js';
import type { ProactiveAlertRecord, ProactiveStorage, ProactiveWatchRecord } from '../src/proactive/types.js';

test('due timers ring with zero model calls even when no model key is configured', async () => {
  const now = 1_900_000_000_000;
  const base = { details: '', sourceRef: null, repeatEveryHours: null, expiresAt: null, state: 'active' as const, createdAt: now - 1e5, updatedAt: now - 1e5 };
  const watches: ProactiveWatchRecord[] = [
    { ...base, id: 'w-timer', kind: 'timer', title: 'pasta', details: 'pasta', dueAt: now - 500 },
    { ...base, id: 'w-later', kind: 'timer', title: 'tea', details: 'tea', dueAt: now + 60_000 },
    { ...base, id: 'w-watch', kind: 'reply', title: 'Alex reply', condition: 'Alex replies', dueAt: now - 500 },
  ];
  const states = new Map<string, string>();
  const saved: ProactiveAlertRecord[] = [];
  const storage = {
    listActiveWatches: () => watches.filter((w) => !states.has(w.id)),
    markWatchState: (id: string, state: string) => void states.set(id, state),
    upsertWatch: () => {},
    saveAlert: (a: ProactiveAlertRecord) => void saved.push(a),
  } as unknown as ProactiveStorage;
  const delivered: string[] = [];
  const rung = await deliverDueDirectReminders({ storage, now, onDeliver: async (p) => void delivered.push(p.text) });
  assert.deepEqual(delivered, ["time's up: pasta"]);
  assert.equal(rung.length, 1);
  assert.equal(states.get('w-timer'), 'resolved');
  assert.equal(states.has('w-watch'), false, 'conditional watches still wait for the model');
  assert.equal(saved.length, 1);
});
