import test from 'node:test';
import assert from 'node:assert/strict';
import { queueFixture, native, queue, launch, events } from '../support/queue-fixture.mjs';
import { mockBackend, deferred } from '../support/http.mjs';
const runtime = await import('../../src/features/training/training-runtime.ts');
test('concurrent pumps share one flight and do not resend accepted batch', async (t) => {
  await queueFixture(t);
  await launch();
  await events();
  const entered = deferred(),
    release = deferred();
  const calls = mockBackend(t, async (_, { json }) => {
    entered.resolve();
    await release.promise;
    return {
      accepted: json.events.map((e) => e.eventId),
      duplicates: [],
      conflicts: [],
      missingRanges: [],
    };
  });
  const stop = runtime.startTrainingRuntime({ accountId: 'owner', role: 'Trainee' });
  t.after(stop);
  await entered.promise;
  const a = runtime.pumpTrainingRuntime(),
    b = runtime.pumpTrainingRuntime();
  assert.equal(a, b);
  release.resolve();
  await a;
  assert.equal(calls.length, 1);
  assert.equal((await queue.pendingEvents('s1')).length, 0);
});
test('failed session leaves its data while another session syncs; bad listener is isolated', async (t) => {
  await queueFixture(t);
  await launch('bad');
  await events('bad');
  await launch('good');
  await events('good');
  const observed = [];
  const remove = runtime.subscribeTrainingRuntime((e) => observed.push(e));
  const removeBad = runtime.subscribeTrainingRuntime(() => {
    throw Error('screen');
  });
  t.after(remove);
  t.after(removeBad);
  mockBackend(t, async (path, { json }) => {
    if (path.includes('/bad/')) throw Error('unreachable');
    return {
      accepted: json.events.map((e) => e.eventId),
      duplicates: [],
      conflicts: [],
      missingRanges: [],
    };
  });
  const stop = runtime.startTrainingRuntime({ accountId: 'owner', role: 'Trainee' });
  t.after(stop);
  await runtime.pumpTrainingRuntime();
  assert.equal((await queue.pendingEvents('bad')).length, 1);
  assert.equal((await queue.pendingEvents('good')).length, 0);
  assert.ok(observed.some((e) => e.kind === 'sync-failed' && e.sessionId === 'bad'));
  assert.ok(observed.some((e) => e.kind === 'synced' && e.sessionId === 'good'));
});

test('a lost launch acknowledgement holds playtest events until the same generation is accepted', async (t) => {
  await queueFixture(t);
  await launch('play', 'Playtest');
  native.push({ type: 'Launched', sessionId: 'play', payload: {} });
  await events('play');
  let offline = true;
  const calls = mockBackend(t, async (path, { json }) => {
    if (path.endsWith('/launched')) {
      assert.equal(json.generation, 1);
      if (offline) throw new Error('network lost');
      return { status: 'Running' };
    }
    if (path.endsWith('/heartbeat')) return {};
    assert.match(path, /events:batch$/);
    return {
      accepted: json.events.map((e) => e.eventId),
      duplicates: [],
      conflicts: [],
      missingRanges: [],
    };
  });
  const stop = runtime.startTrainingRuntime({ accountId: 'owner', role: 'OrganizationUser' });
  t.after(stop);
  await runtime.pumpTrainingRuntime();
  assert.ok(calls.length && calls.every((c) => c.path.endsWith('/launched')));
  assert.equal((await queue.pendingEvents('play')).length, 1);
  offline = false;
  await runtime.pumpTrainingRuntime();
  assert.equal((await queue.getLaunch('play')).state, 'launched');
  assert.equal((await queue.pendingEvents('play')).length, 0);
  assert.equal(calls.filter((c) => c.path.endsWith('/events:batch')).length, 1);
});
