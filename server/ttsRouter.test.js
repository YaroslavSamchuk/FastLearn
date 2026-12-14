import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TtsRouterState,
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
  const first = state.selectOrderedNodes(1_000).nodes;
  const second = state.selectOrderedNodes(1_000).nodes;
  const third = state.selectOrderedNodes(1_000).nodes;

  assert.equal(first[0], 'local');
  assert.equal(second[0], 'https://edge-1.example.com');
  assert.equal(third[0], 'https://edge-2.example.com');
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

  // Next selection must place local into cooldown at the tail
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
