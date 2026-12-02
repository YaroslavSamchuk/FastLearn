import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendRecoveredSearchEvidenceToTurns,
  buildChatContextTurns,
  compactActiveContentsToolHistory,
  compactMessagesSources,
  extractSearchDigest,
  formatAssistantContextWithSources,
  formatMessageTimestamp,
  sanitizeAttachmentMeta,
  sanitizeAttachmentPayloads
} from './historyCompactor.js';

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

  assert.match(formatAssistantContextWithSources('Old', history[0].sources, 3), /\[Earlier sources: github\.com \(Repo A\)\]/);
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

test('keeps 21-message history window, drops orphan leading assistant turn, and formats timestamps', () => {
  const history = Array.from({ length: 25 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message ${i + 1}`,
    createdAt: `2026-11-27T10:${String(i).padStart(2, '0')}:00.000Z`
  }));

  const turns = buildChatContextTurns(history, {
    language: 'da',
    timeZone: 'Europe/Copenhagen',
    lockLatestMessage: (text) => `LOCKED\n${text}`
  });

  assert.equal(turns.length, 21);
  assert.equal(turns[0].role, 'user');
  assert.match(turns[0].parts[0].text, /^\[Fri 2026-11-27 11:04 (GMT\+1|CET)\]\nMessage 5$/);
  assert.match(turns[20].parts[0].text, /^LOCKED\n\[Fri 2026-11-27 11:24 (GMT\+1|CET)\]\nMessage 25$/);
  assert.equal(formatMessageTimestamp('2026-11-27T11:17:00.000Z', 'Invalid/Zone'), '[Fri 2026-11-27 11:17 UTC]');

  // When an even slice leaves a leading assistant turn, strip it so history starts with user.
  const evenSliceTurns = buildChatContextTurns(history, {
    language: 'da',
    timeZone: 'UTC',
    maxMessages: 20
  });
  assert.equal(evenSliceTurns[0].role, 'user');
  assert.equal(evenSliceTurns.length, 19);

  // Sources older than 5 assistant replies are omitted to avoid stale source clutter.
  assert.equal(
    formatAssistantContextWithSources('Very old', [{ site: 'example.com', title: 'Old' }], 6),
    'Very old'
  );
});

test('sanitizes attachments and preserves inlineData only on the latest 2 attachment-bearing turns', () => {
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
        content: 'Old screen',
        attachments: [{ name: 'old.png', mimeType: 'image/png', size: 100, dataBase64: 'QUJD' }]
      },
      { role: 'assistant', content: 'Ok 1' },
      {
        role: 'user',
        content: 'Mid screen',
        attachments: [{ name: 'mid.png', mimeType: 'image/png', size: 100, dataBase64: 'REVG' }]
      },
      { role: 'assistant', content: 'Ok 2' },
      {
        role: 'user',
        content: '',
        attachments: [
          { name: 'new.png', mimeType: 'image/png', size: 100, dataBase64: 'R0hJ' },
          { name: 'spec.md', mimeType: 'text/markdown', size: 25, textContent: '# Spec' }
        ]
      }
    ],
    { language: 'da', timeZone: 'UTC' }
  );

  // Oldest attachment turn drops binary inlineData and leaves filename note.
  assert.equal(turns[0].parts.length, 1);
  assert.match(turns[0].parts[0].text, /Earlier attached files: old\.png/);

  // Latest 2 attachment-bearing turns retain inlineData.
  assert.deepEqual(turns[2].parts[1], { inlineData: { mimeType: 'image/png', data: 'REVG' } });
  assert.match(turns[4].parts[0].text, /User attached new\.png, spec\.md/);
  assert.deepEqual(turns[4].parts[1], { inlineData: { mimeType: 'image/png', data: 'R0hJ' } });
  assert.match(turns[4].parts[2].text, /\[Attached file: spec\.md \(text\/markdown\)\]\n# Spec/);
});
