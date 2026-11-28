import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../../src/api/qr.ts';
import { deferred, mockBackend } from '../support/http.mjs';
import * as cache from '../../src/api/qr-cache.ts';
import { ApiError } from '../../src/api/types/common.ts';
test('resolving QR retains expired service flags and makes no join request', async (t) => {
  const resolution = {
    buildingId: 'b',
    hasAccess: false,
    serviceStatus: 'Expired',
    canStartNewSessions: false,
  };
  const calls = mockBackend(t, async () => resolution);
  assert.equal(await api.resolveBuildingQr('a/b ?'), resolution);
  assert.deepEqual(calls, [{ path: '/api/qr/a%2Fb%20%3F', options: {} }]);
});
test('training listing preserves pinned version and modes; participation sends code only to explicit verification', async (t) => {
  const trainings = [
    {
      id: 't',
      releaseId: 'r',
      scenarioVersionId: 'v',
      allowedModes: ['Guided', 'Assessment'],
      reviewStatus: 'Approved',
    },
  ];
  const calls = mockBackend(t, async (path) =>
    path.endsWith('/trainings') ? trainings : undefined,
  );
  assert.equal(await api.getQrTrainings('qr/token'), trainings);
  await api.verifyParticipationCode('building/id', '001234');
  assert.equal(calls[0].path, '/api/qr/qr%2Ftoken/trainings');
  assert.deepEqual(calls[1], {
    path: '/api/buildings/building%2Fid/participation/verify',
    options: { json: { code: '001234' } },
  });
});
test('denied participation propagates backend problem without success fallback', async (t) => {
  const issue = new ApiError('invalid code', 403, { code: 'PARTICIPATION_CODE_INVALID' });
  mockBackend(t, async () => {
    throw issue;
  });
  await assert.rejects(api.verifyParticipationCode('b', 'bad'), (e) => e === issue);
});
const building = (overrides = {}) => ({
  buildingId: 'b',
  buildingName: 'B',
  visibility: 'Private',
  hasAccess: true,
  serviceStatus: 'Active',
  serviceEndsAt: null,
  canStartNewSessions: true,
  ...overrides,
});
const denied = () => new ApiError('cần mã', 403, { code: 'BUILDING_ACCESS_REQUIRED' });
test('the QR and its trainings are requested together, not one after the other', async (t) => {
  cache.clearQrCache();
  const gates = { resolve: deferred(), list: deferred() };
  const calls = mockBackend(t, (path) =>
    path.endsWith('/trainings') ? gates.list.promise : gates.resolve.promise,
  );
  const pending = api.loadQrBuilding('u1', 'tok');
  // Both are on the wire before either has answered.
  assert.deepEqual(
    calls.map((call) => call.path),
    ['/api/qr/tok', '/api/qr/tok/trainings'],
  );
  gates.list.resolve([{ id: 't' }]);
  gates.resolve.resolve(building());
  assert.deepEqual(await pending, { building: building(), trainings: [{ id: 't' }] });
});
test('a building that needs a participation code shows with no trainings and the refused list is swallowed', async (t) => {
  cache.clearQrCache();
  const locked = building({ hasAccess: false });
  mockBackend(t, async (path) => {
    if (path.endsWith('/trainings')) throw denied();
    return locked;
  });
  assert.deepEqual(await api.loadQrBuilding('u1', 'tok'), { building: locked, trainings: [] });
  // Even a list BE happened to answer is not shown without access.
  mockBackend(t, async (path) => (path.endsWith('/trainings') ? [{ id: 't' }] : locked));
  assert.deepEqual((await api.loadQrBuilding('u1', 'tok')).trainings, []);
});
test('a failed resolve wins over the list; a failed list keeps the building', async (t) => {
  cache.clearQrCache();
  const revoked = new ApiError('revoked', 410, { code: 'QR_REVOKED' });
  mockBackend(t, async (path) => {
    if (path.endsWith('/trainings')) throw denied();
    throw revoked;
  });
  await assert.rejects(api.loadQrBuilding('u1', 'tok'), (issue) => issue === revoked);
  const down = new ApiError('server', 500);
  mockBackend(t, async (path) => {
    if (path.endsWith('/trainings')) throw down;
    return building();
  });
  await assert.rejects(
    api.loadQrBuilding('u1', 'tok'),
    (issue) =>
      issue instanceof api.QrTrainingsError &&
      issue.cause === down &&
      issue.building.buildingId === 'b',
  );
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
});
test('the answer is cached briefly per account and token, and a failure forgets it', async (t) => {
  cache.clearQrCache();
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let fail = false;
  mockBackend(t, async (path) => {
    if (fail) throw new ApiError('gone', 404, { code: 'QR_NOT_FOUND' });
    return path.endsWith('/trainings') ? [{ id: 't' }] : building();
  });
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
  const loaded = await api.loadQrBuilding('u1', 'tok');
  assert.equal(api.cachedQrBuilding('u1', 'tok'), loaded);
  assert.equal(api.cachedQrBuilding('u2', 'tok'), null);
  assert.equal(api.cachedQrBuilding('u1', 'other'), null);
  t.mock.timers.tick(cache.QR_CACHE_MS - 1);
  assert.equal(api.cachedQrBuilding('u1', 'tok'), loaded);
  t.mock.timers.tick(1);
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
  await api.loadQrBuilding('u1', 'tok');
  fail = true;
  await assert.rejects(api.loadQrBuilding('u1', 'tok'));
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
  // Nobody signed in: nothing is stored.
  fail = false;
  await api.loadQrBuilding(null, 'tok');
  assert.equal(api.cachedQrBuilding('', 'tok'), null);
});
test('a participation code (right or wrong) and logout empty the cache, also for a load still in flight', async (t) => {
  cache.clearQrCache();
  const gate = deferred();
  let reject = false;
  mockBackend(t, async (path) => {
    if (path.includes('/participation/verify')) {
      if (reject) throw new ApiError('bad', 403, { code: 'PARTICIPATION_CODE_INVALID' });
      return undefined;
    }
    if (path.endsWith('/trainings')) return [];
    return gate.promise;
  });
  const stale = api.loadQrBuilding('u1', 'tok');
  await api.verifyParticipationCode('b', '001234');
  gate.resolve(building({ hasAccess: false }));
  await stale;
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
  await api.loadQrBuilding('u1', 'tok');
  assert.notEqual(api.cachedQrBuilding('u1', 'tok'), null);
  reject = true;
  await assert.rejects(api.verifyParticipationCode('b', 'bad'));
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
  await api.loadQrBuilding('u1', 'tok');
  const auth = await import('../../src/api/auth.ts?real');
  await auth.clearSession();
  assert.equal(api.cachedQrBuilding('u1', 'tok'), null);
});
