import assert from 'node:assert/strict';
import test from 'node:test';
import { distillChatTurnMemory } from './memoryDistiller.js';

test('skips distillation on ordinary text turns without attachments, fetched pages, or overflow', async () => {
  const result = await distillChatTurnMemory({
    userContent: 'Hej, hvordan går det?',
    assistantReply: 'Det går godt, tak!'
  });
  assert.equal(result, null);
});

test('extracts file, page, and rollingSummary notes via fast Gemini JSON response and deterministic fallback', async () => {
  const llmResult = await distillChatTurnMemory({
    userContent: 'Tjek disse tal',
    attachments: [{ name: 'bench.png', mimeType: 'image/png', size: 2048, dataBase64: 'QUJD' }],
    assistantReply: 'Tencent Hy4 scored 35 and runs at 90 tok/s.',
    searchResults: [{ ok: true, title: 'AA Leaderboard', url: 'https://artificialanalysis.ai/models', content: 'Hy4 index 35' }],
    overflowMessages: [
      { role: 'user', content: 'Vi snakkede om GPU priser.' },
      { role: 'assistant', content: 'Ja, RTX 5090 har 32 GB VRAM.' }
    ],
    geminiKeys: ['fake-key'],
    geminiModels: ['gemini-3.1-flash-lite'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      notes: [
                        { kind: 'file', title: 'bench.png', summary: 'Tencent Hy4: Index 35, 90 tok/s' },
                        {
                          kind: 'page',
                          title: 'AA Leaderboard',
                          url: 'https://artificialanalysis.ai/models',
                          summary: 'Leaderboard shows Hy4 index 35.'
                        }
                      ],
                      rollingSummary: 'Discussed RTX 5090 32 GB VRAM and GPU pricing.'
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      )
  });

  assert.ok(llmResult);
  assert.equal(llmResult.notes.length, 2);
  assert.equal(llmResult.notes[0].kind, 'file');
  assert.equal(llmResult.notes[0].pinned, true);
  assert.equal(llmResult.notes[1].kind, 'page');
  assert.match(llmResult.rollingSummary || '', /RTX 5090/);

  const fallbackResult = await distillChatTurnMemory({
    userContent: 'Read notes',
    attachments: [{ name: 'notes.txt', mimeType: 'text/plain', size: 42, textContent: 'API port is 8080, token TTL 15h.' }],
    assistantReply: 'Noted.',
    geminiKeys: ['fake-key'],
    geminiModels: ['gemini-3.1-flash-lite'],
    fetchImpl: async () => new Response('Server error', { status: 500 })
  });

  assert.ok(fallbackResult);
  assert.equal(fallbackResult.notes.length, 1);
  assert.equal(fallbackResult.notes[0].title, 'notes.txt');
  assert.match(fallbackResult.notes[0].summary, /8080/);
});
