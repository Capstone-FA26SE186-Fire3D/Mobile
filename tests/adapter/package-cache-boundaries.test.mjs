import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPackage } from '../support/package-fixture.mjs';
import '../support/fakes/expo-file-system.mjs';
const cache = await import('../../src/features/training/package-cache.native.ts');
test('ready lookup returns local scenario without fetching or contacting authorization', async (t) => {
  const fs = globalThis.__fs;
  fs.reset();
  t.after(() => fs.reset());
  const pkg = buildPackage({ seed: 'read-scenario' });
  pkg.seed(fs);
  const scenario = await cache.readPackageScenario(pkg.pin);
  assert.equal(scenario.seed, 'read-scenario');
  assert.equal(await cache.cachedPackagePath(pkg.pin), pkg.manifestPath);
  assert.equal(fs.downloadLog.length, 0);
});
test('a different release pin cannot use the cached manifest of another release', async (t) => {
  const fs = globalThis.__fs;
  fs.reset();
  t.after(() => fs.reset());
  const pkg = buildPackage({ seed: 'foreign' });
  pkg.seed(fs);
  const foreign = { ...pkg.pin, releaseId: 'other-release' };
  await assert.rejects(cache.assertPackageReady(foreign, pkg.manifestPath));
  assert.ok(fs.files.has(pkg.folder(false) + '/manifest.json'));
});
test('available storage becoming zero stops new downloads without deleting verified chunks', async (t) => {
  const fs = globalThis.__fs;
  fs.reset();
  t.after(() => {
    delete fs.freeBytes;
    fs.reset();
  });
  const pkg = buildPackage({ seed: 'space' });
  pkg.serve(fs);
  pkg.seed(fs, { paths: ['manifest.json', 'floors/L1.bundle'] });
  fs.freeBytes = 0;
  await assert.rejects(
    cache.prepareVerifiedPackage(pkg.plan(), { refresh: async () => pkg.plan() }),
    (e) => e.name === 'PackageStorageFull',
  );
  assert.equal(fs.downloadLog.length, 0);
  assert.ok(fs.files.has(pkg.folder(false) + '/floors/L1.bundle'));
});

test('playtest and published release share bytes only on a verified matching cache key', async (t) => {
  const { cachedPlaytestPackage, playtestPin } = await import('../../src/api/playtest.ts');
  const fs = globalThis.__fs;
  fs.reset();
  t.after(() => fs.reset());
  const pkg = buildPackage({ revisionId: 'rev-7' });
  pkg.seed(fs);
  const status = {
    id: 'p',
    buildingId: pkg.pin.buildingId,
    revisionId: pkg.pin.revisionId,
    scenarioVersionId: '44444444-4444-4444-8444-444444444444',
    launchSession: true,
    package: {
      artifactId: 'artifact',
      validationRunId: 'qa',
      buildTarget: 'Android',
      protocolVersion: '1',
      manifestSchemaVersion: '1',
      manifestHash: pkg.manifestHash,
      packageHash: 'b'.repeat(64),
    },
  };
  assert.equal(await cache.cachedPackagePath(playtestPin(status)), null);
  status.scenarioVersionId = pkg.pin.releaseId;
  assert.equal(await cache.cachedPackagePath(playtestPin(status)), pkg.manifestPath);
  assert.equal(await cachedPlaytestPackage({ ...status, launchSession: false }), null);
  assert.throws(() => playtestPin({ ...status, package: { ...status.package, artifactId: '' } }));
  assert.equal(fs.downloadLog.length, 0);
});
