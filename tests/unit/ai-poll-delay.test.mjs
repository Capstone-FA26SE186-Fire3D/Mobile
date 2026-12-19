import test from 'node:test';
import assert from 'node:assert/strict';
import { aiPollDelay } from '../../src/features/ai/poll-delay.ts';

test('a pending answer is checked after 1 s, 2 s, 3 s, then every 5 s', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 50].map((attempt) => aiPollDelay(attempt)),
    [1000, 2000, 3000, 5000, 5000, 5000],
  );
});
test('a nonsense attempt number falls back to the steady 5 s', () => {
  for (const attempt of [-1, 1.5, NaN, Infinity]) assert.equal(aiPollDelay(attempt), 5000);
});
