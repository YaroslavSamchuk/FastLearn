import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendRecoveredSearchEvidenceToTurns,
  buildChatContextTurns,
  buildChatMemoryContextBlock,
  buildStableChatAnchorBlock,
  buildVolatileTurnContext,
  compactActiveContentsToolHistory,
  compactMessagesSources,
  computeCacheAlignedWindowStart,
  extractSearchDigest,
  formatAssistantContextWithSources,
  formatMessageTimestamp,
  mergeChatMemory,
  sanitizeAttachmentMeta,
  sanitizeAttachmentPayloads,
  selectDynamicChatMemories
} from './historyCompactor.js';
import { selectStickyKeyOrder } from './geminiFiles.js';

test('extracts deduplicated compact sources capped at 15 items', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    title: `Title ${i + 1}`,
    url: `https://site${i + 1}.example.com/page`,
    site: `site${i + 1}.example.com`,
    snippet: `Snippet text ${i + 1}`
  }));
  const digest = extractSearchDigest([{ ok: true, results }]);
  assert.equal(digest.length, 15);
  assert.equal(digest[0].site, 'site1.example.com');
  assert.equal(digest[0].title, 'Title 1');
  assert.ok(digest[0].note);
});

test('keeps notes on latest 2 assistant turns and compacts older messages to site + title only', () => {
  const history = [
    {
      role: 'assistant',
      content: 'First reply',
      sources: [{ site: 'github.com', title: 'Repo A', url: 'https://github.com/a', note: 'Old note' }]
    },
    {
      role: 'assistant',
      content: 'Second reply',
      sources: [{ site: 'reddit.com', title: 'Thread B', url: 'https://reddit.com/b', note: 'Mid note' }]
    },
    {
      role: 'assistant',
      content: 'Third reply',
      sources: [{ site: 'en.wikipedia.org', title: 'Denmark', url: 'https://en.wikipedia.org/wiki/Denmark', note: 'Recent note' }]
    }
  ];

  const compacted = compactMessagesSources(history, 2);
  assert.equal(compacted[0].sources[0].note, undefined);
  assert.equal(compacted[0].sources[0].url, undefined);
  assert.deepEqual(compacted[0].sources[0], { site: 'github.com', title: 'Repo A' });
  assert.equal(compacted[1].sources[0].note, 'Mid note');
  assert.equal(compacted[2].sources[0].note, 'Recent note');

  assert.match(formatAssistantContextWithSources('Old', history[0].sources, 4), /\[Earlier sources.*: github\.com \(Repo A\)\]/);
  assert.match(formatAssistantContextWithSources('New', history[2].sources, 1), /\[Checked sources: en\.wikipedia\.org — Denmark: Recent note\]/);
});

test('keeps latest 2 tool-response turns uncompacted, shrinks older rounds conservatively, and recovers failover evidence', () => {
  const mkToolTurn = (name, result) => [
    { role: 'model', parts: [{ functionCall: { name, args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { name, response: { result } } }] }
  ];

  const contents = [
    { role: 'user', parts: [{ text: 'Q' }] },
    ...mkToolTurn('web_search', {
      ok: true,
      query: 'first',
      results: [{ site: 'a.com', title: 'A', url: 'https://a.com', snippet: 'S', content: 'VERY LONG CONTENT '.repeat(80) }]
    }),
    ...mkToolTurn('fetch_url', {
      ok: true,
      url: 'https://b.com',
      site: 'b.com',
      title: 'B',
      content: 'ROUND 2 FULL CONTENT'
    }),
    ...mkToolTurn('fetch_url', {
      ok: true,
      url: 'https://c.com',
      site: 'c.com',
      title: 'C',
      content: 'ROUND 3 FRESH CONTENT'
    })
  ];

  const trimmed = compactActiveContentsToolHistory(contents);
  const round1Result = trimmed[2].parts[0].functionResponse.response.result;
  const round2Result = trimmed[4].parts[0].functionResponse.response.result;
  const round3Result = trimmed[6].parts[0].functionResponse.response.result;
  assert.equal(round1Result.compacted, true);
  assert.equal(round1Result.results[0].site, 'a.com');
  assert.ok(round1Result.results[0].excerpt.length > 200);
  assert.equal(round2Result.content, 'ROUND 2 FULL CONTENT');
  assert.equal(round3Result.content, 'ROUND 3 FRESH CONTENT');

  const recoveredTurns = appendRecoveredSearchEvidenceToTurns(
    [{ role: 'user', parts: [{ text: 'What is exact IQ3_XS size?' }] }],
    [{ ok: true, url: 'https://huggingface.co/mradermacher/K2-Horizon-7B-GGUF', content: 'K2-Horizon-7B-IQ3_XS.gguf 4.27 GB' }]
  );
  assert.match(recoveredTurns[0].parts[1].text, /4\.27 GB/);

  const singleLongContent = 'A'.repeat(4200) + ' SYNTHETIC_TAIL_FACT';
  const recoveredSingle = appendRecoveredSearchEvidenceToTurns(
    [{ role: 'user', parts: [{ text: 'Read https://example.com/ok and https://example.com/fail' }] }],
    [
      { ok: true, url: 'https://example.com/ok', content: singleLongContent },
      { ok: false, url: 'https://example.com/fail', error: 'Search server HTTP 403' }
    ]
  );
  assert.match(recoveredSingle[0].parts[1].text, /SYNTHETIC_TAIL_FACT/);
  assert.match(recoveredSingle[0].parts[1].text, /Search server HTTP 403/);
});

test('keeps 41-message history window (20 exchanges), drops orphan leading assistant turn, and formats timestamps', () => {
  const history = Array.from({ length: 45 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message ${i + 1}`,
    createdAt: `2026-11-27T10:${String(i).padStart(2, '0')}:00.000Z`
  }));

  const turns = buildChatContextTurns(history, {
    language: 'da',
    timeZone: 'Europe/Copenhagen',
    lockLatestMessage: (text) => `LOCKED\n${text}`
  });

  assert.equal(turns.length, 41);
  assert.equal(turns[0].role, 'user');
  assert.match(turns[0].parts[0].text, /^\[Fri 2026-11-27 11:04 (GMT\+1|CET)\]\nMessage 5$/);
  assert.match(turns[40].parts[0].text, /^LOCKED\n\[Fri 2026-11-27 11:44 (GMT\+1|CET)\]\nMessage 45$/);
  assert.equal(formatMessageTimestamp('2026-11-27T11:17:00.000Z', 'Invalid/Zone'), '[Fri 2026-11-27 11:17 UTC]');

  // When an even slice leaves a leading assistant turn, strip it so history starts with user.
  const evenSliceTurns = buildChatContextTurns(history, {
    language: 'da',
    timeZone: 'UTC',
    maxMessages: 40
  });
  assert.equal(evenSliceTurns[0].role, 'user');
  assert.equal(evenSliceTurns.length, 39);

  // Detailed web sources last 3 turns; turns 4..6 keep brief breadcrumbs; >6 turns back are pruned.
  assert.match(
    formatAssistantContextWithSources('Recent 5', [{ site: 'example.com', title: 'Kept' }], 5),
    /Earlier sources.*example\.com \(Kept\)/
  );
  assert.equal(
    formatAssistantContextWithSources('Older than 6', [{ site: 'example.com', title: 'Old' }], 7),
    'Older than 6'
  );
});

test('sanitizes attachments and preserves inlineData on the latest 4 attachment-bearing turns', () => {
  const cleanedPayloads = sanitizeAttachmentPayloads([
    { name: 'shot1.png', mimeType: 'image/png', size: 1024, dataBase64: 'QUJDRA==' },
    { name: 'notes.txt', mimeType: 'text/plain', size: 12, textContent: 'Hej verden' },
    { name: 'bad.exe', mimeType: 'application/x-msdownload', size: 500, dataBase64: 'QUJDRA==' }
  ]);
  assert.equal(cleanedPayloads.length, 2);
  assert.equal(cleanedPayloads[0].mimeType, 'image/png');
  assert.equal(cleanedPayloads[1].textContent, 'Hej verden');

  const meta = sanitizeAttachmentMeta([
    { id: '1', name: 'shot1.png', mimeType: 'image/png', size: 1024, previewDataUrl: 'data:image/jpeg;base64,QUJD' }
  ]);
  assert.equal(meta.length, 1);
  assert.equal(meta[0].previewDataUrl, 'data:image/jpeg;base64,QUJD');

  const turns = buildChatContextTurns(
    [
      {
        role: 'user',
        content: 'Turn 1 screen',
        attachments: [{ name: 't1.png', mimeType: 'image/png', size: 100, dataBase64: 'QQ==' }]
      },
      { role: 'assistant', content: 'Ok 1' },
      {
        role: 'user',
        content: 'Turn 2 screen',
        attachments: [{ name: 't2.png', mimeType: 'image/png', size: 100, dataBase64: 'Qg==' }]
      },
      { role: 'assistant', content: 'Ok 2' },
      {
        role: 'user',
        content: 'Turn 3 screen',
        attachments: [{ name: 't3.png', mimeType: 'image/png', size: 100, dataBase64: 'Qw==' }]
      },
      { role: 'assistant', content: 'Ok 3' },
      {
        role: 'user',
        content: 'Turn 4 screen',
        attachments: [{ name: 't4.png', mimeType: 'image/png', size: 100, dataBase64: 'RA==' }]
      },
      { role: 'assistant', content: 'Ok 4' },
      {
        role: 'user',
        content: '',
        attachments: [
          { name: 't5.png', mimeType: 'image/png', size: 100, dataBase64: 'RQ==' },
          { name: 'spec.md', mimeType: 'text/markdown', size: 25, textContent: '# Spec' }
        ]
      }
    ],
    { language: 'da', timeZone: 'UTC' }
  );

  // Oldest (5th back) drops binary inlineData while retaining filename note.
  assert.equal(turns[0].parts.length, 1);
  assert.match(turns[0].parts[0].text, /Earlier attached files: t1\.png/);

  // Latest 4 attachment-bearing turns retain inlineData.
  assert.deepEqual(turns[2].parts[1], { inlineData: { mimeType: 'image/png', data: 'Qg==' } });
  assert.deepEqual(turns[4].parts[1], { inlineData: { mimeType: 'image/png', data: 'Qw==' } });
  assert.deepEqual(turns[6].parts[1], { inlineData: { mimeType: 'image/png', data: 'RA==' } });
  assert.match(turns[8].parts[0].text, /User attached t5\.png, spec\.md/);
  assert.deepEqual(turns[8].parts[1], { inlineData: { mimeType: 'image/png', data: 'RQ==' } });
  assert.match(turns[8].parts[2].text, /\[Attached file: spec\.md \(text\/markdown\)\]\n# Spec/);
});

test('dynamically recalls older files/pages by relevance and merges rolling summaries across 40+ turns', () => {
  const notes = Array.from({ length: 18 }, (_, i) => ({
    id: `n_${i + 1}`,
    kind: i === 2 ? 'file' : 'page',
    title: i === 2 ? 'tencent_hy4_benchmark.png' : `Article ${i + 1}`,
    summary: i === 2 ? 'Tencent Hy4 scored 35 Intelligence Index, 90 tok/s, 90s latency.' : `Unrelated topic ${i + 1}`,
    url: i === 2 ? undefined : `https://example.com/${i + 1}`,
    createdAt: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`,
    pinned: i === 2
  }));

  const selected = selectDynamicChatMemories(notes, 'Hvad var tallet i tencent_hy4_benchmark.png?', 6);
  assert.equal(selected.some((n) => n.title === 'tencent_hy4_benchmark.png'), true);

  const merged = mergeChatMemory(
    {
      rollingSummary: 'Earlier: discussed Danish V2 word order.',
      compactedThroughCount: 12,
      notes: [notes[2]]
    },
    {
      rollingSummary: 'Earlier: discussed Danish V2 word order and Tencent Hy4 benchmark.',
      compactedThroughCount: 24,
      notes: [
        {
          id: 'new_page',
          kind: 'page',
          title: 'Artificial Analysis',
          url: 'https://artificialanalysis.ai',
          summary: 'DeepSeek V4.1 index 32.',
          createdAt: '2026-12-02T12:00:00.000Z'
        }
      ]
    }
  );

  assert.equal(merged.compactedThroughCount, 24);
  assert.equal(merged.notes.length, 2);
  const block = buildChatMemoryContextBlock(merged, 'tencent_hy4_benchmark.png');
  assert.match(block, /EARLIER CONVERSATION SUMMARY/);
  assert.match(block, /tencent_hy4_benchmark\.png/);
  assert.match(block, /Artificial Analysis/);

  // Flooding with > 8 websites never evicts pinned files.
  const pageFlood = Array.from({ length: 14 }, (_, i) => ({
    id: `flood_${i}`,
    kind: 'page',
    title: `Site ${i}`,
    url: `https://site${i}.example.com`,
    summary: `Summary ${i}`,
    createdAt: `2026-12-03T10:${String(i).padStart(2, '0')}:00.000Z`
  }));
  const flooded = mergeChatMemory(merged, { notes: pageFlood });
  assert.equal(flooded.notes.filter((n) => n.kind === 'page').length, 8);
  assert.equal(flooded.notes.some((n) => n.title === 'tencent_hy4_benchmark.png'), true);
});

test('keeps historical prefix byte-for-byte immutable for Context Caching while isolating volatile context to the last turn', () => {
  const historyBase = [
    { role: 'user', content: 'Question 1', createdAt: '2026-12-10T10:00:00Z' },
    {
      role: 'assistant',
      content: 'Answer 1',
      createdAt: '2026-12-10T10:01:00Z',
      sources: [{ site: 'example.com', title: 'Doc 1', note: 'Fact A' }]
    },
    { role: 'user', content: 'Question 2', createdAt: '2026-12-10T10:02:00Z' }
  ];

  const memory = {
    rollingSummary: 'Earlier goals',
    notes: [{ id: 'f1', kind: 'file', title: 'spec.txt', summary: 'Important numbers', createdAt: '2026-12-10T09:00:00Z', pinned: true }]
  };

  const turnsStep1 = buildChatContextTurns(historyBase, {
    timeZone: 'UTC',
    volatileContext: buildVolatileTurnContext(historyBase, memory, 'Question 2')
  });

  const historyNext = [
    ...historyBase,
    {
      role: 'assistant',
      content: 'Answer 2',
      createdAt: '2026-12-10T10:03:00Z',
      sources: [{ site: 'docs.org', title: 'Doc 2', note: 'Fact B' }]
    },
    { role: 'user', content: 'Question 3 about spec.txt', createdAt: '2026-12-10T10:04:00Z' }
  ];

  const turnsStep2 = buildChatContextTurns(historyNext, {
    timeZone: 'UTC',
    volatileContext: buildVolatileTurnContext(historyNext, memory, 'Question 3 about spec.txt')
  });

  // Historical turns 0 & 1 remain bit-for-bit identical across turns (sources stay out of old assistant turns)
  assert.deepEqual(turnsStep2[0], turnsStep1[0]);
  assert.deepEqual(turnsStep2[1], turnsStep1[1]);
  assert.match(turnsStep2[4].parts[0].text, /RECENT WEB SOURCES CONTEXT/);
  assert.match(turnsStep2[4].parts[0].text, /spec\.txt/);
  assert.match(buildStableChatAnchorBlock(memory), /Earlier goals/);

  // Cache-aligned stride pins window start across 12 consecutive turns after hitting 41
  assert.equal(computeCacheAlignedWindowStart(41, 0), 0);
  const startAt42 = computeCacheAlignedWindowStart(42, 0);
  assert.equal(startAt42, 12);
  assert.equal(computeCacheAlignedWindowStart(48, startAt42), 12);
  assert.equal(computeCacheAlignedWindowStart(53, startAt42), 12);
  assert.equal(computeCacheAlignedWindowStart(54, startAt42), 24);

  // Sticky key selection stays deterministic for the same chatId
  const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
  assert.deepEqual(selectStickyKeyOrder(keys, 'chat_abc'), selectStickyKeyOrder(keys, 'chat_abc'));
  assert.equal(selectStickyKeyOrder(keys, 'chat_abc').length, 6);
});
