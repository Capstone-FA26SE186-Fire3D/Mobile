import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgressGate } from '../../src/features/training/progress-throttle.ts';

const at = (bytesDone, overrides = {}) => ({
  phase: 'downloading',
  bytesDone,
  totalBytes: 1000,
  fileIndex: 1,
  ...overrides,
});
function gate(minIntervalMs = 200) {
  const clock = { now: 0 };
  return { clock, pass: createProgressGate(minIntervalMs, () => clock.now) };
}
test('the first report is drawn, repeats within the same percent are not', () => {
  const { pass } = gate();
  assert.equal(pass(at(100)), true);
  assert.equal(pass(at(101)), false);
  assert.equal(pass(at(104)), false);
});
test('a new whole percent, file or phase is drawn at once', () => {
  const { pass } = gate();
  pass(at(100));
  assert.equal(pass(at(105)), true); // 10% -> 11% (rounded as the ring shows it)
  assert.equal(pass(at(106)), false);
  assert.equal(pass(at(106, { fileIndex: 2 })), true);
  assert.equal(pass(at(106, { fileIndex: 2 })), false);
  assert.equal(pass(at(106, { fileIndex: 2, phase: 'verifying' })), true);
  assert.equal(pass(at(1000, { fileIndex: 2, phase: 'ready' })), true);
});
test('200 ms without a drawn report lets the next one through (byte count keeps moving)', () => {
  const { clock, pass } = gate();
  pass(at(100));
  clock.now = 199;
  assert.equal(pass(at(101)), false);
  clock.now = 200;
  assert.equal(pass(at(101)), true);
  clock.now = 399;
  assert.equal(pass(at(102)), false);
  // A clock that jumps back never mutes progress.
  clock.now = 50;
  assert.equal(pass(at(102)), true);
});
test('an unknown total counts as 0% and many reports collapse to a handful of draws', () => {
  const { clock, pass } = gate();
  assert.equal(pass(at(5, { totalBytes: 0 })), true);
  assert.equal(pass(at(900, { totalBytes: 0 })), false);
  const fresh = gate();
  let drawn = 0;
  // 10 000 native reports over one second for one 1 MB file.
  for (let i = 1; i <= 10_000; i++) {
    fresh.clock.now = i / 10;
    if (fresh.pass(at(i * 100, { totalBytes: 1_000_000 }))) drawn++;
  }
  assert.ok(drawn <= 101, `drawn ${drawn}`);
  assert.ok(drawn >= 100);
});
