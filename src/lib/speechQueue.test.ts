import assert from 'node:assert/strict';
import test from 'node:test';
import { ClientSpeechQueue } from './speechQueue.ts';
import {
  createSupersededTtsError,
  isAbortLikeError,
  isSupersededTtsError,
  runWithTransientTtsRetry
} from './speechRetry.ts';

test('ClientSpeechQueue executes first 4 requests immediately and replaces queued slot (latest-wins)', async () => {
  const queue = new ClientSpeechQueue({ windowMs: 80, maxRequests: 4 });
  const executed: number[] = [];

  for (let i = 1; i <= 4; i += 1) {
    const res = await queue.enqueue(async () => {
      executed.push(i);
      return i;
    });
    assert.equal(res, i);
  }

  // Requests 5, 6, 7 hit the 4-request window. Only 7 survives the single-slot queue.
  const p5 = queue
    .enqueue(async () => {
      executed.push(5);
      return 5;
    })
    .then(
      () => 'ok-5',
      (err) => (isSupersededTtsError(err) && isAbortLikeError(err) ? 'superseded-5' : 'err-5')
    );

  const p6 = queue
    .enqueue(async () => {
      executed.push(6);
      return 6;
    })
    .then(
      () => 'ok-6',
      (err) => (isSupersededTtsError(err) && isAbortLikeError(err) ? 'superseded-6' : 'err-6')
    );

  const p7 = queue.enqueue(async () => {
    executed.push(7);
    return 7;
  });

  const [r5, r6, r7] = await Promise.all([p5, p6, p7]);
  assert.equal(r5, 'superseded-5');
  assert.equal(r6, 'superseded-6');
  assert.equal(r7, 7);
  assert.deepEqual(executed, [1, 2, 3, 4, 7]);
});

test('ClientSpeechQueue aborts waiting queued request when AbortSignal triggers', async () => {
  const queue = new ClientSpeechQueue({ windowMs: 200, maxRequests: 2 });
  await queue.enqueue(async () => 'one');
  await queue.enqueue(async () => 'two');

  const controller = new AbortController();
  const queuedPromise = queue.enqueue(async () => 'three', controller.signal);
  assert.equal(queue.snapshot().hasQueued, true);

  controller.abort();
  await assert.rejects(() => queuedPromise, (err) => isAbortLikeError(err, controller.signal));
  assert.equal(queue.snapshot().hasQueued, false);
});

test('runWithTransientTtsRetry never retries superseded TTS errors', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runWithTransientTtsRetry(async () => {
        calls += 1;
        throw createSupersededTtsError();
      }),
    (err) => isSupersededTtsError(err) && isAbortLikeError(err)
  );
  assert.equal(calls, 1);
});
