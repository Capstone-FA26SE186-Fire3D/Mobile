import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startTrainingSession,
  launchStartedSession,
  renewTrainingContinuation,
  heartbeatTrainingSession,
} from '../src/api/training.ts';
import { ApiError } from '../src/api/types/common.ts';
import { apiClient } from '../src/api/client.ts';
import * as secure from './support/fakes/expo-secure-store.mjs';

const prepared = {
  id: 'scope-session',
  releaseId: 'release',
  buildingId: 'building',
  scenarioVersionId: 'scenario',
  mode: 'Learn',
  runtimeVersion: '2.0.0',
  package: { manifestHash: 'a'.repeat(64), packageHash: 'b'.repeat(64) },
};
const answer = (expiresAt = new Date(Date.now() + 60_000).toISOString()) => ({
  session: prepared,
  launch: { sessionId: prepared.id, launchGrant: 'test-grant', expiresAt },
  continuation: { token: 'test-continuation' },
});

test('a start response arriving after account/context change is discarded before saving its continuation', async () => {
  secure.control.reset();
  let accept;
  globalThis.__be = () =>
    new Promise((resolve) => {
      accept = resolve;
    });
  let current = true;
  const pending = startTrainingSession(
    prepared,
    'persisted-key',
    async () => 'next-key',
    () => current,
  );
  current = false;
  accept(answer());
  await assert.rejects(pending, { name: 'StaleTrainingRequest' });
  assert.equal(await secure.getItemAsync(`fire3d.continuation.${prepared.id}`), null);
});

test('an obsolete start cannot rotate its key or issue another request for an expired grant', async () => {
  let requests = 0;
  let rotations = 0;
  let current = true;
  globalThis.__be = async () => {
    requests++;
    current = false;
    return answer('2000-01-01T00:00:00Z');
  };
  await assert.rejects(
    startTrainingSession(
      prepared,
      'persisted-key',
      async () => {
        rotations++;
        return 'new-key';
      },
      () => current,
    ),
    { name: 'StaleTrainingRequest' },
  );
  assert.equal(rotations, 0);
  assert.equal(requests, 1);
});

test('a context change during native continuation storage rejects the obsolete start and removes its token', async () => {
  secure.control.reset();
  let current = true;
  globalThis.__be = async () => answer();
  secure.control.fail = (operation) => {
    if (operation === 'set') current = false;
  };
  await assert.rejects(
    startTrainingSession(
      prepared,
      'persisted-key',
      async () => 'unused',
      () => current,
    ),
    { name: 'StaleTrainingRequest' },
  );
  assert.equal(await secure.getItemAsync(`fire3d.continuation.${prepared.id}`), null);
  secure.control.reset();
});

test('lost response keeps the same start key for retry and never prepares another session', async () => {
  globalThis.__requests = [];
  let calls = 0;
  globalThis.__be = async () => {
    if (++calls === 1) throw new Error('connection lost after server acceptance');
    return answer();
  };
  await assert.rejects(
    startTrainingSession(prepared, 'persisted-key', async () => {
      throw new Error('must not rotate on a lost response');
    }),
    /connection lost/,
  );
  await startTrainingSession(prepared, 'persisted-key', async () => 'unused');
  assert.deepEqual(
    globalThis.__requests.map(({ path, options }) => [path, options.headers['Idempotency-Key']]),
    [
      ['/api/training/sessions/scope-session/start', 'persisted-key'],
      ['/api/training/sessions/scope-session/start', 'persisted-key'],
    ],
  );
});

test('an obsolete screen cannot hand a previously accepted start to Unity', async () => {
  await assert.rejects(
    launchStartedSession(
      { ...answer(), launch: { ...answer().launch, generation: 1 } },
      '/cached/manifest.json',
      0,
      'previous-account',
      () => false,
    ),
    { name: 'StaleTrainingRequest' },
  );
});

test('renewal queued during obsolete token cleanup preserves the new token', async () => {
  secure.control.reset();
  let current = true;
  let renewal;
  globalThis.__be = async (path) =>
    path.endsWith('/continuation') ? { token: 'new-token' } : answer();
  secure.control.fail = (operation) => {
    if (operation === 'set') current = false;
  };
  secure.control.before = async (operation) => {
    if (operation !== 'delete') return;
    // A native delete yields; renewal can finish its network and storage write meanwhile.
    renewal = renewTrainingContinuation(prepared.id);
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
  };
  await assert.rejects(
    startTrainingSession(
      prepared,
      'key',
      async () => 'unused',
      () => current,
    ),
    { name: 'StaleTrainingRequest' },
  );
  await renewal;
  assert.equal(await secure.getItemAsync(`fire3d.continuation.${prepared.id}`), 'new-token');
  secure.control.reset();
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('a start that becomes obsolete while waiting for storage never writes its token', async () => {
  secure.control.reset();
  const entered = deferred(),
    release = deferred();
  let writes = 0,
    current = true;
  globalThis.__be = async (path) =>
    path.endsWith('/continuation') ? { token: 'renewed' } : answer();
  secure.control.before = async (operation) => {
    if (operation === 'set' && ++writes === 1) {
      entered.resolve();
      await release.promise;
    }
  };
  const renewal = renewTrainingContinuation(prepared.id);
  await entered.promise;
  const start = startTrainingSession(
    prepared,
    'key',
    async () => 'unused',
    () => current,
  );
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
  current = false;
  release.resolve();
  await renewal;
  await assert.rejects(start, { name: 'StaleTrainingRequest' });
  assert.equal(writes, 1);
  assert.equal(await secure.getItemAsync(`fire3d.continuation.${prepared.id}`), 'renewed');
  secure.control.reset();
});

for (const failingOperation of ['set', 'get', 'delete']) {
  test(`storage ${failingOperation} failure propagates and releases the session queue`, async () => {
    secure.control.reset();
    let current = true;
    globalThis.__be = async (path) =>
      path.endsWith('/continuation') ? { token: 'recovered' } : answer();
    secure.control.fail = (operation) => {
      if (operation === 'set' && failingOperation !== 'set') current = false;
      if (operation === failingOperation) throw new Error(`storage-${operation}`);
    };
    await assert.rejects(
      startTrainingSession(
        prepared,
        'key',
        async () => 'unused',
        () => current,
      ),
      new RegExp(`storage-${failingOperation}`),
    );
    secure.control.fail = null;
    await renewTrainingContinuation(prepared.id);
    assert.equal(await secure.getItemAsync(`fire3d.continuation.${prepared.id}`), 'recovered');
    secure.control.reset();
  });
}

test('a blocked storage operation does not block another session', async () => {
  secure.control.reset();
  const entered = deferred(),
    release = deferred();
  globalThis.__be = async () => ({ token: 'renewed' });
  secure.control.before = async (operation, key) => {
    if (operation === 'set' && key.endsWith(prepared.id)) {
      entered.resolve();
      await release.promise;
    }
  };
  const first = renewTrainingContinuation(prepared.id);
  await entered.promise;
  await renewTrainingContinuation('independent');
  assert.equal(await secure.getItemAsync('fire3d.continuation.independent'), 'renewed');
  release.resolve();
  await first;
  secure.control.reset();
});

test('continuation fallback waits for a pending storage write before reading', async () => {
  secure.control.reset();
  const entered = deferred(),
    release = deferred();
  let reads = 0;
  globalThis.__be = async (path) => {
    if (path.endsWith('/heartbeat')) throw new ApiError('expired', 401);
    return { token: 'renewed' };
  };
  secure.control.before = async (operation) => {
    if (operation === 'set') {
      entered.resolve();
      await release.promise;
    }
    if (operation === 'get') reads++;
  };
  const renewal = renewTrainingContinuation(prepared.id);
  await entered.promise;
  // No network request should happen under the storage lock. Stop after inspecting the fallback token.
  const originalRequest = apiClient.request;
  apiClient.request = async (_path, options) => {
    assert.equal(options.accessToken, 'renewed');
    return { status: 'Running' };
  };
  try {
    const heartbeat = heartbeatTrainingSession(prepared.id);
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    assert.equal(reads, 0);
    release.resolve();
    await renewal;
    await heartbeat;
    assert.equal(reads, 1);
  } finally {
    apiClient.request = originalRequest;
    release.resolve();
    secure.control.reset();
  }
});
