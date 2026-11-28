import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, mockFetch, json } from '../support/http.mjs';
const { apiClient, DEFAULT_TIMEOUT_MS, WRITE_TIMEOUT_MS } = await import('../../src/api/client.ts');
const { NetworkError, isNetworkError } = await import('../../src/api/types/common.ts');
test('query arrays append to existing query without losing false or zero', async (t) => {
  const calls = mockFetch(t, () => json(200, {}));
  await apiClient.request('items?fixed=1', {
    query: { tag: ['a b', 'đ'], zero: 0, flag: false, absent: null, missing: undefined },
  });
  assert.equal(calls[0].url.pathname, '/items');
  assert.deepEqual(calls[0].url.searchParams.getAll('tag'), ['a b', 'đ']);
  assert.equal(calls[0].url.searchParams.get('fixed'), '1');
  assert.equal(calls[0].url.searchParams.get('zero'), '0');
  assert.equal(calls[0].url.searchParams.get('flag'), 'false');
  assert.equal(calls[0].url.searchParams.has('absent'), false);
});
test('JSON chooses POST, preserves custom headers and overrides a stale bearer', async (t) => {
  const calls = mockFetch(t, () => json(200, {}));
  await apiClient.request('/items', {
    json: { enabled: false },
    accessToken: 'new',
    headers: { Authorization: 'Bearer old', 'Idempotency-Key': 'k' },
  });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer new');
  assert.equal(calls[0].headers.get('idempotency-key'), 'k');
  assert.equal(calls[0].headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(calls[0].body), { enabled: false });
});
test('raw body keeps explicit method and does not invent a JSON content type', async (t) => {
  const calls = mockFetch(t, () => json(204));
  await apiClient.request('/items', { method: 'PUT', body: 'bytes' });
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].body, 'bytes');
  assert.equal(calls[0].headers.has('content-type'), false);
});
test('body and json together fail before transport', async (t) => {
  const calls = mockFetch(t, () => {
    throw Error('unexpected fetch');
  });
  await assert.rejects(apiClient.request('/items', { body: 'x', json: {} }), TypeError);
  assert.equal(calls.length, 0);
});
/** A fetch that never answers and rejects like the platform does once its signal aborts. */
const hang = (call) =>
  new Promise((_, reject) => {
    const stop = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    if (call.signal.aborted) stop();
    else call.signal.addEventListener('abort', stop, { once: true });
  });
test('a read that gets no answer in 15 s fails as a NetworkError', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = mockFetch(t, hang);
  const pending = assert.rejects(
    apiClient.request('/items'),
    (issue) =>
      issue instanceof NetworkError &&
      isNetworkError(issue) &&
      /timed out/.test(issue.cause.message),
  );
  await Promise.resolve();
  assert.equal(DEFAULT_TIMEOUT_MS, 15_000);
  t.mock.timers.tick(DEFAULT_TIMEOUT_MS - 1);
  assert.equal(calls[0].signal.aborted, false);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(calls[0].signal.aborted, true);
});
test('a call that sends JSON gets 30 s before it fails as a NetworkError', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = mockFetch(t, hang);
  const pending = assert.rejects(apiClient.request('/items', { json: { a: 1 } }), NetworkError);
  await Promise.resolve();
  assert.equal(WRITE_TIMEOUT_MS, 30_000);
  t.mock.timers.tick(WRITE_TIMEOUT_MS - 1);
  assert.equal(calls[0].signal.aborted, false);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(calls[0].signal.aborted, true);
});
test('a stalled response body is cut off by the same timeout', async (t) => {
  mockFetch(t, (call) => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => hang(call),
  }));
  await assert.rejects(apiClient.request('/items', { timeoutMs: 10 }), NetworkError);
});
test('an upload (raw body) gets no default timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred();
  const calls = mockFetch(t, () => gate.promise);
  const pending = apiClient.request('/avatar', { method: 'PUT', body: 'bytes' });
  await Promise.resolve();
  t.mock.timers.tick(10 * 60_000);
  assert.equal(calls[0].signal.aborted, false);
  gate.resolve(json(200, { ok: true }));
  assert.deepEqual(await pending, { ok: true });
});
test('a caller abort stays an AbortError and still cancels the request', async (t) => {
  const calls = mockFetch(t, hang);
  const controller = new AbortController();
  const pending = assert.rejects(
    apiClient.request('/items', { signal: controller.signal }),
    (issue) => issue.name === 'AbortError' && !(issue instanceof NetworkError),
  );
  await Promise.resolve();
  controller.abort();
  await pending;
  assert.equal(calls[0].signal.aborted, true);
  const before = new AbortController();
  before.abort();
  await assert.rejects(
    apiClient.request('/items', { signal: before.signal }),
    (issue) => issue.name === 'AbortError',
  );
});
test('an answer in time clears the timer and a transport failure stays a NetworkError', async (t) => {
  mockFetch(t, (_, n) => {
    if (n === 1) return json(200, { ok: 1 });
    throw new TypeError('fetch failed');
  });
  assert.deepEqual(await apiClient.request('/items', { timeoutMs: 20 }), { ok: 1 });
  await new Promise((done) => setTimeout(done, 40));
  await assert.rejects(apiClient.request('/items'), NetworkError);
});
