import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TtsRateLimitError,
  TtsRouterState,
  TtsSupersededError,
  acquireUserTtsSlot,
  createInMemoryTtsCoordinator,
  executeTtsBatchViaRouter,
  executeTtsSingleViaRouter,
  parseTtsServers
} from './ttsRouter.js';

test('parses comma-separated remote Edge TTS URLs and rotates across local + 2 remote nodes', () => {
  const servers = parseTtsServers(
    ' https://edge-1.example.com/ , https://edge-2.example.com , local , https://edge-1.example.com '
  );
  assert.deepEqual(servers, ['https://edge-1.example.com', 'https://edge-2.example.com']);

  const state = new TtsRouterState({ servers });
  const picks = [];
  for (let i = 0; i < 6; i += 1) {
    picks.push(state.acquireNextNode({}, 1_000 + i).nodeId);
  }
  assert.deepEqual(picks, [
    'local',
    'https://edge-1.example.com',
    'https://edge-2.example.com',
    'local',
    'https://edge-1.example.com',
    'https://edge-2.example.com'
  ]);
});

test('enforces strict 3 req / 15s quota per endpoint without burning quota on uncalled nodes', async () => {
  const servers = ['https://tts1.example.com', 'https://tts2.example.com'];
  const state = new TtsRouterState({ servers });
  const coordinator = createInMemoryTtsCoordinator(state);
  const log = [];

  for (let i = 0; i < 9; i += 1) {
    const res = await executeTtsSingleViaRouter({
      text: `Tekst ${i}`,
      language: 'da',
      speed: 1,
      voice: 'da-DK-JeppeNeural',
      servers,
      coordinator,
      maxEndpointWaitMs: 0,
      synthesizeLocal: async () => {
        log.push('local');
        return { audio: new Uint8Array([1, 2]), source: 'edge', cacheable: true };
      },
      fetchImpl: async (url) => {
        log.push(String(url));
        return new Response(new Uint8Array([3, 4]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'x-fastlearn-tts-source': 'edge' }
        });
      }
    });
    assert.ok(res.audio.byteLength > 0);
  }

  assert.deepEqual(log, [
    'local',
    'https://tts1.example.com/api/tts',
    'https://tts2.example.com/api/tts',
    'local',
    'https://tts1.example.com/api/tts',
    'https://tts2.example.com/api/tts',
    'local',
    'https://tts1.example.com/api/tts',
    'https://tts2.example.com/api/tts'
  ]);

  // 10th request in same window hits TtsRateLimitError when maxEndpointWaitMs is 0
  await assert.rejects(
    () =>
      executeTtsSingleViaRouter({
        text: 'Over limit',
        servers,
        coordinator,
        maxEndpointWaitMs: 0,
        synthesizeLocal: async () => ({ audio: new Uint8Array([1]), source: 'edge' }),
        fetchImpl: async () => new Response(new Uint8Array([1]), { status: 200 })
      }),
    (err) => err instanceof TtsRateLimitError && err.status === 429 && err.retryAfterMs > 0
  );
});

test('waits briefly for saturated 15s endpoint window when maxEndpointWaitMs allows it', async () => {
  const servers = ['https://tts1.example.com', 'https://tts2.example.com'];
  const state = new TtsRouterState({
    servers,
    endpointWindowMs: 70,
    endpointMaxRequests: 1
  });
  const coordinator = createInMemoryTtsCoordinator(state);
  const hitNodes = [];

  for (let i = 0; i < 4; i += 1) {
    const res = await executeTtsSingleViaRouter({
      text: `Wait ${i}`,
      servers,
      coordinator,
      maxEndpointWaitMs: 500,
      synthesizeLocal: async () => ({ audio: new Uint8Array([1]), source: 'edge' }),
      fetchImpl: async () => new Response(new Uint8Array([2]), { status: 200 })
    });
    hitNodes.push(res.node);
  }

  assert.deepEqual(hitNodes, [
    'local',
    'https://tts1.example.com',
    'https://tts2.example.com',
    'local'
  ]);
});

test('fails over single TTS from cooled/failing local node to healthy remote SearchEdgeTTS server', async () => {
  const state = new TtsRouterState({
    servers: ['https://tts1.example.com', 'https://tts2.example.com']
  });
  const coordinator = createInMemoryTtsCoordinator(state);
  const called = [];

  const res = await executeTtsSingleViaRouter({
    text: 'Hej verden',
    language: 'da',
    speed: 1,
    voice: 'da-DK-JeppeNeural',
    servers: ['https://tts1.example.com', 'https://tts2.example.com'],
    apiKey: 'top-secret',
    coordinator,
    synthesizeLocal: async () => {
      called.push('local');
      throw new Error('Edge TTS WebSocket (bing/win-edge-143) returned HTTP 403');
    },
    fetchImpl: async (url, init) => {
      called.push(String(url));
      assert.equal(init.headers.Authorization, 'Bearer top-secret');
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          'content-type': 'audio/mpeg',
          'x-fastlearn-tts-source': 'edge',
          'x-fastlearn-tts-voice': 'da-DK-JeppeNeural'
        }
      });
    }
  });

  assert.deepEqual(called, ['local', 'https://tts1.example.com/api/tts']);
  assert.equal(res.node, 'https://tts1.example.com');
  assert.equal(res.source, 'remote:edge');
  assert.equal(res.cacheable, true);
  assert.deepEqual(Array.from(res.audio), [1, 2, 3, 4]);

  // Third endpoint (tts2) was never contacted so it kept all 3 quota slots.
  const snap = state.snapshot(Date.now());
  assert.equal(snap.find((n) => n.id === 'https://tts2.example.com').windowRequests, 0);
  const nextOrder = state.selectOrderedNodes(Date.now()).nodes;
  assert.notEqual(nextOrder[0], 'local');
  assert.equal(nextOrder[nextOrder.length - 1], 'local');
});

test('spills missing batch speeds seamlessly from partial local failure to remote SearchEdgeTTS node', async () => {
  const state = new TtsRouterState({
    servers: ['https://tts1.example.com', 'https://tts2.example.com']
  });
  const coordinator = createInMemoryTtsCoordinator(state);
  const received = [];
  const remoteRequestedSpeeds = [];

  const missing = await executeTtsBatchViaRouter({
    text: 'Godmorgen',
    language: 'da',
    speeds: [1, 0.7, 0.5],
    voice: 'da-DK-JeppeNeural',
    servers: ['https://tts1.example.com', 'https://tts2.example.com'],
    coordinator,
    synthesizeLocalBatch: async (requested, emitVariant) => {
      assert.deepEqual(requested, [1, 0.7, 0.5]);
      // Local succeeds only on speed 1; 0.7 and 0.5 fail
      await emitVariant({
        speed: 1,
        audio: new Uint8Array([10, 11]),
        source: 'edge',
        voice: 'da-DK-JeppeNeural'
      });
    },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init.body));
      remoteRequestedSpeeds.push({ url: String(url), speeds: body.speeds });
      const lines = [
        JSON.stringify({
          speed: 0.7,
          audioBase64: Buffer.from([20, 21]).toString('base64'),
          source: 'edge',
          voice: 'da-DK-JeppeNeural'
        }),
        JSON.stringify({
          speed: 0.5,
          audioBase64: Buffer.from([30, 31]).toString('base64'),
          source: 'bing-http',
          voice: 'da-DK-JeppeNeural'
        })
      ].join('\n') + '\n';
      return new Response(lines, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' }
      });
    },
    onVariant: async (variant) => {
      received.push(variant);
    }
  });

  assert.deepEqual(missing, []);
  assert.deepEqual(remoteRequestedSpeeds, [
    { url: 'https://tts1.example.com/api/tts/batch', speeds: [0.7, 0.5] }
  ]);
  assert.equal(received.length, 3);
  assert.deepEqual(Array.from(received.find((v) => v.speed === 1).audio), [10, 11]);
  assert.equal(received.find((v) => v.speed === 0.7).source, 'remote:edge');
  assert.equal(received.find((v) => v.speed === 0.5).source, 'bing-http');
});

test('enforces 4 req / 10s per user and single-slot latest-wins queue (deterministic & async)', async () => {
  const state = new TtsRouterState({
    servers: ['https://tts1.example.com', 'https://tts2.example.com']
  });

  // First 4 requests for user A pass immediately within 10s window
  for (let i = 0; i < 4; i += 1) {
    const res = state.enterUserQueue({ userId: 'user-a' }, 1_000 + i * 100);
    assert.equal(res.status, 'ready');
  }

  // Request 5 queues; Request 6 supersedes 5; Request 7 supersedes 6
  const q5 = state.enterUserQueue({ userId: 'user-a' }, 2_000);
  const q6 = state.enterUserQueue({ userId: 'user-a' }, 2_100);
  const q7 = state.enterUserQueue({ userId: 'user-a' }, 2_200);
  assert.equal(q5.status, 'queued');
  assert.equal(q6.status, 'queued');
  assert.equal(q7.status, 'queued');

  assert.equal(state.claimUserQueue({ userId: 'user-a', ticketId: q5.ticketId }, 11_001).status, 'superseded');
  assert.equal(state.claimUserQueue({ userId: 'user-a', ticketId: q6.ticketId }, 11_001).status, 'superseded');
  assert.equal(state.claimUserQueue({ userId: 'user-a', ticketId: q7.ticketId }, 11_001).status, 'ready');

  // Different user is completely isolated
  assert.equal(state.enterUserQueue({ userId: 'user-b' }, 2_200).status, 'ready');

  // Async wait behavior with TtsSupersededError
  const fastState = new TtsRouterState({
    userWindowMs: 70,
    userMaxRequests: 4
  });
  const fastCoord = createInMemoryTtsCoordinator(fastState);
  for (let i = 0; i < 4; i += 1) {
    const slot = await acquireUserTtsSlot({ userId: 'async-user', coordinator: fastCoord });
    assert.equal(slot.queued, false);
  }

  const p5 = acquireUserTtsSlot({ userId: 'async-user', coordinator: fastCoord }).then(
    () => 'ok-5',
    (err) => (err instanceof TtsSupersededError ? 'superseded-5' : 'other-err')
  );
  const p6 = acquireUserTtsSlot({ userId: 'async-user', coordinator: fastCoord }).then(
    () => 'ok-6',
    (err) => (err instanceof TtsSupersededError ? 'superseded-6' : 'other-err')
  );
  const p7 = acquireUserTtsSlot({ userId: 'async-user', coordinator: fastCoord }).then(
    (slot) => (slot.queued ? 'ok-7' : 'not-queued-7'),
    (err) => `err-7:${err?.message}`
  );

  const outcomes = await Promise.all([p5, p6, p7]);
  assert.deepEqual(outcomes, ['superseded-5', 'superseded-6', 'ok-7']);
});
