// Mobile#132 (BE#259): rejection cases of the organization 3D trial on the QA-passed ReleasePackage, and the evidence
// (build kind, artifact id, hashes) recorded for the test report. Pure rules: no device, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../src/api/types/common.ts';
import {
  acquirePlaytestGrant,
  assertPlaytestGrant,
  assertPlaytestPackage,
  assertSamePackage,
  createPlaytestKeys,
  describePlaytestProblem,
  handoffView,
  packageSourceOf,
  playtestEvidence,
} from '../../src/features/playtest/playtest-flow.ts';

const hash = (c) => c.repeat(64);
const pin = {
  artifactId: 'release-artifact',
  validationRunId: 'qa-run',
  packageHash: hash('a'),
  manifestHash: hash('b'),
  buildTarget: 'Android',
  protocolVersion: '1',
  manifestSchemaVersion: '1',
  packageSource: 'ReleasePackage',
};
const status = (over = {}) => ({
  id: 'trial-1',
  buildingId: 'building',
  revisionId: 'rev',
  scenarioVersionId: 'version',
  status: 'Created',
  runtimeVersion: null,
  package: { ...pin },
  grant: null,
  acknowledgedSequence: 0,
  boundToMobile: true,
  launchSession: true,
  recovery: { canStart: true, canReissueGrant: false, canSync: false, canCancel: true },
  completion: null,
  ...over,
});
const grant = (over = {}) => ({
  ...pin,
  playtestId: 'trial-1',
  scenarioVersionId: 'version',
  actorId: 'org-user',
  runtimeVersion: '2.5.0',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  generation: 1,
  launchGrant: 'jwt',
  ...over,
});
const problem = (s, code) => new ApiError(code, s, { code });
const memory = () => {
  const map = new Map();
  return {
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => void map.set(k, v),
    removeItem: async (k) => void map.delete(k),
  };
};

test('evidence records build kind, package id, QA run and both hashes; legacy playtests stay PlaytestPackage', () => {
  assert.deepEqual(playtestEvidence(status()), {
    playtestId: 'trial-1',
    scenarioVersionId: 'version',
    revisionId: 'rev',
    packageSource: 'ReleasePackage',
    artifactId: 'release-artifact',
    validationRunId: 'qa-run',
    packageHash: hash('a'),
    manifestHash: hash('b'),
    buildTarget: 'Android',
    runtimeVersion: '2.5.0',
  });
  const { packageSource, ...legacyPin } = pin;
  assert.equal(packageSource, 'ReleasePackage');
  assert.equal(playtestEvidence(status({ package: legacyPin })).packageSource, 'PlaytestPackage');
  assert.equal(packageSourceOf({}), 'PlaytestPackage');
  assert.equal(packageSourceOf({ packageSource: 'LearnerPackage' }), null);
  assert.ok(!JSON.stringify(playtestEvidence(status())).match(/https?:|jwt|code/i));
});

test('expired QR is rejected with a "create a new code" message', () => {
  for (const code of ['PLAYTEST_HANDOFF_EXPIRED', 'PLAYTEST_HANDOFF_REVOKED'])
    assert.match(describePlaytestProblem(problem(409, code), ''), /hết hạn.*Tạo mã mới/);
});

test('already used QR is rejected', () => {
  assert.match(describePlaytestProblem(problem(409, 'PLAYTEST_HANDOFF_USED'), ''), /đã được dùng/);
});

test('wrong organization (404 on redeem) is rejected', () => {
  assert.match(describePlaytestProblem(problem(404, 'NOT_FOUND'), ''), /tổ chức khác/);
  assert.match(
    describePlaytestProblem(problem(404, 'PLAYTEST_HANDOFF_INVALID'), ''),
    /không thuộc tài khoản này/,
  );
});

test('learner account is rejected before redeem and on a BE 403', () => {
  assert.equal(handoffView(true, { role: 'Trainee' }), 'wrong-role');
  assert.equal(handoffView(true, { role: 'PlatformAdmin' }), 'wrong-role');
  assert.match(
    describePlaytestProblem(problem(403, 'FORBIDDEN'), ''),
    /chỉ dành cho tài khoản tổ chức/,
  );
});

test('changed package is rejected locally and from BE (stale, QA, mismatch, revoked)', () => {
  const verified = playtestEvidence(status());
  assert.doesNotThrow(() => assertSamePackage(verified, status()));
  for (const changed of [
    { artifactId: 'rebuilt' },
    { packageHash: hash('c') },
    { manifestHash: hash('d') },
    { validationRunId: 'qa-2' },
    { packageSource: 'PlaytestPackage' },
  ])
    assert.throws(
      () => assertSamePackage(verified, status({ package: { ...pin, ...changed } })),
      (e) => e.code === 'PLAYTEST_PACKAGE_CHANGED',
    );
  assert.throws(() => assertSamePackage(verified, status({ revisionId: 'rev-2' })));
  assert.throws(() => assertSamePackage(verified, status({ scenarioVersionId: 'version-2' })));
  assert.match(describePlaytestProblem(problem(409, 'PLAYTEST_PACKAGE_STALE'), ''), /đã đổi/);
  assert.match(describePlaytestProblem({ code: 'PLAYTEST_PACKAGE_CHANGED' }, ''), /đã đổi/);
  assert.match(
    describePlaytestProblem(problem(409, 'PLAYTEST_PACKAGE_QA_NOT_PASSED'), ''),
    /chưa đạt QA/,
  );
  assert.match(
    describePlaytestProblem(problem(409, 'PLAYTEST_PACKAGE_MISMATCH'), ''),
    /không khớp/,
  );
  assert.match(
    describePlaytestProblem(problem(409, 'PACKAGE_METADATA_MISMATCH'), ''),
    /không khớp/,
  );
  assert.match(describePlaytestProblem(problem(409, 'PLAYTEST_PACKAGE_REVOKED'), ''), /thu hồi/);
});

test('unknown package kind is refused, never guessed', () => {
  assert.throws(
    () => assertPlaytestPackage(status({ package: { ...pin, packageSource: 'LearnerPackage' } })),
    (e) => e.code === 'PACKAGE_SOURCE_UNKNOWN',
  );
  assert.match(describePlaytestProblem({ code: 'PACKAGE_SOURCE_UNKNOWN' }, ''), /cập nhật FET3D/);
});

test('incompatible runtime is rejected (BE code, status runtime, protocol, schema, target)', () => {
  assert.match(describePlaytestProblem(problem(409, 'RUNTIME_INCOMPATIBLE'), ''), /2\.5\.0/);
  for (const bad of [
    status({ runtimeVersion: '2.0.0' }),
    status({ package: { ...pin, protocolVersion: '2' } }),
    status({ package: { ...pin, manifestSchemaVersion: '2' } }),
    status({ package: { ...pin, buildTarget: 'WebGL' } }),
  ])
    assert.throws(() => assertPlaytestPackage(bad));
  assert.throws(() => assertPlaytestGrant(grant({ runtimeVersion: '2.0.0' }), status()), /2\.0\.0/);
});

test('grant build kind: /start must match the pin; BE#259 reissue default is tolerated only for the legacy name', () => {
  assert.equal(
    assertPlaytestGrant(grant(), status(), Date.now(), 'start').artifactId,
    'release-artifact',
  );
  assert.throws(
    () =>
      assertPlaytestGrant(
        grant({ packageSource: 'PlaytestPackage' }),
        status(),
        Date.now(),
        'start',
      ),
    /loại gói/,
  );
  // /launch-grants of BE#259 does not send packageSource, so the API defaults it to PlaytestPackage.
  assert.ok(
    assertPlaytestGrant(
      grant({ packageSource: 'PlaytestPackage' }),
      status(),
      Date.now(),
      'reissue',
    ),
  );
  const { packageSource, ...legacyPin } = pin;
  assert.equal(packageSource, 'ReleasePackage');
  const legacy = status({ package: legacyPin });
  for (const op of ['start', 'reissue']) {
    assert.throws(() => assertPlaytestGrant(grant(), legacy, Date.now(), op), /loại gói/);
    assert.throws(
      () => assertPlaytestGrant(grant({ packageSource: 'X' }), status(), Date.now(), op),
      /loại gói/,
    );
  }
  // Legacy PlaytestPackage session without packageSource on either side still opens.
  const { packageSource: _drop, ...legacyGrant } = grant();
  assert.ok(assertPlaytestGrant(legacyGrant, legacy, Date.now(), 'start'));
});

test('a refused /start (stale package) never retries, reissues or uses a second Trial unit', async () => {
  const calls = [];
  const api = {
    getStatus: async () => (calls.push('status'), status()),
    start: async () => {
      calls.push('start');
      throw problem(409, 'PLAYTEST_PACKAGE_STALE');
    },
    reissue: async () => assert.fail('must not reissue'),
  };
  const keys = createPlaytestKeys(memory(), () => crypto.randomUUID());
  await assert.rejects(
    acquirePlaytestGrant(api, keys, 'org-user', status()),
    (e) => e.payload?.code === 'PLAYTEST_PACKAGE_STALE',
  );
  assert.deepEqual(calls, ['start']);
});
