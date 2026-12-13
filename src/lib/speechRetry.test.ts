import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRetryableTtsStatus,
  RetryableTtsError,
  runWithTransientTtsRetry
} from './speechRetry.ts';

test('runWithTransientTtsRetry recovers transparently after transient 502', async () => {
  let calls = 0;
  const result = await runWithTransientTtsRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw new RetryableTtsError('TTS returned HTTP 502 (application/json)', 502);
      }
      return 'audio-ok';
    },
    { delaysMs: [1, 1] }
  );

  assert.equal(result, 'audio-ok');
  assert.equal(calls, 2);
});

test('runWithTransientTtsRetry does not retry non-retryable 400 errors', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runWithTransientTtsRetry(
        async () => {
          calls += 1;
          const err = new Error('Bad request') as Error & { status: number };
          err.status = 400;
          throw err;
        },
        { delaysMs: [1, 1] }
      ),
    /Bad request/
  );

  assert.equal(calls, 1);
  assert.equal(isRetryableTtsStatus(400), false);
  assert.equal(isRetryableTtsStatus(502), true);
});

test('runWithTransientTtsRetry stops immediately when signal aborts', async () => {
  const controller = new AbortController();
  let calls = 0;

  const pending = runWithTransientTtsRetry(
    async () => {
      calls += 1;
      controller.abort();
      throw new RetryableTtsError('502', 502);
    },
    { signal: controller.signal, delaysMs: [50] }
  );

  await assert.rejects(() => pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('runWithTransientTtsRetry cancels pending retry delay immediately on abort', async () => {
  const controller = new AbortController();
  let calls = 0;

  const startedAt = Date.now();
  const pending = runWithTransientTtsRetry(
    async () => {
      calls += 1;
      setTimeout(() => controller.abort(), 5);
      throw new RetryableTtsError('502', 502);
    },
    { signal: controller.signal, delaysMs: [5_000] }
  );

  await assert.rejects(() => pending, { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(Date.now() - startedAt < 500, true);
});
