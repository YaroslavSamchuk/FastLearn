// language: JavaScript, file: server/fileVault.js, target: Node.js & Cloudflare Workers

import { cosineSimilarity, embedTexts } from './embeddings.js';
import { fingerprintApiKey, uploadGeminiFile } from './geminiFiles.js';

export const MAX_VERBATIM_FILE_TEXT_CHARS = 500_000;
export const MAX_CHAT_VAULT_FILES = 24;
export const MAX_CHAT_VAULT_TOTAL_TEXT_CHARS = 1_500_000;
export const MAX_ATTACHMENT_BASE64_VAULT_CHARS = 12_000_000;
export const FILE_TOOL_NAMES = new Set([
  'list_chat_files',
  'search_file_chunks',
  'read_file_lines',
  'recall_file',
  'search_past_chats'
]);

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function cleanMeta(value, maxChars = 160) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maxChars) : '';
}

function sanitizeMime(value) {
  if (typeof value !== 'string') return 'application/octet-stream';
  const cleaned = value.split(';')[0].trim().toLowerCase().slice(0, 100);
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(cleaned) ? cleaned : 'application/octet-stream';
}

export function computeTextHash(text) {
  if (typeof text !== 'string' || !text) return 'h_0';
  let hash = 0x811c9dc5;
  const step = Math.max(1, Math.floor(text.length / 4096));
  for (let i = 0; i < text.length; i += step) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `h_${text.length}_${hash.toString(16)}`;
}

function sanitizeGeminiRefs(rawRefs, nowMs = Date.now()) {
  if (!rawRefs || typeof rawRefs !== 'object' || Array.isArray(rawRefs)) return undefined;
  const out = {};
  let count = 0;
  for (const [keyHint, rawRef] of Object.entries(rawRefs)) {
    if (!keyHint || typeof keyHint !== 'string' || !rawRef || typeof rawRef !== 'object') continue;
    const uri = typeof rawRef.uri === 'string' ? rawRef.uri.trim().slice(0, 320) : '';
    if (!uri.startsWith('https://generativelanguage.googleapis.com/')) continue;
    const mimeType = sanitizeMime(rawRef.mimeType);
    const expiresAt = typeof rawRef.expiresAt === 'string' ? rawRef.expiresAt : '';
    const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
    if (Number.isFinite(expMs) && expMs <= nowMs + 60_000) continue;
    out[keyHint.slice(0, 40)] = {
      uri,
      mimeType,
      ...(expiresAt ? { expiresAt } : {})
    };
    count += 1;
    if (count >= 8) break;
  }
  return count > 0 ? out : undefined;
}

export function sanitizeChatFileEntries(rawFiles, nowMs = Date.now()) {
  if (!Array.isArray(rawFiles)) return [];
  const out = [];
  const seen = new Set();
  let totalTextChars = 0;
  let totalBase64Chars = 0;

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanMeta(item.id, 80) || `file_${out.length + 1}`;
    const name = cleanMeta(item.name, 140);
    if (!name) continue;
    const dedupeKey = `${id}::${name.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const mimeType = sanitizeMime(item.mimeType);
    const size = Number.isFinite(Number(item.size)) && Number(item.size) >= 0 ? Math.floor(Number(item.size)) : 0;
    const summary = cleanMeta(item.summary, 420);
    const createdAt = cleanMeta(item.createdAt, 40);
    const geminiRefs = sanitizeGeminiRefs(item.geminiRefs, nowMs);

    let textContent;
    if (typeof item.textContent === 'string' && item.textContent.length > 0) {
      const remainingText = MAX_CHAT_VAULT_TOTAL_TEXT_CHARS - totalTextChars;
      if (remainingText > 0) {
        const bounded = item.textContent.slice(0, Math.min(MAX_VERBATIM_FILE_TEXT_CHARS, remainingText));
        if (bounded) {
          textContent = bounded;
          totalTextChars += bounded.length;
        }
      }
    }

    let dataBase64;
    if (!textContent && typeof item.dataBase64 === 'string' && item.dataBase64.trim()) {
      const compact = item.dataBase64.replace(/\s+/g, '');
      const remainingB64 = 14_000_000 - totalBase64Chars;
      if (
        compact.length > 0 &&
        compact.length <= MAX_ATTACHMENT_BASE64_VAULT_CHARS &&
        compact.length <= remainingB64 &&
        BASE64_RE.test(compact)
      ) {
        dataBase64 = compact;
        totalBase64Chars += compact.length;
      }
    }

    const totalLines =
      typeof textContent === 'string'
        ? textContent.split(/\r?\n/).length
        : Number.isFinite(Number(item.totalLines)) && Number(item.totalLines) > 0
          ? Math.floor(Number(item.totalLines))
          : undefined;

    out.push({
      id,
      name,
      mimeType,
      size,
      ...(createdAt ? { createdAt } : {}),
      ...(summary ? { summary } : {}),
      ...(typeof item.inActiveWindow === 'boolean' ? { inActiveWindow: item.inActiveWindow } : {}),
      ...(totalLines !== undefined ? { totalLines } : {}),
      ...(textContent !== undefined ? { textContent } : {}),
      ...(dataBase64 !== undefined ? { dataBase64 } : {}),
      ...(geminiRefs ? { geminiRefs } : {})
    });
    if (out.length >= MAX_CHAT_VAULT_FILES) break;
  }

  return out;
}

/**
 * Splits a verbatim text file into overlapping line-indexed chunks without altering any character.
 */
export function chunkTextVerbatim(
  rawText,
  { maxLines = 70, overlapLines = 12, maxChunkChars = 3_400 } = {}
) {
  if (typeof rawText !== 'string' || !rawText) return [];
  const lines = rawText.split(/\r?\n/);

  if (lines.length === 1 && lines[0].length > maxChunkChars) {
    const chunks = [];
    const stride = Math.max(400, maxChunkChars - 400);
    for (let offset = 0; offset < lines[0].length; offset += stride) {
      chunks.push({
        chunkIndex: chunks.length,
        startLine: 1,
        endLine: 1,
        charStart: offset,
        charEnd: Math.min(lines[0].length, offset + maxChunkChars),
        text: lines[0].slice(offset, offset + maxChunkChars)
      });
      if (offset + maxChunkChars >= lines[0].length) break;
    }
    return chunks;
  }

  const chunks = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let charCount = 0;

    while (end < lines.length && end - start < maxLines) {
      const nextLine = lines[end];
      const added = nextLine.length + (end > start ? 1 : 0);
      if (end > start && charCount + added > maxChunkChars) break;
      if (end === start && added > maxChunkChars) {
        end += 1;
        charCount = added;
        break;
      }
      charCount += added;
      end += 1;
    }

    chunks.push({
      chunkIndex: chunks.length,
      startLine: start + 1,
      endLine: end,
      text: lines.slice(start, end).join('\n').slice(0, maxChunkChars + 400)
    });

    if (end >= lines.length) break;
    const nextStart = Math.max(start + 1, end - overlapLines);
    start = nextStart;
  }

  return chunks;
}

export function extractFileLineRange(rawText, startLine = 1, endLine = 120, maxChars = 14_000, charOffset = 0) {
  if (typeof rawText !== 'string' || !rawText) {
    return { startLine: 1, endLine: 0, totalLines: 0, hasMoreBefore: false, hasMoreAfter: false, text: '' };
  }

  const lines = rawText.split(/\r?\n/);
  const totalLines = lines.length;

  if (totalLines === 1 && lines[0].length > maxChars) {
    const safeOffset = Math.max(0, Math.min(lines[0].length, Math.floor(Number(charOffset) || 0)));
    const slice = lines[0].slice(safeOffset, safeOffset + maxChars);
    return {
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      charOffset: safeOffset,
      nextCharOffset: safeOffset + slice.length < lines[0].length ? safeOffset + slice.length : undefined,
      totalChars: lines[0].length,
      hasMoreBefore: safeOffset > 0,
      hasMoreAfter: safeOffset + slice.length < lines[0].length,
      text: slice
    };
  }

  const safeStart = Math.max(1, Math.min(totalLines, Math.floor(Number(startLine) || 1)));
  const requestedEnd = Math.max(safeStart, Math.floor(Number(endLine) || safeStart + 99));
  const safeEnd = Math.min(totalLines, requestedEnd);

  const selected = [];
  let usedChars = 0;
  let actualEnd = safeStart - 1;
  for (let lineNum = safeStart; lineNum <= safeEnd; lineNum += 1) {
    const rendered = `${lineNum} | ${lines[lineNum - 1]}`;
    if (selected.length > 0 && usedChars + rendered.length + 1 > maxChars) break;
    selected.push(rendered.slice(0, maxChars));
    usedChars += rendered.length + 1;
    actualEnd = lineNum;
  }

  return {
    startLine: safeStart,
    endLine: actualEnd,
    totalLines,
    hasMoreBefore: safeStart > 1,
    hasMoreAfter: actualEnd < totalLines,
    text: selected.join('\n')
  };
}

function tokenizeSearchTerms(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9æøåа-яіїєґ._-]+/iu)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
    )
  ).slice(0, 32);
}

export function lexicalScoreText(text, query) {
  if (typeof text !== 'string' || !text || typeof query !== 'string' || !query.trim()) return 0;
  const haystack = text.toLowerCase();
  const qLower = query.trim().toLowerCase();
  let score = 0;

  if (qLower.length >= 3 && haystack.includes(qLower)) {
    score += 45;
  }

  const terms = tokenizeSearchTerms(query);
  for (const term of terms) {
    let idx = haystack.indexOf(term);
    if (idx === -1) continue;
    let hits = 0;
    while (idx !== -1 && hits < 8) {
      hits += 1;
      idx = haystack.indexOf(term, idx + term.length);
    }
    score += 10 + (hits - 1) * 3;
  }

  return score;
}

function parseOrdinalIndex(targetLower, total) {
  if (total <= 0) return -1;
  if (/\b(latest|last|newest|останн[ійєя]|крайн[ійєя])\b/iu.test(targetLower)) {
    return total - 1;
  }
  if (/\b(first|initial|earliest|перш[ийаеі]|початков)\b/iu.test(targetLower)) {
    return 0;
  }
  if (/\b(second|други[йае]|2-?[йя])\b/iu.test(targetLower) && total >= 2) {
    return 1;
  }
  if (/\b(third|трет[ійяє]|3-?[йя])\b/iu.test(targetLower) && total >= 3) {
    return 2;
  }
  return -1;
}

export function findMatchingVaultFile(files, target, chatMemoryNotes = []) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const rawTarget = cleanMeta(target, 160);
  if (!rawTarget) return files[files.length - 1];

  const lower = rawTarget.toLowerCase();
  const exactId = files.find((f) => f.id.toLowerCase() === lower);
  if (exactId) return exactId;

  const exactName = files.find((f) => f.name.toLowerCase() === lower);
  if (exactName) return exactName;

  const stemMatch = files.find((f) => {
    const nameLower = f.name.toLowerCase();
    const stem = nameLower.replace(/\.[^.]+$/, '');
    return nameLower.includes(lower) || lower.includes(nameLower) || (stem.length >= 3 && lower.includes(stem));
  });
  if (stemMatch) return stemMatch;

  const ordIdx = parseOrdinalIndex(lower, files.length);
  if (ordIdx >= 0 && files[ordIdx]) return files[ordIdx];

  const noteSummaryByTitle = new Map();
  for (const note of Array.isArray(chatMemoryNotes) ? chatMemoryNotes : []) {
    if (note?.kind === 'file' && note.title && note.summary) {
      noteSummaryByTitle.set(String(note.title).toLowerCase(), String(note.summary));
    }
  }

  let best = null;
  let bestScore = 0;
  for (const f of files) {
    const noteSummary = noteSummaryByTitle.get(f.name.toLowerCase()) || '';
    const searchable = `${f.name} ${f.mimeType} ${f.summary || ''} ${noteSummary}`;
    const score = lexicalScoreText(searchable, rawTarget);
    if (score > bestScore) {
      bestScore = score;
      best = f;
    }
  }

  return bestScore > 0 ? best : null;
}

export async function searchFileChunksHybrid({
  files,
  query,
  fileTarget = '',
  geminiKeys = [],
  env = {},
  fetchImpl = fetch,
  signal,
  maxHits = 6
}) {
  const cleanQuery = cleanMeta(query, 240);
  const textFiles = (Array.isArray(files) ? files : []).filter(
    (f) => typeof f.textContent === 'string' && f.textContent.length > 0
  );
  if (textFiles.length === 0) {
    return { matches: [], searchedFiles: 0, mode: 'none' };
  }

  let targetFiles = textFiles;
  if (fileTarget) {
    const matched = findMatchingVaultFile(textFiles, fileTarget);
    if (matched) targetFiles = [matched];
  }

  const allCandidates = [];
  for (const file of targetFiles) {
    const chunks = chunkTextVerbatim(file.textContent);
    const totalLines = file.textContent.split(/\r?\n/).length;
    for (const chunk of chunks) {
      const lexical = lexicalScoreText(chunk.text, cleanQuery);
      allCandidates.push({
        fileId: file.id,
        fileName: file.name,
        totalLines,
        chunkIndex: chunk.chunkIndex,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        text: chunk.text,
        lexical
      });
    }
  }

  allCandidates.sort((a, b) => b.lexical - a.lexical || a.chunkIndex - b.chunkIndex);
  const pool = allCandidates.slice(0, 14);
  let mode = 'lexical';

  const hasEmbedCreds =
    (Array.isArray(geminiKeys) && geminiKeys.length > 0) ||
    (Boolean(env?.CLOUDFLARE_ACCOUNT_ID) && Boolean(env?.CLOUDFLARE_API_KEYS));

  if (cleanQuery && pool.length >= 2 && hasEmbedCreds) {
    const textsToEmbed = [cleanQuery, ...pool.map((c) => c.text.slice(0, 2_400))];
    const cacheId = pool.map((c) => `${c.fileId}:${c.chunkIndex}:${computeTextHash(c.text)}`).join('|');
    const vectors = await embedTexts({
      texts: textsToEmbed,
      cacheKey: `${computeTextHash(cleanQuery)}::${computeTextHash(cacheId)}`,
      geminiKeys,
      env,
      fetchImpl,
      signal,
      timeoutMs: 1_500
    }).catch(() => null);

    if (vectors && vectors.length === textsToEmbed.length) {
      mode = 'hybrid_vector';
      const queryVec = vectors[0];
      for (let i = 0; i < pool.length; i += 1) {
        const sim = Math.max(0, cosineSimilarity(queryVec, vectors[i + 1]));
        pool[i].vectorScore = sim;
        pool[i].score = pool[i].lexical * 0.45 + sim * 55;
      }
      pool.sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex);
    }
  }

  const top = pool
    .slice(0, maxHits)
    .map((entry) => ({
      fileId: entry.fileId,
      fileName: entry.fileName,
      startLine: entry.startLine,
      endLine: entry.endLine,
      totalLines: entry.totalLines,
      score: Math.round((entry.score ?? entry.lexical) * 100) / 100,
      text: entry.text
    }));

  return {
    matches: top,
    searchedFiles: targetFiles.length,
    mode
  };
}

export function buildChatFileCatalogBlock(files, chatMemoryNotes = []) {
  if (!Array.isArray(files) || files.length === 0) return '';

  const noteByName = new Map();
  for (const note of Array.isArray(chatMemoryNotes) ? chatMemoryNotes : []) {
    if (note?.kind === 'file' && note.title && note.summary) {
      noteByName.set(String(note.title).toLowerCase(), note.summary);
    }
  }

  const lines = files.map((file, idx) => {
    const flags = [];
    if (file.totalLines) flags.push(`${file.totalLines} lines verbatim`);
    else if (file.mimeType) flags.push(file.mimeType);
    if (file.size) {
      const kb = Math.max(1, Math.round(file.size / 1024));
      flags.push(`${kb} KB`);
    }
    flags.push(file.inActiveWindow ? 'in active window' : 'archived in vault');
    const bestSummary = file.summary || noteByName.get(file.name.toLowerCase()) || '';
    const summaryPart = bestSummary ? ` — ${cleanMeta(bestSummary, 220)}` : '';
    return `- #${idx + 1} [${file.id}] ${file.name} (${flags.join(', ')})${summaryPart}`;
  });

  return `[CHAT FILE VAULT — LOSSLESS ORIGINAL FILES IN THIS CONVERSATION]
${lines.join('\n')}
FILE FIDELITY RULE: Never guess, summarize from vague memory, or say a file was forgotten.
- For text/code/log/CSV/JSON files: call \`search_file_chunks\` or \`read_file_lines\` (or \`list_chat_files\`) to read exact unmodified verbatim lines.
- For archived images/PDFs/audio outside the active turn window: call \`recall_file\` with the filename, #index, or description to pull the original untouched file back into view.`;
}

export function searchPastChatsCatalog(pastChats, query, language = '', activeChatId = '') {
  if (!Array.isArray(pastChats) || pastChats.length === 0) return [];
  const cleanQuery = cleanMeta(query, 200);
  const candidates = pastChats.filter(
    (chat) =>
      chat &&
      typeof chat === 'object' &&
      chat._id !== activeChatId &&
      (!language || chat.language === language)
  );

  const scored = candidates.map((chat) => {
    const title = cleanMeta(chat.title, 120);
    const rollingSummary = cleanMeta(chat.memory?.rollingSummary, 1_200);
    const notes = Array.isArray(chat.memory?.notes) ? chat.memory.notes : [];
    const noteText = notes
      .map((n) => `[${n.kind}] ${n.title}: ${n.summary}`)
      .join(' | ');
    const fullHaystack = `${title} ${rollingSummary} ${noteText}`;
    const score = cleanQuery ? lexicalScoreText(fullHaystack, cleanQuery) : 1;

    const matchingNotes = notes
      .filter((n) => !cleanQuery || lexicalScoreText(`${n.title} ${n.summary} ${n.url || ''}`, cleanQuery) > 0)
      .slice(0, 4)
      .map((n) => ({
        kind: n.kind,
        title: n.title,
        ...(n.url ? { url: n.url } : {}),
        summary: cleanMeta(n.summary, 280)
      }));

    return {
      chatId: chat._id,
      title,
      language: chat.language,
      updatedAt: chat.updatedAt,
      ...(rollingSummary ? { rollingSummary: rollingSummary.slice(0, 700) } : {}),
      matchingNotes,
      score
    };
  });

  return scored
    .filter((item) => item.score > 0 && (item.rollingSummary || item.matchingNotes.length > 0))
    .sort((a, b) => b.score - a.score || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, 5)
    .map(({ score: _score, ...rest }) => rest);
}

export async function executeChatFileTool({
  name,
  args = {},
  chatFiles = [],
  pastChats = [],
  chatMemoryNotes = [],
  activeChatId = '',
  language = '',
  geminiApiKey = '',
  geminiKeys = [],
  env = {},
  fetchImpl = fetch,
  signal
}) {
  const safeArgs = args && typeof args === 'object' ? args : {};

  if (name === 'list_chat_files') {
    return {
      result: {
        ok: true,
        count: chatFiles.length,
        files: chatFiles.map((f, idx) => ({
          index: idx + 1,
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: f.size,
          hasVerbatimText: Boolean(f.textContent),
          ...(f.totalLines ? { totalLines: f.totalLines } : {}),
          hasBinaryPayload: Boolean(f.dataBase64 || f.geminiRefs),
          inActiveWindow: Boolean(f.inActiveWindow),
          ...(f.summary ? { summary: f.summary } : {})
        }))
      }
    };
  }

  if (name === 'search_file_chunks') {
    const query = cleanMeta(safeArgs.query, 240);
    if (!query) {
      return { result: { ok: false, error: 'query is required' } };
    }
    const fileTarget = cleanMeta(safeArgs.file || safeArgs.file_name || safeArgs.fileId, 160);
    const searchOut = await searchFileChunksHybrid({
      files: chatFiles,
      query,
      fileTarget,
      geminiKeys,
      env,
      fetchImpl,
      signal
    });
    return {
      result: {
        ok: true,
        query,
        ...searchOut
      }
    };
  }

  if (name === 'read_file_lines') {
    const target = cleanMeta(safeArgs.file || safeArgs.file_name || safeArgs.fileId, 160);
    const matched = findMatchingVaultFile(chatFiles, target, chatMemoryNotes);
    if (!matched) {
      return {
        result: {
          ok: false,
          error: `No matching file found for "${target}". Call list_chat_files first.`
        }
      };
    }
    if (!matched.textContent) {
      return {
        result: {
          ok: false,
          fileId: matched.id,
          fileName: matched.name,
          mimeType: matched.mimeType,
          error: 'This is a binary file (image/PDF/audio), not line-indexed text. Call recall_file instead.'
        }
      };
    }
    const range = extractFileLineRange(
      matched.textContent,
      safeArgs.start_line ?? 1,
      safeArgs.end_line ?? 140,
      14_000,
      safeArgs.char_offset ?? 0
    );
    return {
      result: {
        ok: true,
        fileId: matched.id,
        fileName: matched.name,
        ...range
      }
    };
  }

  if (name === 'recall_file') {
    const target = cleanMeta(safeArgs.target || safeArgs.file || safeArgs.file_name || safeArgs.fileId, 160);
    const matched = findMatchingVaultFile(chatFiles, target, chatMemoryNotes);
    if (!matched) {
      return {
        result: {
          ok: false,
          error: `No file matched "${target}". Call list_chat_files to inspect available files.`
        }
      };
    }

    if (matched.textContent) {
      const range = extractFileLineRange(matched.textContent, 1, 140, 14_000);
      return {
        result: {
          ok: true,
          fileId: matched.id,
          fileName: matched.name,
          mimeType: matched.mimeType,
          totalLines: range.totalLines,
          hasMoreAfter: range.hasMoreAfter,
          verbatimExcerpt: range.text
        }
      };
    }

    const activeKeyHint = geminiApiKey ? fingerprintApiKey(geminiApiKey) : '';
    const existingRef = activeKeyHint && matched.geminiRefs ? matched.geminiRefs[activeKeyHint] : null;
    if (existingRef?.uri) {
      return {
        result: {
          ok: true,
          fileId: matched.id,
          fileName: matched.name,
          mimeType: matched.mimeType,
          recalledVia: 'gemini_file_uri',
          message: `Attached original ${matched.name} (${matched.mimeType}) back into context. Inspect it now.`
        },
        recalledMediaParts: [
          {
            fileData: {
              mimeType: existingRef.mimeType || matched.mimeType,
              fileUri: existingRef.uri
            }
          }
        ]
      };
    }

    if (matched.dataBase64) {
      let uploadedRef = null;
      if (geminiApiKey && matched.dataBase64.length > 350_000) {
        uploadedRef = await uploadGeminiFile({
          apiKey: geminiApiKey,
          mimeType: matched.mimeType,
          fileName: matched.name,
          dataBase64: matched.dataBase64,
          fetchImpl,
          signal
        });
      }

      if (uploadedRef?.uri) {
        return {
          result: {
            ok: true,
            fileId: matched.id,
            fileName: matched.name,
            mimeType: matched.mimeType,
            recalledVia: 'gemini_file_upload',
            message: `Uploaded and attached original ${matched.name} (${matched.mimeType}). Inspect it now.`
          },
          recalledMediaParts: [
            {
              fileData: {
                mimeType: uploadedRef.mimeType,
                fileUri: uploadedRef.uri
              }
            }
          ],
          newFileRef: {
            attachmentId: matched.id,
            keyHint: uploadedRef.keyHint,
            uri: uploadedRef.uri,
            mimeType: uploadedRef.mimeType,
            expiresAt: uploadedRef.expiresAt
          }
        };
      }

      return {
        result: {
          ok: true,
          fileId: matched.id,
          fileName: matched.name,
          mimeType: matched.mimeType,
          recalledVia: 'inline_data',
          message: `Attached original ${matched.name} (${matched.mimeType}) back into context. Inspect it now.`
        },
        recalledMediaParts: [
          {
            inlineData: {
              mimeType: matched.mimeType,
              data: matched.dataBase64
            }
          }
        ]
      };
    }

    const fallbackNote = (Array.isArray(chatMemoryNotes) ? chatMemoryNotes : []).find(
      (n) => n?.kind === 'file' && n.title?.toLowerCase() === matched.name.toLowerCase()
    );
    return {
      result: {
        ok: false,
        fileId: matched.id,
        fileName: matched.name,
        mimeType: matched.mimeType,
        ...(fallbackNote?.summary ? { rememberedSummary: fallbackNote.summary } : {}),
        error: 'Raw binary payload was not cached for this turn; ask user to mention exact filename if fresh pixels are required.'
      }
    };
  }

  if (name === 'search_past_chats') {
    const query = cleanMeta(safeArgs.query, 200);
    const scopeLang = safeArgs.all_languages === true ? '' : language;
    const hits = searchPastChatsCatalog(pastChats, query, scopeLang, activeChatId);
    return {
      result: {
        ok: true,
        query,
        count: hits.length,
        chats: hits
      }
    };
  }

  return { result: { ok: false, error: `Unknown file/memory tool: ${name}` } };
}
