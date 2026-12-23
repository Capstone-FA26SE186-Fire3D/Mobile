// Organization playtest on Mobile: prepare/start split, idempotent start, mode choice, the shared Unity callback queue
// (node:sqlite stands in for expo-sqlite, see tests/support) and playtest sync/recovery against a scripted BE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqliteFor } from './support/fakes/expo-sqlite.mjs';
import { ApiError } from '../src/api/types/common.ts';
import { buildPackage } from './support/package-fixture.mjs';
import './support/fakes/expo-file-system.mjs';

const ACCOUNT = 'acc-org-1';
const OTHER = 'acc-org-2';
const PLAYTEST = '11111111-1111-4111-8111-111111111111';
const PLAYTEST_2 = '22222222-2222-4222-8222-222222222222';
const hash = (char) => char.repeat(64);
const future = () => new Date(Date.now() + 5 * 60_000).toISOString();
const past = () => new Date(Date.now() - 60_000).toISOString();

/** Native Fire3DUnity fake: a journal of raw callbacks, acknowledged by id, plus launch/abort records. */
const native = {
  journal: [],
  nextId: 1,
  launches: [],
  aborts: [],
  active: null,
  handshakeValue: { source: 'embedded', runtimeVersion: '2.5.0', protocolVersion: null },
  push(message) {
    this.journal.push({
      id: this.nextId++,
      payload: JSON.stringify(message),
      receivedAt: Date.now(),
    });
  },
  async pendingCallbacks() {
    return [...this.journal];
  },
  async acknowledgeCallback(id) {
    this.journal = this.journal.filter((item) => item.id !== id);
  },
  async launch(payload) {
    this.launches.push(JSON.parse(payload));
  },
  async show() {
    return false;
  },
  async pause() {},
  async resume() {},
  async abort(reason) {
    this.aborts.push(reason);
  },
  async handshake() {
    return this.handshakeValue;
  },
  async activeSession() {
    return this.active;
  },
};
globalThis.__unityNative = native;

// Both existing PlaytestPackage sessions and new ReleasePackage sessions expose this same pin.
const pinFields = {
  artifactId: 'artifact-1',
  validationRunId: 'qa-1',
  protocolVersion: '1',
  manifestSchemaVersion: '1',
  buildTarget: 'Android',
};

function status(overrides = {}) {
  return {
    id: PLAYTEST,
    buildingId: '33333333-3333-4333-8333-333333333333',
    revisionId: 'rev-1',
    scenarioVersionId: '44444444-4444-4444-8444-444444444444',
    status: 'Created',
    runtimeVersion: null,
    package: { ...pinFields, packageHash: hash('a'), manifestHash: hash('b') },
    grant: null,
    acknowledgedSequence: 0,
    boundToMobile: true,
    launchSession: true,
    recovery: { canStart: true, canReissueGrant: false, canSync: false, canCancel: true },
    completion: null,
    ...overrides,
  };
}

function grant(overrides = {}) {
  return {
    ...pinFields,
    actorId: ACCOUNT,
    scenarioVersionId: status().scenarioVersionId,
    playtestId: PLAYTEST,
    packageHash: hash('a'),
    manifestHash: hash('b'),
    runtimeVersion: '2.5.0',
    protocolVersion: '1',
    expiresAt: future(),
    generation: 1,
    launchGrant: 'jwt',
    ...overrides,
  };
}

const problem = (status, code) => new ApiError(code, status, { code });

function event(sequence, overrides = {}) {
  return {
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    sequence,
    schemaVersion: '1',
    type: 'session.started',
    occurredAt: '2026-10-20T00:00:00Z',
    elapsedMs: sequence * 10,
    payload: {},
    ...overrides,
  };
}

/** Memory key storage and a BE fake that counts Trial units by distinct start keys (BE idempotency). */
function fakeBackend(initial = status()) {
  const keys = new Map();
  const startKeys = new Set();
  const calls = [];
  let current = initial;
  const be = {
    trial: 0,
    calls,
    loseNextStartResponse: false,
    grantExpiresAt: future(),
    reissueGeneration: 1,
    get status() {
      return current;
    },
    async getStatus() {
      calls.push('status');
      return current;
    },
    async start(id, key) {
      calls.push(`start:${key}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!startKeys.has(key)) {
        if (current.status !== 'Created') throw problem(409, 'PLAYTEST_ALREADY_STARTED');
        startKeys.add(key);
        be.trial++;
        current = {
          ...current,
          status: 'Launching',
          recovery: { ...current.recovery, canStart: false, canReissueGrant: true },
        };
      }
      if (be.loseNextStartResponse) {
        be.loseNextStartResponse = false;
        throw new TypeError('Network request failed');
      }
      if (Date.parse(be.grantExpiresAt) <= Date.now()) throw problem(409, 'PLAYTEST_GRANT_EXPIRED');
      return grant({ expiresAt: be.grantExpiresAt });
    },
    async reissue(id, key) {
      calls.push(`reissue:${key}`);
      be.reissueGeneration++;
      return grant({ generation: be.reissueGeneration, expiresAt: future() });
    },
  };
  const storage = {
    async getItem(name) {
      return keys.get(name) ?? null;
    },
    async setItem(name, value) {
      keys.set(name, value);
    },
    async removeItem(name) {
      keys.delete(name);
    },
  };
  return { be, storage, keys };
}

test('SQLite migration keeps pending rows of the old schema and ties them to nobody', async () => {
  // Old (pre-account) schema with an unsynced Trainee session, opened before the app code migrates it.
  const db = sqliteFor('fire3d-training-queue.db');
  db.exec(`CREATE TABLE bridge_messages (native_id INTEGER PRIMARY KEY, session_id TEXT, type TEXT NOT NULL,
      payload_json TEXT NOT NULL, handled INTEGER NOT NULL DEFAULT 0, received_at INTEGER);
    CREATE TABLE unity_events (session_id TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', conflict_code TEXT,
      PRIMARY KEY(session_id,event_id), UNIQUE(session_id,sequence));
    CREATE TABLE session_completions (session_id TEXT PRIMARY KEY, key TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      end_reason TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
    CREATE TABLE session_launches (session_id TEXT PRIMARY KEY, kind TEXT NOT NULL, generation INTEGER NOT NULL,
      expires_at TEXT NOT NULL, manifest_path TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending');
    INSERT INTO session_launches VALUES ('legacy-training','Training',1,'2026-10-19T00:00:00Z','/m.json','launched');
    INSERT INTO unity_events(session_id,event_id,sequence,json) VALUES ('legacy-training','e1',1,'{}');`);
  const queue = await import('../src/features/training/event-queue.native.ts');
  const trainee = await queue.sessionsToSync('trainee-1', true);
  assert.deepEqual(
    trainee.map((row) => [row.session_id, row.kind, row.pending_events]),
    [['legacy-training', 'Training', 1]],
  );
  // An OrganizationUser never syncs a Trainee's legacy row.
  assert.deepEqual(await queue.sessionsToSync(ACCOUNT, false), []);
  const launch = await queue.getLaunch('legacy-training');
  assert.equal(launch.account_id, null);
  assert.equal(launch.sync_state, 'active');
});

test('modes come from the verified scenario: Guided preferred, policy order, runtime modes without policy', async () => {
  const { selectPlaytestModes } = await import('../src/features/playtest/playtest-flow.ts');
  assert.deepEqual(
    selectPlaytestModes({ modePolicy: { allowedModes: ['Assessment', 'Guided', 'Learn'] } }),
    { modes: ['Learn', 'Guided', 'Assessment'], preferred: 'Guided', fromPolicy: true },
  );
  assert.equal(
    selectPlaytestModes({ modePolicy: { allowedModes: ['Assessment', 'Learn'] } }).preferred,
    'Learn',
  );
  assert.deepEqual(selectPlaytestModes({ modePolicy: { allowedModes: ['Assessment'] } }).modes, [
    'Assessment',
  ]);
  assert.deepEqual(selectPlaytestModes({ name: 'no policy' }), {
    modes: ['Learn', 'Guided', 'Assessment'],
    preferred: 'Guided',
    fromPolicy: false,
  });
  assert.equal(selectPlaytestModes(null).preferred, 'Guided');
  assert.deepEqual(selectPlaytestModes({ modePolicy: { allowedModes: ['Sprint'] } }).modes, []);
});

test('start is offered only for a verified package with launchSession and canStart; final states stay final', async () => {
  const { playtestStep } = await import('../src/features/playtest/playtest-flow.ts');
  const none = { packageReady: false, unityAlive: false };
  const ready = { packageReady: true, unityAlive: false };
  assert.equal(playtestStep(status(), none).name, 'prepare');
  assert.equal(playtestStep(status(), ready).name, 'start');
  assert.equal(
    playtestStep(status({ recovery: { ...status().recovery, canStart: false } }), ready).name,
    'prepare',
  );
  assert.equal(playtestStep(status({ launchSession: false }), ready).name, 'not-launch-session');
  const launching = status({
    status: 'Launching',
    recovery: { canStart: false, canReissueGrant: true, canSync: true, canCancel: true },
  });
  assert.equal(playtestStep(launching, ready).name, 'retry-launch');
  assert.equal(
    playtestStep(launching, { packageReady: true, unityAlive: true }).name,
    'back-to-unity',
  );
  assert.equal(
    playtestStep(
      { ...launching, recovery: { ...launching.recovery, canReissueGrant: false } },
      ready,
    ).name,
    'wait-launch',
  );
  const running = status({ status: 'Running' });
  assert.equal(
    playtestStep(running, { packageReady: true, unityAlive: true }).name,
    'back-to-unity',
  );
  assert.equal(playtestStep(running, ready).name, 'running-elsewhere');
  assert.deepEqual(playtestStep(status({ status: 'Completed' }), ready), {
    name: 'final',
    state: 'Completed',
  });
  assert.deepEqual(playtestStep(status({ status: 'Cancelled', launchSession: false }), ready), {
    name: 'final',
    state: 'Cancelled',
  });
});

test('handoff is redeemed only by a signed-in OrganizationUser; wrong account gets a clear message', async () => {
  const { handoffView, describePlaytestProblem } =
    await import('../src/features/playtest/playtest-flow.ts');
  assert.equal(handoffView(false, { role: 'OrganizationUser' }), 'invalid');
  assert.equal(handoffView(true, null), 'login');
  assert.equal(handoffView(true, { role: 'Trainee' }), 'wrong-role');
  assert.equal(handoffView(true, { role: 'OrganizationUser' }), 'redeem');
  assert.match(
    describePlaytestProblem(problem(404, 'PLAYTEST_HANDOFF_INVALID'), ''),
    /không thuộc tài khoản này/,
  );
  assert.match(
    describePlaytestProblem(problem(409, 'PLAYTEST_HANDOFF_USED'), ''),
    /phiên đăng nhập khác/,
  );
  assert.match(
    describePlaytestProblem(problem(409, 'PLAYTEST_SESSION_MISMATCH'), ''),
    /phiên đăng nhập khác/,
  );
});

test('playtest problems: runtime, entitlement/Trial, grant expired, hash mismatch', async () => {
  const { describePlaytestProblem } = await import('../src/features/playtest/playtest-flow.ts');
  assert.match(describePlaytestProblem(problem(409, 'RUNTIME_INCOMPATIBLE'), ''), /2\.5\.0/);
  assert.match(
    describePlaytestProblem(problem(409, 'PLAYTEST_ENTITLEMENT_REQUIRED'), ''),
    /hết lượt chạy thử/,
  );
  assert.match(describePlaytestProblem(problem(409, 'PLAYTEST_GRANT_EXPIRED'), ''), /Thử mở lại/);
  assert.match(
    describePlaytestProblem(new Error('File package sai kích thước hoặc SHA-256: a.bundle.'), ''),
    /tải lại gói/,
  );
  assert.match(
    describePlaytestProblem({ code: 'RUNTIME_MISMATCH' }, ''),
    /Bộ mô phỏng trong ứng dụng/,
  );
});

test('a grant for another runtime, package or playtest is refused (never plays as 2.0.0)', async () => {
  const { assertPlaytestGrant, GrantExpiredError } =
    await import('../src/features/playtest/playtest-flow.ts');
  assert.equal(assertPlaytestGrant(grant(), status()).generation, 1);
  assert.throws(() => assertPlaytestGrant(grant({ runtimeVersion: '2.0.0' }), status()), /2\.0\.0/);
  assert.throws(() => assertPlaytestGrant(grant({ manifestHash: hash('c') }), status()), /SHA-256/);
  assert.throws(() => assertPlaytestGrant(grant({ playtestId: PLAYTEST_2 }), status()));
  assert.throws(() => assertPlaytestGrant(grant({ protocolVersion: '2' }), status()), /protocol/);
  assert.throws(
    () => assertPlaytestGrant(grant({ expiresAt: past() }), status()),
    GrantExpiredError,
  );
});

test('double tap starts once: the second tap is refused while the first runs', async () => {
  const { acquirePlaytestGrant, createPlaytestKeys, PlaytestBusyError } =
    await import('../src/features/playtest/playtest-flow.ts');
  const { be, storage } = fakeBackend();
  const keys = createPlaytestKeys(storage, () => crypto.randomUUID());
  const first = acquirePlaytestGrant(be, keys, ACCOUNT, status());
  await assert.rejects(acquirePlaytestGrant(be, keys, ACCOUNT, status()), PlaytestBusyError);
  assert.equal((await first).launchGrant, 'jwt');
  assert.equal(be.trial, 1);
  assert.equal(be.calls.filter((call) => call.startsWith('start:')).length, 1);
});

test('lost /start response: read status, replay the same key, no extra Trial; retry later reuses it too', async () => {
  const { acquirePlaytestGrant, createPlaytestKeys } =
    await import('../src/features/playtest/playtest-flow.ts');
  const { be, storage } = fakeBackend();
  const keys = createPlaytestKeys(storage, () => crypto.randomUUID());
  be.loseNextStartResponse = true;
  const launch = await acquirePlaytestGrant(be, keys, ACCOUNT, status());
  assert.equal(launch.generation, 1);
  assert.equal(be.trial, 1);
  const starts = be.calls.filter((call) => call.startsWith('start:'));
  assert.equal(starts.length, 2);
  assert.equal(starts[0], starts[1]);
  assert.deepEqual(be.calls.slice(0, 3), [starts[0], 'status', starts[0]]);
  // The app crashed before launch and the screen still shows Created: the persisted key replays, Trial unchanged.
  await acquirePlaytestGrant(be, keys, ACCOUNT, status());
  assert.equal(be.trial, 1);
  // Another account on the same device has its own keys.
  assert.notEqual(
    await keys.get(OTHER, PLAYTEST, 'start'),
    await keys.get(ACCOUNT, PLAYTEST, 'start'),
  );
});

test('a start whose first grant expired is recovered by a reissue, not a second start', async () => {
  const { acquirePlaytestGrant, createPlaytestKeys } =
    await import('../src/features/playtest/playtest-flow.ts');
  const { be, storage } = fakeBackend();
  const keys = createPlaytestKeys(storage, () => crypto.randomUUID());
  be.grantExpiresAt = past();
  const launch = await acquirePlaytestGrant(be, keys, ACCOUNT, status());
  assert.equal(launch.generation, 2);
  assert.equal(be.trial, 1);
  assert.equal(be.calls.filter((call) => call.startsWith('reissue:')).length, 1);
});

test('"Thử mở lại" reissues with a persisted key and rotates it only after that grant expired', async () => {
  const { acquirePlaytestGrant, createPlaytestKeys } =
    await import('../src/features/playtest/playtest-flow.ts');
  const launching = status({
    status: 'Launching',
    recovery: { canStart: false, canReissueGrant: true, canSync: true, canCancel: true },
  });
  const { be, storage } = fakeBackend(launching);
  const keys = createPlaytestKeys(storage, () => crypto.randomUUID());
  let expired = true;
  be.reissue = async (id, key) => {
    be.calls.push(`reissue:${key}`);
    if (expired) {
      expired = false;
      throw problem(409, 'PLAYTEST_GRANT_EXPIRED');
    }
    return grant({ generation: 3 });
  };
  assert.equal((await acquirePlaytestGrant(be, keys, ACCOUNT, launching)).generation, 3);
  const reissues = be.calls.filter((call) => call.startsWith('reissue:'));
  assert.equal(reissues.length, 2);
  assert.notEqual(reissues[0], reissues[1]);
  assert.equal(be.trial, 0);
  await assert.rejects(
    acquirePlaytestGrant(be, keys, ACCOUNT, status({ status: 'Running' })),
    /đã được mở/,
  );
});

test('handshake runs before /start: a runtime mismatch is reported without touching BE', async () => {
  const { launchPlaytest } = await import('../src/api/playtest.ts');
  const { checkUnityHandshake } = await import('../src/features/training/runtime-version.ts');
  assert.equal(
    checkUnityHandshake({ source: 'embedded', runtimeVersion: '2.5.0', protocolVersion: null }),
    null,
  );
  assert.equal(
    checkUnityHandshake({ source: 'ready', runtimeVersion: '2.5.0', protocolVersion: '1' }),
    null,
  );
  assert.match(
    checkUnityHandshake({ source: 'ready', runtimeVersion: '2.0.1', protocolVersion: '1' }),
    /2\.0\.1/,
  );
  globalThis.__requests = [];
  globalThis.__be = () => assert.fail('BE must not be called');
  native.handshakeValue = { source: 'embedded', runtimeVersion: '2.0.0', protocolVersion: null };
  await assert.rejects(
    launchPlaytest(status(), 'Guided', ACCOUNT, '/pkg/manifest.json'),
    (issue) => issue.code === 'RUNTIME_MISMATCH',
  );
  assert.equal(globalThis.__requests.length, 0);
  native.handshakeValue = { source: 'embedded', runtimeVersion: '2.5.0', protocolVersion: null };
});

test('start opens Unity with kind Playtest, the chosen mode and runtime 2.5.0, tied to the account', async () => {
  const { launchPlaytest } = await import('../src/api/playtest.ts');
  const queue = await import('../src/features/training/event-queue.native.ts');
  native.launches = [];
  // A real verified package on the (fake) device: launch re-checks it before the grant.
  globalThis.__fs.reset();
  const pkg = buildPackage({
    releaseId: '44444444-4444-4444-8444-444444444444',
    buildingId: '33333333-3333-4333-8333-333333333333',
    revisionId: 'rev-1',
  });
  pkg.seed(globalThis.__fs);
  const pinned = { ...pinFields, packageHash: hash('a'), manifestHash: pkg.manifestHash };
  const issued = grant({ manifestHash: pkg.manifestHash });
  const fresh = status({
    package: pinned,
    status: 'Launching',
    grant: { generation: issued.generation, expiresAt: issued.expiresAt },
    runtimeVersion: issued.runtimeVersion,
  });
  let reply = issued;
  let latest = fresh;
  globalThis.__be = async (path) => {
    if (path.endsWith('/start')) return reply;
    if (path === '/api/playtests/' + PLAYTEST) return latest;
    throw new Error(`unexpected ${path}`);
  };
  const attempt = () =>
    launchPlaytest(status({ package: pinned }), 'Guided', ACCOUNT, pkg.manifestPath);
  for (const patch of [
    { actorId: OTHER },
    { scenarioVersionId: 'other' },
    { artifactId: 'other' },
    { validationRunId: 'stale' },
    { packageHash: hash('f') },
    { buildTarget: 'WebGL' },
    { generation: 2 },
    { protocolVersion: undefined },
  ]) {
    reply = { ...issued, ...patch };
    await assert.rejects(attempt());
  }
  reply = issued;
  for (const patch of [
    { launchSession: false },
    { status: 'Running' },
    { revisionId: 'foreign' },
    { grant: { ...fresh.grant, generation: 3 } },
    { package: { ...pinned, artifactId: 'new' } },
  ]) {
    latest = { ...fresh, ...patch };
    await assert.rejects(attempt());
  }
  assert.equal(await queue.getLaunch(PLAYTEST), null);
  assert.equal(native.launches.length, 0);
  latest = fresh;
  await launchPlaytest(status({ package: pinned }), 'Guided', ACCOUNT, pkg.manifestPath);
  assert.deepEqual(native.launches, [
    {
      protocolVersion: '1',
      sessionId: PLAYTEST,
      kind: 'Playtest',
      mode: 'Guided',
      runtimeVersion: '2.5.0',
      manifestPath: pkg.manifestPath,
      resumeFromSequence: 0,
      locale: 'vi',
    },
  ]);
  const launch = await queue.getLaunch(PLAYTEST);
  assert.equal(launch.account_id, ACCOUNT);
  assert.equal(launch.kind, 'Playtest');
});

test('callbacks: persisted before ack, duplicates stored once, a bad callback never blocks other sessions', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  await queue.saveLaunch(PLAYTEST_2, 'Playtest', 1, future(), '/m2.json', ACCOUNT);
  native.push({ type: 'Events', sessionId: PLAYTEST, payload: [event(1), event(2)] });
  native.push({ type: 'Events', sessionId: PLAYTEST, payload: [event(2)] });
  // Same sequence, different content: rejected, kept for support, acknowledged.
  native.push({ type: 'Events', sessionId: PLAYTEST_2, payload: [event(1)] });
  native.push({ type: 'Events', sessionId: PLAYTEST_2, payload: [event(1, { type: 'other' })] });
  native.push({ type: 'Events', sessionId: PLAYTEST, payload: [event(3)] });
  const ingested = await queue.ingestUnityCallbacks();
  assert.deepEqual(
    ingested.map((message) => message.type),
    ['Events', 'Events', 'Events', 'Rejected', 'Events'],
  );
  assert.equal(native.journal.length, 0);
  assert.deepEqual(
    (await queue.pendingEvents(PLAYTEST)).map((item) => item.sequence),
    [1, 2, 3],
  );
  assert.equal((await queue.getLaunch(PLAYTEST_2)).recovery_code, 'CALLBACK_REJECTED');
  assert.deepEqual(
    (await queue.sessionsToSync(ACCOUNT, false)).map((row) => row.session_id),
    [PLAYTEST],
  );
});

test('Launched: confirmed with the grant generation; stale grant stops the play and goes to recovery', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { reconcilePlaytestLaunched } = await import('../src/api/playtest.ts');
  await queue.saveLaunch(PLAYTEST_2, 'Playtest', 2, future(), '/m2.json', ACCOUNT);
  native.push({ type: 'Launched', sessionId: PLAYTEST, payload: {} });
  native.push({ type: 'Launched', sessionId: PLAYTEST_2, payload: {} });
  await queue.ingestUnityCallbacks();
  native.active = PLAYTEST_2;
  native.aborts = [];
  const confirmed = [];
  globalThis.__be = async (path, options) => {
    if (path.includes(PLAYTEST_2)) throw problem(409, 'PLAYTEST_GRANT_STALE');
    confirmed.push(options.json);
    return status({ status: 'Running' });
  };
  // Another account signed in: nothing is confirmed or dropped for this account's playtests.
  await reconcilePlaytestLaunched(OTHER);
  assert.equal((await queue.pendingLaunchedSignals()).length, 2);
  await reconcilePlaytestLaunched(ACCOUNT);
  assert.deepEqual(confirmed, [{ generation: 1 }]);
  assert.equal((await queue.getLaunch(PLAYTEST)).state, 'launched');
  const stale = await queue.getLaunch(PLAYTEST_2);
  assert.equal(stale.state, 'pending');
  assert.equal(stale.sync_state, 'recovery');
  assert.equal(stale.recovery_code, 'PLAYTEST_GRANT_STALE');
  assert.deepEqual(native.aborts, [JSON.stringify({ reason: 'LaunchGrantExpired' })]);
  assert.equal((await queue.pendingLaunchedSignals()).length, 0);
  native.active = null;
});

test('Launched after the grant expired is never confirmed; a network failure keeps the signal', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { reconcilePlaytestLaunched } = await import('../src/api/playtest.ts');
  const late = '55555555-5555-4555-8555-555555555555';
  const offline = '66666666-6666-4666-8666-666666666666';
  await queue.saveLaunch(late, 'Playtest', 1, past(), '/m.json', ACCOUNT);
  await queue.saveLaunch(offline, 'Playtest', 1, future(), '/m.json', ACCOUNT);
  native.push({ type: 'Launched', sessionId: late, payload: {} });
  native.push({ type: 'Launched', sessionId: offline, payload: {} });
  await queue.ingestUnityCallbacks();
  const paths = [];
  globalThis.__be = async (path) => {
    paths.push(path);
    throw new TypeError('Network request failed');
  };
  await assert.rejects(reconcilePlaytestLaunched(ACCOUNT), /Network/);
  assert.deepEqual(paths, [`/api/playtests/${offline}/launched`]);
  assert.equal((await queue.getLaunch(late)).recovery_code, 'PLAYTEST_GRANT_EXPIRED');
  const left = await queue.pendingLaunchedSignals();
  assert.deepEqual(
    left.map((signal) => signal.session_id),
    [offline],
  );
});

test('lost completion response: the same Idempotency-Key is replayed, then the playtest is done', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { syncPlaytest } = await import('../src/api/playtest.ts');
  native.push({
    type: 'Completed',
    sessionId: PLAYTEST,
    payload: { lastEventSequence: 3, endReason: 'Finished', score: 7 },
  });
  native.push({
    type: 'Completed',
    sessionId: PLAYTEST,
    payload: { lastEventSequence: 3, endReason: 'Finished', score: 7 },
  });
  await queue.ingestUnityCallbacks();
  const completeKeys = [];
  let batches = 0;
  let lose = true;
  globalThis.__be = async (path, options) => {
    if (path.endsWith('/events:batch')) {
      batches++;
      const ids = options.json.events.map((item) => item.eventId);
      assert.ok(options.json.events.every((item) => !('elapsedMs' in item)));
      return {
        accepted: ids,
        duplicates: [],
        conflicts: [],
        acknowledgedSequence: 3,
        missingRanges: [],
      };
    }
    if (path.endsWith('/complete')) {
      completeKeys.push(options.headers['Idempotency-Key']);
      assert.deepEqual(options.json, {
        lastEventSequence: 3,
        summary: { lastEventSequence: 3, endReason: 'Finished', score: 7 },
      });
      if (lose) {
        lose = false;
        throw new TypeError('Network request failed');
      }
      return status({ status: 'Completed' });
    }
    throw new Error(`unexpected ${path}`);
  };
  await assert.rejects(syncPlaytest(PLAYTEST), /Network/);
  const result = await syncPlaytest(PLAYTEST);
  assert.equal(result.kind, 'completed');
  assert.equal(batches, 1);
  assert.equal(completeKeys.length, 2);
  assert.equal(completeKeys[0], completeKeys[1]);
  assert.equal((await queue.completionFor(PLAYTEST)).state, 'completed');
  assert.ok(
    !(await queue.sessionsToSync(ACCOUNT, false)).some((row) => row.session_id === PLAYTEST),
  );
  assert.deepEqual(await syncPlaytest(PLAYTEST), { kind: 'nothing' });
});

test('a playtest cancelled on the Web goes to recovery once instead of retrying forever', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { syncPlaytest } = await import('../src/api/playtest.ts');
  const cancelled = '77777777-7777-4777-8777-777777777777';
  await queue.saveLaunch(cancelled, 'Playtest', 1, future(), '/m.json', ACCOUNT);
  native.push({ type: 'Events', sessionId: cancelled, payload: [event(1)] });
  await queue.ingestUnityCallbacks();
  let calls = 0;
  globalThis.__be = async (path) => {
    calls++;
    if (path.endsWith('/events:batch')) throw problem(409, 'PLAYTEST_TERMINAL');
    return status({ id: cancelled, status: 'Cancelled' });
  };
  assert.deepEqual(await syncPlaytest(cancelled), {
    kind: 'recovery',
    code: 'PLAYTEST_CANCELLED',
  });
  assert.equal(calls, 2);
  assert.ok(
    !(await queue.sessionsToSync(ACCOUNT, false)).some((row) => row.session_id === cancelled),
  );
});

test('relaunching an unconfirmed playtest drops the old attempt so new sequences cannot collide', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const relaunch = '88888888-8888-4888-8888-888888888888';
  await queue.saveLaunch(relaunch, 'Playtest', 1, future(), '/m.json', ACCOUNT);
  native.push({ type: 'Events', sessionId: relaunch, payload: [event(1)] });
  native.push({ type: 'Launched', sessionId: relaunch, payload: {} });
  await queue.ingestUnityCallbacks();
  await queue.markRecovery(relaunch, 'PLAYTEST_GRANT_EXPIRED');
  await queue.saveLaunch(relaunch, 'Playtest', 2, future(), '/m.json', ACCOUNT);
  assert.deepEqual(await queue.pendingEvents(relaunch), []);
  assert.ok(
    !(await queue.pendingLaunchedSignals()).some((signal) => signal.session_id === relaunch),
  );
  const launch = await queue.getLaunch(relaunch);
  assert.equal(launch.sync_state, 'active');
  assert.equal(launch.generation, 2);
  native.push({
    type: 'Events',
    sessionId: relaunch,
    payload: [event(1, { type: 'new.attempt' })],
  });
  const [message] = await queue.ingestUnityCallbacks();
  assert.equal(message.type, 'Events');
});

test('Trainee regression: training reconcile ignores playtests and other accounts, legacy rows still sync', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { reconcileUnityLaunched } = await import('../src/api/training.ts');
  const mine = '99999999-9999-4999-8999-999999999999';
  const theirs = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await queue.saveLaunch(mine, 'Training', 1, future(), '/t.json', 'trainee-1');
  await queue.saveLaunch(theirs, 'Training', 1, future(), '/t.json', 'trainee-2');
  const playtestSignal = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await queue.saveLaunch(playtestSignal, 'Playtest', 1, future(), '/p.json', ACCOUNT);
  native.push({ type: 'Launched', sessionId: mine, payload: {} });
  native.push({ type: 'Launched', sessionId: theirs, payload: {} });
  native.push({ type: 'Launched', sessionId: playtestSignal, payload: {} });
  const paths = [];
  globalThis.__be = async (path, options) => {
    paths.push([path, options.json]);
    return {};
  };
  await reconcileUnityLaunched('trainee-1');
  assert.deepEqual(paths, [[`/api/training/sessions/${mine}/launched`, { generation: 1 }]]);
  assert.deepEqual(
    (await queue.pendingLaunchedSignals())
      .map((signal) => signal.session_id)
      .filter((id) => [mine, theirs, playtestSignal].includes(id))
      .sort(),
    [playtestSignal, theirs].sort(),
  );
  const rows = await queue.sessionsToSync('trainee-1', true);
  assert.deepEqual(rows.map((row) => row.session_id).sort(), ['legacy-training', mine].sort());
  assert.ok(rows.every((row) => row.kind === 'Training'));
});

test('prepare checks the playtest pin: expired signed URLs and a foreign manifest hash stop before download', async () => {
  const { playtestPin } = await import('../src/api/playtest.ts');
  const { planPackageDownload, crossCheckManifest, looksLikeExpiredUrl } =
    await import('../src/features/training/session-contract.ts');
  const pin = playtestPin(status());
  assert.equal(pin.releaseId, status().scenarioVersionId);
  assert.equal(pin.revisionId, 'rev-1');
  const download = {
    schemaVersion: 'fet3d.package/1',
    manifest: { url: 'https://s3.example.test/m.json?sig=1', sha256: hash('b'), sizeBytes: 10 },
    files: [
      {
        path: 'scenario.json',
        url: 'https://s3.example.test/s?sig=1',
        sha256: hash('e'),
        sizeBytes: 5,
      },
    ],
    floors: [],
    runtimeVersion: '2.0.0',
    buildTarget: 'Android',
    expiresAt: future(),
  };
  const plan = planPackageDownload(pin, download);
  assert.equal(plan.fileCount, 1);
  assert.throws(() => planPackageDownload(pin, { ...download, expiresAt: past() }), /hết hạn/);
  assert.throws(
    () =>
      planPackageDownload(pin, {
        ...download,
        manifest: { ...download.manifest, sha256: hash('f') },
      }),
    /không khớp manifest/,
  );
  assert.throws(
    () =>
      crossCheckManifest({ files: [{ path: 'scenario.json', sha256: hash('9'), size: 5 }] }, plan),
    /SHA-256/,
  );
  // A signed URL that expired mid-download (S3 403) re-fetches /package instead of failing.
  assert.equal(looksLikeExpiredUrl(new Error('HTTP 403 Forbidden')), true);
});

test('callbacks ingested outside the pump still reach the runtime listener (Launched/Exited are not swallowed)', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { reconcileUnityLaunched } = await import('../src/api/training.ts');
  const seen = [];
  queue.setIngestListener((messages) => seen.push(...messages.map((m) => m.type)));
  try {
    const session = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await queue.saveLaunch(session, 'Training', 1, future(), '/t.json', 'trainee-1');
    native.push({ type: 'Launched', sessionId: session, payload: {} });
    native.push({ type: 'Exited', sessionId: session, payload: {} });
    globalThis.__be = async () => ({});
    // reconcile ingests on its own; before, these were acknowledged without any screen seeing them.
    await reconcileUnityLaunched('trainee-1');
    assert.deepEqual(seen, ['Launched', 'Exited']);
    assert.deepEqual(
      await queue.ingestUnityCallbacks(),
      [],
      'acknowledged once, not delivered twice',
    );
  } finally {
    queue.setIngestListener(null);
  }
});

test('a started launch Unity died in ends as Abandoned; old UNITY_GONE rows are revived; a refused end is retired', async () => {
  const queue = await import('../src/features/training/event-queue.native.ts');
  const { syncTrainingSession } = await import('../src/api/training.ts');
  const db = sqliteFor('fire3d-training-queue.db');
  const died = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const gone = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  await queue.saveLaunch(died, 'Training', 1, past(), '/d.json', 'trainee-9');
  await queue.saveLaunch(gone, 'Training', 1, past(), '/e.json', 'trainee-9');
  db.exec(`UPDATE session_launches SET state='launched' WHERE session_id IN ('${died}','${gone}')`);
  db.exec(`INSERT INTO unity_events(session_id,event_id,sequence,json,state) VALUES
    ('${died}','x1',1,'{}','acknowledged'),('${died}','x2',2,'{}','acknowledged')`);

  // Ended at the last event the phone holds, with a key that marks it as Mobile's own.
  await queue.queueAbandonedCompletion(died);
  const end = await queue.completionFor(died);
  assert.equal(end.end_reason, 'Abandoned');
  assert.equal(end.last_sequence, 2);
  assert.match(end.key, /^abandoned-/);
  await queue.queueAbandonedCompletion(died);
  assert.equal((await queue.completionFor(died)).key, end.key, 'never replaces a completion');

  const sent = [];
  globalThis.__be = async (path, options) => {
    sent.push([path, options?.json]);
    return path.includes('complete') ? { status: 'Completed' } : {};
  };
  await syncTrainingSession(died, 'trainee-9');
  assert.deepEqual(sent.at(-1)[1], { lastEventSequence: 2, endReason: 'Abandoned' });
  assert.equal((await queue.completionFor(died)).state, 'completed');

  // An older app retired a started launch as UNITY_GONE without ending it: it comes back with an Abandoned end.
  await queue.markRecovery(gone, 'UNITY_GONE');
  assert.equal(await queue.reviveGoneLaunches('other-trainee', false), 0);
  assert.equal(await queue.reviveGoneLaunches('trainee-9', false), 1);
  assert.equal((await queue.getLaunch(gone)).sync_state, 'active');
  assert.equal((await queue.completionFor(gone)).last_sequence, 0);

  // BE has nothing running to end any more: retired, not retried forever.
  globalThis.__be = async (path) => {
    if (path.includes('complete')) throw problem(409, 'SESSION_TERMINAL');
    return {};
  };
  assert.equal(await syncTrainingSession(gone, 'trainee-9'), null);
  const retired = await queue.getLaunch(gone);
  assert.equal(retired.sync_state, 'recovery');
  assert.equal(retired.recovery_code, 'ABANDONED_REFUSED');
  assert.equal(await queue.reviveGoneLaunches('trainee-9', false), 0);
});

test('prepare refresh refuses changed files or login before downloading or starting', async (t) => {
  const { preparePlaytestPackage } = await import('../src/api/playtest.ts');
  const fs = globalThis.__fs;
  fs.reset();
  t.after(() => {
    delete globalThis.__testLogin;
    fs.reset();
  });
  const pkg = buildPackage({
    releaseId: status().scenarioVersionId,
    buildingId: status().buildingId,
    revisionId: status().revisionId,
  });
  pkg.serve(fs);
  const pinned = status({ package: { ...status().package, manifestHash: pkg.manifestHash } });
  const plan = pkg.plan();
  const download = {
    schemaVersion: 'fet3d.package/1',
    manifest: plan.manifest,
    files: Object.entries(plan.files).map(([path, file]) => ({ path, ...file })),
    expiresAt: future(),
  };
  let reads = 0;
  globalThis.__be = async (path) => {
    assert.equal(path, '/api/playtests/' + PLAYTEST + '/package');
    if (++reads === 1) return { ...download, expiresAt: new Date(Date.now() + 5000).toISOString() };
    return { ...download, files: download.files.map((file) => ({ ...file, sha256: hash('c') })) };
  };
  await assert.rejects(preparePlaytestPackage(pinned), /đã thay đổi/);
  assert.equal(reads, 2);
  globalThis.__be = async () => {
    globalThis.__testLogin = 'changed';
    return download;
  };
  await assert.rejects(preparePlaytestPackage(pinned), /login changed/);
  assert.equal(fs.downloadLog.length, 0);
});

test('handoff retry stays on redeem, returns the existing playtest and surfaces BE denials', async () => {
  const { redeemPlaytestHandoff } = await import('../src/api/playtest.ts');
  const code = 't'.repeat(43);
  let requests = 0;
  globalThis.__be = async (path, options) => {
    assert.equal(path, '/api/playtests/handoffs/redeem');
    assert.deepEqual(options.json, { code });
    if (++requests === 1) throw new Error('network lost');
    return status();
  };
  await assert.rejects(redeemPlaytestHandoff(code), /network/);
  assert.equal((await redeemPlaytestHandoff(code)).id, PLAYTEST);
  for (const reason of ['USED', 'INVALID', 'ISSUER_INVALID', 'EXPIRED', 'REVOKED']) {
    const denied = problem(reason === 'INVALID' ? 404 : 409, 'PLAYTEST_HANDOFF_' + reason);
    globalThis.__be = async () => {
      throw denied;
    };
    await assert.rejects(redeemPlaytestHandoff(code), (e) => e === denied);
  }
});

// Mobile#132 / BE#259: the organization trial of the QA-passed ReleasePackage uses the same flow, always as a Playtest.
test('ReleasePackage trial: opens Unity as Playtest, never Training; a changed package stops before BE and Trial', async () => {
  const { launchPlaytest } = await import('../src/api/playtest.ts');
  const { playtestEvidence } = await import('../src/features/playtest/playtest-flow.ts');
  const queue = await import('../src/features/training/event-queue.native.ts');
  native.launches = [];
  globalThis.__fs.reset();
  const pkg = buildPackage({
    releaseId: '44444444-4444-4444-8444-444444444444',
    buildingId: '33333333-3333-4333-8333-333333333333',
    revisionId: 'rev-1',
  });
  pkg.seed(globalThis.__fs);
  const RELEASE_PLAYTEST = '13213213-2132-4132-8132-132132132132';
  const pinned = {
    ...pinFields,
    artifactId: 'release-artifact',
    packageHash: hash('a'),
    manifestHash: pkg.manifestHash,
    packageSource: 'ReleasePackage',
  };
  const created = status({ id: RELEASE_PLAYTEST, package: pinned });
  const verified = playtestEvidence(created);
  assert.equal(verified.packageSource, 'ReleasePackage');
  assert.equal(verified.artifactId, 'release-artifact');
  assert.equal(verified.packageHash, hash('a'));
  const issued = grant({
    playtestId: RELEASE_PLAYTEST,
    manifestHash: pkg.manifestHash,
    artifactId: 'release-artifact',
    packageSource: 'ReleasePackage',
  });
  const latest = {
    ...created,
    status: 'Launching',
    grant: { generation: issued.generation, expiresAt: issued.expiresAt },
    runtimeVersion: issued.runtimeVersion,
  };
  const paths = [];
  let startReply = issued;
  globalThis.__be = async (path) => {
    paths.push(path);
    if (path.endsWith('/start')) {
      if (startReply instanceof Error) throw startReply;
      return startReply;
    }
    if (path === '/api/playtests/' + RELEASE_PLAYTEST) return latest;
    throw new Error(`unexpected ${path}`);
  };

  // Changed package between verification and start (rebuild/release): refused before any BE call.
  const rebuilt = status({
    id: RELEASE_PLAYTEST,
    package: { ...pinned, artifactId: 'rebuilt', packageHash: hash('d') },
  });
  await assert.rejects(
    launchPlaytest(rebuilt, 'Guided', ACCOUNT, pkg.manifestPath, verified),
    (issue) => issue.code === 'PLAYTEST_PACKAGE_CHANGED',
  );
  const legacy = status({
    id: RELEASE_PLAYTEST,
    package: { ...pinned, packageSource: 'PlaytestPackage' },
  });
  await assert.rejects(
    launchPlaytest(legacy, 'Guided', ACCOUNT, pkg.manifestPath, verified),
    (issue) => issue.code === 'PLAYTEST_PACKAGE_CHANGED',
  );
  assert.deepEqual(paths, []);

  // BE refusals at /start: no grant, no Unity, no launch row, no fallback to a learner session.
  for (const code of [
    'PLAYTEST_PACKAGE_STALE',
    'PLAYTEST_PACKAGE_QA_NOT_PASSED',
    'PLAYTEST_PACKAGE_REVOKED',
    'PLAYTEST_PACKAGE_MISMATCH',
    'RUNTIME_INCOMPATIBLE',
    'PLAYTEST_ENTITLEMENT_REQUIRED',
  ]) {
    startReply = problem(409, code);
    await assert.rejects(
      launchPlaytest(created, 'Guided', ACCOUNT, pkg.manifestPath, verified),
      (issue) => issue === startReply,
    );
  }
  // A /start grant that names the legacy build for a ReleasePackage pin is refused.
  startReply = grant({ ...issued, packageSource: 'PlaytestPackage' });
  await assert.rejects(
    launchPlaytest(created, 'Guided', ACCOUNT, pkg.manifestPath, verified),
    /loại gói/,
  );
  assert.ok(
    paths.every((path) => path.startsWith('/api/playtests/')),
    paths.join(),
  );
  assert.equal(native.launches.length, 0);
  assert.equal(await queue.getLaunch(RELEASE_PLAYTEST), null);

  startReply = issued;
  await launchPlaytest(created, 'Guided', ACCOUNT, pkg.manifestPath, verified);
  assert.equal(native.launches.length, 1);
  assert.equal(native.launches[0].kind, 'Playtest');
  assert.equal(native.launches[0].sessionId, RELEASE_PLAYTEST);
  assert.equal((await queue.getLaunch(RELEASE_PLAYTEST)).kind, 'Playtest');
  assert.ok(
    paths.every((path) => path.startsWith('/api/playtests/')),
    paths.join(),
  );
});
