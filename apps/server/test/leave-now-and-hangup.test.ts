import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateLeaveNowNudge,
  isPhysicalEventLocation,
} from '../src/proactive/leave-now.js';
import {
  VoicePostHangupQueue,
  formatPostHangupConfirmation,
} from '../src/live/post-hangup.js';

const MINUTE_MS = 60_000;

test('isPhysicalEventLocation rejects virtual URLs, phone numbers, remote/TBD, and empty strings, while accepting real places', () => {
  // Rejects
  assert.equal(isPhysicalEventLocation(null), false);
  assert.equal(isPhysicalEventLocation(undefined), false);
  assert.equal(isPhysicalEventLocation(''), false);
  assert.equal(isPhysicalEventLocation('   '), false);
  assert.equal(isPhysicalEventLocation('https://us02web.zoom.us/j/123456789'), false);
  assert.equal(isPhysicalEventLocation('https://meet.google.com/abc-defg-hij'), false);
  assert.equal(isPhysicalEventLocation('https://teams.microsoft.com/l/meetup-join/19:abc'), false);
  assert.equal(isPhysicalEventLocation('https://company.webex.com/meet/alex'), false);
  assert.equal(isPhysicalEventLocation('Remote'), false);
  assert.equal(isPhysicalEventLocation('online'), false);
  assert.equal(isPhysicalEventLocation('Virtual'), false);
  assert.equal(isPhysicalEventLocation('TBD'), false);
  assert.equal(isPhysicalEventLocation('+1 (415) 555-0199'), false);
  assert.equal(isPhysicalEventLocation('555-123-4567'), false);
  assert.equal(isPhysicalEventLocation('tel:+15551234567'), false);

  // Accepts
  assert.equal(isPhysicalEventLocation('Polanco'), true);
  assert.equal(isPhysicalEventLocation('450 Sutter St, San Francisco, CA'), true);
  assert.equal(isPhysicalEventLocation('Blue Bottle Coffee, Mission'), true);
  assert.equal(isPhysicalEventLocation('Av. Masaryk 123, Polanco, CDMX'), true);
});

test('evaluateLeaveNowNudge fires with traffic and rain, formatting crisp plain text without markdown or em-dashes', async () => {
  // 2:10 PM Mexico City (UTC-6) = 20:10 UTC
  const nowMs = Date.parse('2026-12-22T20:10:00Z');
  // Dentist at 2:55 PM Mexico City (45 min away); travel is 35 min -> leave by 2:20 PM (10 min from now)
  const startAtMs = nowMs + 45 * MINUTE_MS;

  const nudge = await evaluateLeaveNowNudge({
    events: [
      { id: 'evt-zoom', title: 'Standup', startAtMs: nowMs + 20 * MINUTE_MS, location: 'https://meet.google.com/aaa-bbbb-ccc' },
      { id: 'evt-dentist', title: 'Dentist', startAtMs, location: 'Polanco' },
    ],
    nowMs,
    weather: { rainChancePct: 65, condition: 'rain showers' },
    getTravelMinutes: async (dest) => {
      assert.equal(dest, 'Polanco');
      return { minutes: 35, trafficNote: 'with traffic' };
    },
    timeZone: 'America/Mexico_City',
  });

  assert.ok(nudge, 'expected a leave-now nudge');
  assert.equal(nudge.eventId, 'evt-dentist');
  assert.equal(nudge.dedupKey, 'leave-now:evt-dentist');
  assert.equal(nudge.travelMinutes, 35);
  assert.equal(nudge.leaveByMs, startAtMs - 35 * MINUTE_MS);
  assert.match(nudge.message, /Polanco/);
  assert.match(nudge.message, /35 min/);
  assert.match(nudge.message, /rain is likely/);
  assert.match(nudge.message, /2:20/);
  assert.match(nudge.message, /Dentist/);
  assert.equal(nudge.message.includes('—'), false, 'must not contain em-dashes');
  assert.equal(nudge.message.includes('**'), false, 'must not contain markdown');
});

test('evaluateLeaveNowNudge stays silent when too early, already notified, or only virtual events exist', async () => {
  const nowMs = Date.parse('2026-12-22T20:00:00Z');

  // 1. Too early (event in 80 min, travel 20 min -> minutesUntilLeave = 60 > 18)
  const tooEarly = await evaluateLeaveNowNudge({
    events: [{ id: 'evt-1', title: 'Dinner', startAtMs: nowMs + 80 * MINUTE_MS, location: 'Roma Norte' }],
    nowMs,
    getTravelMinutes: async () => ({ minutes: 20 }),
    timeZone: 'America/Mexico_City',
  });
  assert.equal(tooEarly, null);

  // 2. Already notified
  let travelCalled = false;
  const alreadySent = await evaluateLeaveNowNudge({
    events: [{ id: 'evt-2', title: 'Dentist', startAtMs: nowMs + 45 * MINUTE_MS, location: 'Polanco' }],
    nowMs,
    alreadyNotifiedEventIds: new Set(['evt-2']),
    getTravelMinutes: async () => {
      travelCalled = true;
      return { minutes: 35 };
    },
    timeZone: 'America/Mexico_City',
  });
  assert.equal(alreadySent, null);
  assert.equal(travelCalled, false);

  // 3. Zoom meeting only
  const zoomOnly = await evaluateLeaveNowNudge({
    events: [
      { id: 'evt-3', title: 'Design Sync', startAtMs: nowMs + 30 * MINUTE_MS, location: 'https://zoom.us/j/9999999' },
      { id: 'evt-4', title: '1:1', startAtMs: nowMs + 40 * MINUTE_MS, location: 'Remote' },
    ],
    nowMs,
    getTravelMinutes: async () => {
      travelCalled = true;
      return { minutes: 25 };
    },
    timeZone: 'America/Mexico_City',
  });
  assert.equal(zoomOnly, null);
  assert.equal(travelCalled, false);
});

test('VoicePostHangupQueue.flushOnHangup runs all queued actions via waitUntil and isolates individual failures', async () => {
  const queue = new VoicePostHangupQueue();
  const executed: string[] = [];
  const errors: unknown[] = [];
  const waitUntilPromises: Array<Promise<unknown>> = [];

  queue.enqueue({
    kind: 'task',
    summary: 'drafting the Q4 follow-up email',
    taskId: 'task-1',
    execute: async () => {
      await new Promise((r) => setTimeout(r, 10));
      executed.push('task-1');
    },
  });
  queue.enqueue({
    kind: 'watch',
    summary: 'Alex reply on the contract',
    execute: async () => {
      throw new Error('transient network error');
    },
  });
  queue.enqueue({
    kind: 'message',
    summary: 'sent a quick summary to chat',
    execute: async () => {
      executed.push('msg-1');
    },
  });

  assert.equal(queue.size, 3);

  const result = await queue.flushOnHangup({
    waitUntil: (p) => waitUntilPromises.push(p),
    onError: (err) => errors.push(err),
  });

  assert.equal(waitUntilPromises.length, 1, 'should register flush promise with waitUntil');
  await waitUntilPromises[0];

  assert.deepEqual(result, { completed: 2, failed: 1 });
  assert.deepEqual(executed.sort(), ['msg-1', 'task-1']);
  assert.equal(errors.length, 1);
  assert.equal(queue.size, 0, 'queue should be drained after flush');

  // Second flush is a no-op and does not re-execute items.
  const second = await queue.flushOnHangup();
  assert.deepEqual(second, { completed: 0, failed: 0 });
});

test('formatPostHangupConfirmation produces crisp single-line plain text with zero internal jargon', () => {
  assert.equal(formatPostHangupConfirmation([]), '');

  const singleTask = formatPostHangupConfirmation([
    { kind: 'task', summary: 'booking the Friday flight to Austin.' },
  ]);
  assert.equal(singleTask, 'on it: booking the Friday flight to Austin.');
  assert.equal(singleTask.includes('\n'), false);

  const singleWatch = formatPostHangupConfirmation([
    { kind: 'watch', summary: 'whether Alex replies by 5pm' },
  ]);
  assert.equal(singleWatch, 'got it, keeping an eye on whether Alex replies by 5pm.');

  const multi = formatPostHangupConfirmation([
    { kind: 'task', summary: 'emailing Sam the updated deck' },
    { kind: 'watch', summary: 'United flight UA123 status' },
  ]);
  assert.equal(
    multi,
    'got it from our call: emailing Sam the updated deck and keeping an eye on United flight UA123 status.',
  );
  assert.equal(multi.includes('\n'), false);
  assert.equal(multi.includes('—'), false);
  assert.doesNotMatch(multi, /\b(watch|queue|webhook|tool|taskId)\b/i);
});
