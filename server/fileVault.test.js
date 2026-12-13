import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildChatFileCatalogBlock,
  chunkTextVerbatim,
  executeChatFileTool,
  extractFileLineRange,
  sanitizeChatFileEntries,
  searchFileChunksHybrid,
  searchPastChatsCatalog
} from './fileVault.js';
import { fingerprintApiKey, uploadGeminiFile } from './geminiFiles.js';
import { runOpenAIChatCompletion } from './openaiCompat.js';

test('chunks and reads verbatim text files without altering whitespace or truncation', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `LINE_${i + 1}: exact   value=${(i + 1) * 7}`);
  const rawText = lines.join('\n');

  const chunks = chunkTextVerbatim(rawText, { maxLines: 50, overlapLines: 10, maxChunkChars: 3_000 });
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[0].text.split('\n')[0], 'LINE_1: exact   value=7');

  const range = extractFileLineRange(rawText, 95, 102);
  assert.equal(range.startLine, 95);
  assert.equal(range.endLine, 102);
  assert.equal(range.totalLines, 120);
  assert.equal(range.hasMoreBefore, true);
  assert.equal(range.hasMoreAfter, true);
  assert.match(range.text, /98 \| LINE_98: exact   value=686/);

  const singleLine = 'A'.repeat(2500) + 'TARGET_MARKER_999' + 'B'.repeat(2500);
  const singleChunks = chunkTextVerbatim(singleLine, { maxChunkChars: 1800 });
  assert.ok(singleChunks.length >= 3);
  assert.ok(singleChunks.some((c) => c.text.includes('TARGET_MARKER_999')));
});

test('supports hybrid lexical + vector chunk search and gracefully falls back to lexical', async () => {
  const files = sanitizeChatFileEntries([
    {
      id: 'f1',
      name: 'server_config.json',
      mimeType: 'application/json',
      size: 512,
      textContent: 'port=3000\nregion=eu-north\nmodel=gemini-3.5-flash-lite\nlatency_ms=42\nvram_gb=32'
    }
  ]);

  const lexical = await searchFileChunksHybrid({ files, query: 'vram_gb 32' });
  assert.equal(lexical.mode, 'lexical');
  assert.equal(lexical.matches.length, 1);
  assert.match(lexical.matches[0].text, /vram_gb=32/);

  const multiFiles = sanitizeChatFileEntries([
    {
      id: 'f2',
      name: 'notes.txt',
      mimeType: 'text/plain',
      size: 4000,
      textContent: Array.from({ length: 160 }, (_, i) => `Section ${i + 1}: routine record`).join('\n') + '\nSpecial GPU spec row'
    }
  ]);

  const hybrid = await searchFileChunksHybrid({
    files: multiFiles,
    query: 'hardware specification',
    geminiKeys: ['test-key'],
    fetchImpl: async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body || '{}'));
      const count = Array.isArray(reqBody.requests) ? reqBody.requests.length : 0;
      return new Response(
        JSON.stringify({
          embeddings: Array.from({ length: count }, (_, idx) => ({
            values: idx === 0 || idx === count - 1 ? [1, 0, 0] : [0, 1, 0]
          }))
        }),
        { status: 200 }
      );
    }
  });
  assert.equal(hybrid.mode, 'hybrid_vector');
  assert.ok(hybrid.matches.some((m) => m.text.includes('Special GPU spec row')));
});

test('uploads binary via Gemini Files API resumable protocol and recalls archived files accurately', async () => {
  const key = 'AIzaSyTestProjectKeyA';
  const keyHint = fingerprintApiKey(key);
  assert.ok(keyHint.startsWith('k_'));

  const seenUrls = [];
  const uploaded = await uploadGeminiFile({
    apiKey: key,
    mimeType: 'image/png',
    fileName: 'chart.png',
    dataBase64: 'iVBORw0KGgo=',
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes('/upload/v1beta/files')) {
        return new Response('', {
          status: 200,
          headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/session/123' }
        });
      }
      return new Response(
        JSON.stringify({
          file: {
            name: 'files/abc123',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
            mimeType: 'image/png',
            state: 'ACTIVE',
            expirationTime: '2026-12-20T00:00:00Z'
          }
        }),
        { status: 200 }
      );
    }
  });

  assert.ok(uploaded);
  assert.equal(uploaded.uri, 'https://generativelanguage.googleapis.com/v1beta/files/abc123');
  assert.equal(uploaded.keyHint, keyHint);
  assert.equal(seenUrls.length, 2);

  const chatFiles = sanitizeChatFileEntries([
    {
      id: 'att_old_img',
      name: 'first_screen.png',
      mimeType: 'image/png',
      size: 400_000,
      summary: 'AI speed table showing Hy4 at 90 tok/s',
      inActiveWindow: false,
      geminiRefs: {
        [keyHint]: {
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
          mimeType: 'image/png',
          expiresAt: '2099-01-01T00:00:00Z'
        }
      }
    },
    {
      id: 'att_doc',
      name: 'danish_notes.md',
      mimeType: 'text/markdown',
      size: 120,
      inActiveWindow: false,
      textContent: 'Line one\nLine two\nV2 rule example: I dag går jeg hjem.'
    }
  ]);

  const catalog = buildChatFileCatalogBlock(chatFiles);
  assert.match(catalog, /first_screen\.png/);
  assert.match(catalog, /danish_notes\.md/);

  const listed = await executeChatFileTool({ name: 'list_chat_files', chatFiles });
  assert.equal(listed.result.count, 2);

  const recalledByOrdinal = await executeChatFileTool({
    name: 'recall_file',
    args: { target: 'first screenshot' },
    chatFiles,
    geminiApiKey: key
  });
  assert.equal(recalledByOrdinal.result.ok, true);
  assert.equal(recalledByOrdinal.result.recalledVia, 'gemini_file_uri');
  assert.deepEqual(recalledByOrdinal.recalledMediaParts, [
    { fileData: { mimeType: 'image/png', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' } }
  ]);

  const lineRead = await executeChatFileTool({
    name: 'read_file_lines',
    args: { file: 'danish_notes', start_line: 3, end_line: 3 },
    chatFiles
  });
  assert.equal(lineRead.result.ok, true);
  assert.match(String(lineRead.result.text), /I dag går jeg hjem/);
});

test('searches across past chats and delivers recalled image parts through OpenAI-compat tool loop', async () => {
  const pastChats = [
    {
      _id: 'chat_1',
      language: 'da',
      title: 'RTX 5090 benchmarks',
      updatedAt: '2026-12-10T10:00:00Z',
      memory: {
        rollingSummary: 'Compared RTX 5090 pricing and local LLM tok/s.',
        notes: [{ kind: 'file', title: 'gpu_table.csv', summary: 'RTX 5090 32 GB VRAM' }]
      }
    },
    {
      _id: 'chat_active',
      language: 'da',
      title: 'Current chat',
      memory: { rollingSummary: 'Should be excluded as active', notes: [] }
    }
  ];

  const crossChatHits = searchPastChatsCatalog(pastChats, '5090 gpu_table', 'da', 'chat_active');
  assert.equal(crossChatHits.length, 1);
  assert.equal(crossChatHits[0].chatId, 'chat_1');

  let requestCount = 0;
  let sawRecalledImage = false;
  const openAiRes = await runOpenAIChatCompletion({
    targets: [
      {
        id: 'groq',
        label: 'Groq',
        endpoint: 'https://api.example.test/v1/chat/completions',
        keys: ['k1'],
        models: ['vision-model'],
        extraHeaders: {}
      }
    ],
    systemPrompt: 'System',
    contextTurns: [{ role: 'user', parts: [{ text: 'Check earlier image' }] }],
    toolDeclarations: [{ name: 'recall_file', parameters: { type: 'OBJECT', properties: { target: { type: 'STRING' } } } }],
    enableTools: true,
    onFileTool: async () => ({
      result: { ok: true, fileName: 'old.png' },
      recalledMediaParts: [{ inlineData: { mimeType: 'image/png', data: 'QUJD' } }]
    }),
    fetchImpl: async (_url, init) => {
      requestCount += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      if (requestCount === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'recall_file', arguments: '{"target":"old.png"}' } }]
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      sawRecalledImage = JSON.stringify(body.messages).includes('data:image/png;base64,QUJD');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Jeg kan se det gamle billede nu.' } }] }),
        { status: 200 }
      );
    }
  });

  assert.equal(openAiRes.ok, true);
  assert.equal(sawRecalledImage, true);
});
