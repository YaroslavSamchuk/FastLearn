// language: JavaScript, file: server/historyCompactor.js, target: Node.js & Cloudflare Workers

import { extractSiteHost } from './searchRouter.js';

export const MAX_COMPACT_SOURCES = 15;
export const DETAILED_ASSISTANT_TURNS = 3;
export const MAX_CHAT_HISTORY_MESSAGES = 41;
export const CACHE_WINDOW_STRIDE = 12;
export const MAX_CONTEXT_SOURCES_RECENT = 8;
export const MAX_CONTEXT_SOURCES_OLDER = 4;
export const MAX_SOURCE_HISTORY_TURNS = 6;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_ATTACHMENT_NAME_CHARS = 140;
export const MAX_ATTACHMENT_TEXT_CHARS = 45_000;
export const MAX_ATTACHMENT_BASE64_CHARS = 12_000_000;
export const MAX_ATTACHMENT_PREVIEW_CHARS = 65_000;
export const MAX_BINARY_ATTACHMENT_TURNS = 4;
export const MAX_CHAT_MEMORY_NOTES = 40;
export const MAX_CHAT_PAGE_NOTES = 8;
export const MAX_CHAT_MEMORY_SUMMARY_CHARS = 900;
export const MAX_ROLLING_SUMMARY_CHARS = 2_400;

const ALLOWED_BINARY_MIME_RE =
  /^(image\/(jpeg|png|webp|gif|bmp|heic|heif)|application\/pdf|audio\/(mpeg|mp3|wav|ogg|webm|aac|mp4|m4a|flac)|video\/(mp4|webm|quicktime))$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sanitizeMimeType(value) {
  if (typeof value !== 'string') return 'application/octet-stream';
  const cleaned = value.split(';')[0].trim().toLowerCase().slice(0, 100);
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(cleaned) ? cleaned : 'application/octet-stream';
}

export function isSupportedBinaryAttachmentMime(mimeType) {
  return ALLOWED_BINARY_MIME_RE.test(sanitizeMimeType(mimeType));
}

export function sanitizeAttachmentMeta(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const out = [];
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 80) : '';
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, MAX_ATTACHMENT_NAME_CHARS) : '';
    if (!name) continue;
    const mimeType = sanitizeMimeType(item.mimeType);
    const size = Number.isFinite(Number(item.size)) && Number(item.size) >= 0 ? Math.floor(Number(item.size)) : 0;
    const previewDataUrl =
      typeof item.previewDataUrl === 'string' &&
      item.previewDataUrl.startsWith('data:image/') &&
      item.previewDataUrl.length <= MAX_ATTACHMENT_PREVIEW_CHARS
        ? item.previewDataUrl
        : undefined;
    const textExcerpt =
      typeof item.textExcerpt === 'string' && item.textExcerpt.trim()
        ? item.textExcerpt.trim().slice(0, 240)
        : undefined;
    out.push({
      id: id || `att_${out.length + 1}`,
      name,
      mimeType,
      size,
      ...(previewDataUrl ? { previewDataUrl } : {}),
      ...(textExcerpt ? { textExcerpt } : {})
    });
    if (out.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
  }
  return out;
}

export function sanitizeAttachmentPayloads(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const out = [];
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, MAX_ATTACHMENT_NAME_CHARS) : '';
    if (!name) continue;
    const mimeType = sanitizeMimeType(item.mimeType);
    const size = Number.isFinite(Number(item.size)) && Number(item.size) >= 0 ? Math.floor(Number(item.size)) : 0;

    if (typeof item.textContent === 'string' && item.textContent.trim()) {
      out.push({
        name,
        mimeType,
        size,
        textContent: item.textContent.slice(0, MAX_ATTACHMENT_TEXT_CHARS)
      });
    } else if (typeof item.dataBase64 === 'string' && item.dataBase64.trim() && isSupportedBinaryAttachmentMime(mimeType)) {
      const compactBase64 = item.dataBase64.replace(/\s+/g, '');
      if (compactBase64.length > 0 && compactBase64.length <= MAX_ATTACHMENT_BASE64_CHARS && BASE64_RE.test(compactBase64)) {
        out.push({
          name,
          mimeType,
          size,
          dataBase64: compactBase64
        });
      }
    }

    if (out.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
  }
  return out;
}

const ECHOED_TIMESTAMP_PREFIX_RE =
  /^\s*\[(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+)?\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?:\s+[^\]]+)?\]\s*(?:\r?\n)+/iu;

export function stripEchoedTimestampPrefix(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  while (ECHOED_TIMESTAMP_PREFIX_RE.test(out)) {
    out = out.replace(ECHOED_TIMESTAMP_PREFIX_RE, '');
  }
  return out;
}

export function sanitizeTimeZone(timeZone) {
  if (typeof timeZone !== 'string') return 'UTC';
  const cleaned = timeZone.trim().slice(0, 80);
  if (!cleaned) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: cleaned });
    return cleaned;
  } catch {
    return 'UTC';
  }
}

export function sanitizeCreatedAt(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().slice(0, 40);
  if (!cleaned) return undefined;
  const parsed = new Date(cleaned);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function formatMessageTimestamp(createdAt, timeZone = 'UTC') {
  if (!createdAt) return '';
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '';

  const resolvedTz = sanitizeTimeZone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: resolvedTz,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short'
    }).formatToParts(date);

    const byType = Object.create(null);
    for (const part of parts) {
      byType[part.type] = part.value;
    }
    if (byType.year && byType.month && byType.day && byType.hour && byType.minute) {
      const tzLabel = byType.timeZoneName ? ` ${byType.timeZoneName}` : '';
      const weekday = byType.weekday ? `${byType.weekday} ` : '';
      return `[${weekday}${byType.year}-${byType.month}-${byType.day} ${byType.hour}:${byType.minute}${tzLabel}]`;
    }
  } catch {
    // fallback to UTC ISO below
  }

  return `[${date.toISOString().slice(0, 16).replace('T', ' ')} UTC]`;
}

/**
 * Computes a cache-aligned starting index for long conversations so the active window slides in
 * batches (stride=12) instead of evicting 1 message on every turn and invalidating the KV prefix cache.
 */
export function computeCacheAlignedWindowStart(
  totalMessages,
  compactedThrough = 0,
  maxMessages = MAX_CHAT_HISTORY_MESSAGES,
  stride = CACHE_WINDOW_STRIDE
) {
  const total = Math.max(0, Math.floor(Number(totalMessages) || 0));
  if (total <= maxMessages) return 0;

  const safeStride = Math.max(2, Math.floor(Number(stride) || CACHE_WINDOW_STRIDE));
  const rawThrough = Math.max(0, Math.floor(Number(compactedThrough) || 0));
  let start = Math.min(rawThrough, Math.max(0, total - 1));
  if (total - start > maxMessages) {
    const overflow = total - start - maxMessages;
    const steps = Math.max(1, Math.ceil(overflow / safeStride));
    start = Math.min(total - Math.max(1, maxMessages - safeStride), start + steps * safeStride);
  }
  return start;
}

/**
 * Builds the cache-stable session anchor containing only long-lived rolling summary text.
 */
export function buildStableChatAnchorBlock(chatMemory) {
  const sanitized = sanitizeChatMemory(chatMemory);
  if (!sanitized.rollingSummary) return '';
  return `[EARLIER CONVERSATION SUMMARY — older turns before the active window]\n${sanitized.rollingSummary}`;
}

/**
 * Collects volatile per-turn context (recent checked web sources/breadcrumbs + relevant recalled notes)
 * to inject strictly inside the LATEST user turn so earlier turns stay bit-for-byte immutable for Context Caching.
 */
export function buildVolatileTurnContext(messages, chatMemory, queryText = '') {
  const sections = [];
  const sanitized = sanitizeChatMemory(chatMemory);
  const selectedNotes = selectDynamicChatMemories(sanitized.notes, queryText, 12);

  if (selectedNotes.length > 0) {
    const lines = selectedNotes.map((note) => {
      const label = note.kind === 'file' ? 'FILE' : note.kind === 'page' ? 'PAGE' : 'NOTE';
      const urlPart = note.url ? ` (${note.url})` : '';
      return `- [${label}] ${note.title}${urlPart}: ${note.summary}`;
    });
    sections.push(
      `[RELEVANT LONG-TERM MEMORY RECALL — files & recent page breadcrumbs matching this turn]\n${lines.join('\n')}`
    );
  }

  if (Array.isArray(messages) && messages.length > 0) {
    let assistantAge = 0;
    const recentSourceLines = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.role !== 'assistant') continue;
      assistantAge += 1;
      if (assistantAge > MAX_SOURCE_HISTORY_TURNS) break;
      if (!Array.isArray(msg.sources) || msg.sources.length === 0) continue;

      const compactOnly = assistantAge > DETAILED_ASSISTANT_TURNS;
      const maxItems = compactOnly ? MAX_CONTEXT_SOURCES_OLDER : MAX_CONTEXT_SOURCES_RECENT;
      const cleaned = sanitizeMessageSources(msg.sources, { compactOnly, maxItems });
      if (cleaned.length === 0) continue;

      if (compactOnly) {
        recentSourceLines.push(
          `Turn -${assistantAge} (breadcrumb, re-search if needed): ${cleaned.map((s) => `${s.site} (${s.title})`).join('; ')}`
        );
      } else {
        recentSourceLines.push(
          `Turn -${assistantAge}: ${cleaned
            .map((s) => (s.note ? `${s.site} — ${s.title}: ${s.note}` : `${s.site} — ${s.title}`))
            .join(' | ')}`
        );
      }
    }

    if (recentSourceLines.length > 0) {
      sections.push(
        `[RECENT WEB SOURCES CONTEXT]\n${recentSourceLines.reverse().join('\n')}`
      );
    }
  }

  return sections.join('\n\n');
}

/**
 * Build chronological chat turns with append-only prefix stability (immutable historical assistant turns)
 * and optional volatile suffix placed cleanly at the very end for maximum Prompt / Context Caching hit rate.
 */
export function buildChatContextTurns(
  messages,
  {
    language = 'da',
    timeZone = 'UTC',
    lockLatestMessage,
    maxMessages = MAX_CHAT_HISTORY_MESSAGES,
    nowIso = new Date().toISOString(),
    volatileContext = '',
    cacheImmutableHistory = true
  } = {}
) {
  let windowMessages = Array.isArray(messages) ? messages.slice(-maxMessages) : [];
  while (windowMessages.length > 1 && windowMessages[0]?.role === 'assistant') {
    windowMessages = windowMessages.slice(1);
  }
  let assistantSeenFromEnd = 0;
  const assistantAges = new Array(windowMessages.length).fill(0);
  for (let i = windowMessages.length - 1; i >= 0; i -= 1) {
    if (windowMessages[i]?.role === 'assistant') {
      assistantSeenFromEnd += 1;
      assistantAges[i] = assistantSeenFromEnd;
    }
  }

  const latestIndex = windowMessages.length - 1;
  let attachmentTurnsSeenFromEnd = 0;
  const allowBinaryAt = new Array(windowMessages.length).fill(false);
  for (let i = windowMessages.length - 1; i >= 0; i -= 1) {
    const msg = windowMessages[i];
    if (msg?.role === 'user' && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      attachmentTurnsSeenFromEnd += 1;
      if (attachmentTurnsSeenFromEnd <= MAX_BINARY_ATTACHMENT_TURNS) {
        allowBinaryAt[i] = true;
      }
    }
  }

  return windowMessages.map((message, index) => {
    const isLatestUser = message.role === 'user' && index === latestIndex;
    const rawTime = message.createdAt || (isLatestUser ? nowIso : undefined);
    const stamp = formatMessageTimestamp(rawTime, timeZone);
    const attachments =
      message.role === 'user' && Array.isArray(message.attachments) ? message.attachments : [];

    let text;
    const extraParts = [];
    if (message.role === 'assistant') {
      const body = cacheImmutableHistory
        ? message.content
        : formatAssistantContextWithSources(
            message.content,
            message.sources,
            assistantAges[index] || 1
          );
      text = stamp ? `${stamp}\n${body}` : body;
    } else {
      const rawContent = typeof message.content === 'string' ? message.content.trim() : '';
      const fallbackAttachmentText =
        !rawContent && attachments.length > 0
          ? `User attached ${attachments.map((att) => att.name || 'file').join(', ')}. Inspect the attached file(s) and reply.`
          : rawContent;

      const textNotes = [];
      for (const att of attachments) {
        if (!att || typeof att !== 'object') continue;
        if (typeof att.textContent === 'string' && att.textContent.trim()) {
          const isTruncatedInline = att.textContent.length > MAX_ATTACHMENT_TEXT_CHARS;
          const inlineBody = isTruncatedInline
            ? `${att.textContent.slice(0, MAX_ATTACHMENT_TEXT_CHARS)}\n[... inline view ends at ${MAX_ATTACHMENT_TEXT_CHARS}/${att.textContent.length} chars; full unmodified original is stored in Chat File Vault — call search_file_chunks or read_file_lines on "${att.name || 'file'}" for exact remaining lines]`
            : att.textContent;
          extraParts.push({
            text: `[Attached file: ${att.name || 'file'} (${att.mimeType || 'text/plain'})]\n${inlineBody}`
          });
        } else if (typeof att.dataBase64 === 'string' && att.dataBase64 && allowBinaryAt[index]) {
          extraParts.push({
            inlineData: {
              mimeType: att.mimeType || 'application/octet-stream',
              data: att.dataBase64
            }
          });
        } else if (att.name) {
          textNotes.push(att.name);
        }
      }

      const contentWithNote =
        textNotes.length > 0
          ? `${fallbackAttachmentText}\n[Earlier attached files: ${textNotes.join(', ')}]`
          : fallbackAttachmentText;
      const stamped = stamp ? `${stamp}\n${contentWithNote}` : contentWithNote;
      const withVolatile =
        isLatestUser && typeof volatileContext === 'string' && volatileContext.trim()
          ? `${volatileContext.trim()}\n\n${stamped}`
          : stamped;
      text = isLatestUser && typeof lockLatestMessage === 'function'
        ? lockLatestMessage(withVolatile, language)
        : withVolatile;
    }

    return {
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text }, ...extraParts]
    };
  });
}

function cleanText(value, maxChars) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maxChars) : '';
}

function pushSourceItem(target, seen, rawItem, defaultNote = '') {
  if (!rawItem || typeof rawItem !== 'object') return;
  const url = cleanText(rawItem.url, 240);
  const site = cleanText(rawItem.site, 48) || extractSiteHost(url) || cleanText(rawItem.source, 32);
  const title = cleanText(rawItem.title, 80);
  const note = cleanText(rawItem.snippet || rawItem.description || defaultNote, 260);
  if (!site && !title && !url) return;

  const key = url || `${site}::${title.toLowerCase()}`;
  if (seen.has(key)) return;
  seen.add(key);

  const entry = {
    site: site || 'web',
    title: title || site || url
  };
  if (url) entry.url = url;
  if (note) entry.note = note;
  target.push(entry);
}

/**
 * Extract a compact deduplicated list of sources (site, title, url, short note) from tool outputs.
 */
export function extractSearchDigest(batchResults, maxItems = MAX_COMPACT_SOURCES) {
  const items = [];
  const seen = new Set();

  for (const res of Array.isArray(batchResults) ? batchResults : []) {
    if (!res || typeof res !== 'object' || res.ok === false) continue;

    if (Array.isArray(res.results)) {
      for (const r of res.results) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (Array.isArray(res.wikipedia)) {
      for (const r of res.wikipedia) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (Array.isArray(res.wikidata)) {
      for (const r of res.wikidata) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (res.web && Array.isArray(res.web.results)) {
      for (const r of res.web.results) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (res.facts && Array.isArray(res.facts.wikipedia)) {
      for (const r of res.facts.wikipedia) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (res.news && Array.isArray(res.news.results)) {
      for (const r of res.news.results) {
        pushSourceItem(items, seen, r);
        if (items.length >= maxItems) return items;
      }
    }
    if (res.title || res.url) {
      pushSourceItem(items, seen, res, res.content ? String(res.content).slice(0, 100) : '');
      if (items.length >= maxItems) return items;
    }
  }

  return items;
}

/**
 * Sanitize persisted source metadata; strips notes/URLs when `compactOnly` is enabled.
 */
export function sanitizeMessageSources(
  rawSources,
  { compactOnly = false, maxItems = MAX_COMPACT_SOURCES } = {}
) {
  if (!Array.isArray(rawSources)) return [];
  const out = [];
  const seen = new Set();

  for (const item of rawSources) {
    if (!item || typeof item !== 'object') continue;
    const site = cleanText(item.site, 48);
    const title = cleanText(item.title, 80);
    if (!site && !title) continue;

    const dedupeKey = `${site}::${title.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (compactOnly) {
      out.push({ site: site || 'web', title: title || site });
    } else {
      const url = cleanText(item.url, 240);
      const note = cleanText(item.note, 260);
      out.push({
        site: site || 'web',
        title: title || site,
        ...(url ? { url } : {}),
        ...(note ? { note } : {})
      });
    }
    if (out.length >= maxItems) break;
  }

  return out;
}

/**
 * Compact search sources on persisted chat messages older than the last 2 assistant turns.
 */
export function compactMessagesSources(messages, keepDetailedTurns = DETAILED_ASSISTANT_TURNS) {
  if (!Array.isArray(messages)) return [];

  let assistantSeenFromEnd = 0;
  const result = new Array(messages.length);

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      result[i] = msg;
      continue;
    }

    if (msg.role === 'assistant') {
      assistantSeenFromEnd += 1;
      const isOld = assistantSeenFromEnd > keepDetailedTurns;
      if (Array.isArray(msg.sources) && msg.sources.length > 0) {
        const cleaned = sanitizeMessageSources(msg.sources, { compactOnly: isOld });
        result[i] = cleaned.length > 0 ? { ...msg, sources: cleaned } : { ...msg };
        if (cleaned.length === 0) delete result[i].sources;
      } else {
        result[i] = msg;
      }
      continue;
    }

    result[i] = msg;
  }

  return result;
}

/**
 * Format an assistant message with compact source context for the LLM.
 * Recent turns (last 2 assistant replies) keep site + title + short note;
 * older turns (>2nd message back) keep only site names and titles.
 */
export function formatAssistantContextWithSources(content, sources, assistantAgeFromEnd) {
  if (!Array.isArray(sources) || sources.length === 0) return content;
  if (assistantAgeFromEnd > MAX_SOURCE_HISTORY_TURNS) return content;

  const compactOnly = assistantAgeFromEnd > DETAILED_ASSISTANT_TURNS;
  const maxItems = compactOnly ? MAX_CONTEXT_SOURCES_OLDER : MAX_CONTEXT_SOURCES_RECENT;
  const cleaned = sanitizeMessageSources(sources, { compactOnly, maxItems });
  if (cleaned.length === 0) return content;

  if (compactOnly) {
    const summary = cleaned.map((s) => `${s.site} (${s.title})`).join('; ');
    return `${content}\n\n[Earlier sources (re-search via web_search/fetch_url if details needed): ${summary}]`;
  }

  const summary = cleaned
    .map((s) => (s.note ? `${s.site} — ${s.title}: ${s.note}` : `${s.site} — ${s.title}`))
    .join(' | ');
  return `${content}\n\n[Checked sources: ${summary}]`;
}

function compactResultArray(items, limit = 8) {
  if (!Array.isArray(items)) return undefined;
  return items.slice(0, limit).map((item) => ({
    site: cleanText(item?.site, 48) || extractSiteHost(item?.url),
    title: cleanText(item?.title, 100),
    ...(item?.url ? { url: cleanText(item.url, 220) } : {}),
    ...(item?.snippet ? { snippet: cleanText(item.snippet, 220) } : {}),
    ...(typeof item?.content === 'string' && item.content.trim()
      ? { excerpt: cleanText(item.content, 400) }
      : {})
  }));
}

/**
 * Shrink earlier-round tool payloads inside `activeContents` so multi-round loops stay lightweight
 * while preserving key facts, numbers, and snippets.
 */
export function compactEarlierRoundToolResult(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.compacted) return result;

  const summary = {
    compacted: true,
    ok: Boolean(result.ok),
    ...(result.query ? { query: cleanText(result.query, 160) } : {}),
    ...(result.title ? { title: cleanText(result.title, 100) } : {}),
    ...(result.site ? { site: cleanText(result.site, 48) } : {}),
    ...(result.url ? { url: cleanText(result.url, 220) } : {}),
    ...(result.budget_remaining ? { budget_remaining: result.budget_remaining } : {})
  };

  if (Array.isArray(result.results)) summary.results = compactResultArray(result.results, 8);
  if (Array.isArray(result.wikipedia)) summary.wikipedia = compactResultArray(result.wikipedia, 4);
  if (Array.isArray(result.wikidata)) summary.wikidata = compactResultArray(result.wikidata, 3);
  if (result.web?.results) summary.web_results = compactResultArray(result.web.results, 6);
  if (result.news?.results) summary.news_results = compactResultArray(result.news.results, 4);
  if (typeof result.content === 'string' && result.content) {
    summary.excerpt = result.content.trim().slice(0, 1000);
  }
  return summary;
}

/**
 * Compact `functionResponse` parts in turns older than the latest `keepLatestTurns` tool-response turns.
 */
export function compactActiveContentsToolHistory(activeContents, keepLatestTurns = 2) {
  if (!Array.isArray(activeContents) || activeContents.length <= 2) return activeContents;

  const safeKeep = Math.max(1, Number.isFinite(keepLatestTurns) ? Math.floor(keepLatestTurns) : 2);
  let seenToolTurns = 0;
  const compacted = activeContents.slice();

  for (let i = compacted.length - 1; i >= 0; i -= 1) {
    const turn = compacted[i];
    if (!turn || turn.role !== 'user' || !Array.isArray(turn.parts)) continue;
    const hasFnResponse = turn.parts.some(
      (part) => part && typeof part === 'object' && 'functionResponse' in part
    );
    if (!hasFnResponse) continue;

    seenToolTurns += 1;
    if (seenToolTurns <= safeKeep) {
      continue;
    }

    compacted[i] = {
      ...turn,
      parts: turn.parts.map((part) => {
        if (!part || typeof part !== 'object' || !part.functionResponse) return part;
        const fnResp = part.functionResponse;
        return {
          functionResponse: {
            ...fnResp,
            response: {
              result: compactEarlierRoundToolResult(fnResp.response?.result)
            }
          }
        };
      })
    };
  }

  return compacted;
}

/**
 * Format already-fetched tool results from earlier failed/timed-out attempts in the same user turn
 * so failover models inherit gathered facts instead of starting over blind.
 */
export function buildRecoveredSearchContext(allSearchResults, maxChars = 12_000) {
  if (!Array.isArray(allSearchResults) || allSearchResults.length === 0) return '';

  const validResults = allSearchResults.filter((raw) => raw && typeof raw === 'object');
  const contentCap = validResults.length <= 2 ? 6_500 : 3_200;
  const entries = [];
  for (const raw of validResults) {
    if (raw.ok === false) {
      if (raw.url && raw.error) {
        entries.push({
          ok: false,
          url: cleanText(raw.url, 220),
          error: cleanText(raw.error, 200)
        });
      }
      continue;
    }
    const item = {};
    if (raw.query) item.query = cleanText(raw.query, 160);
    if (raw.title) item.title = cleanText(raw.title, 120);
    if (raw.url) item.url = cleanText(raw.url, 220);
    if (typeof raw.content === 'string' && raw.content.trim()) {
      item.content = raw.content.trim().slice(0, contentCap);
    }
    if (Array.isArray(raw.results) && raw.results.length > 0) {
      item.results = raw.results.slice(0, 6).map((r) => ({
        title: cleanText(r?.title, 100),
        ...(r?.url ? { url: cleanText(r.url, 220) } : {}),
        ...(r?.snippet ? { snippet: cleanText(r.snippet, 220) } : {}),
        ...(typeof r?.content === 'string' && r.content.trim()
          ? { content: r.content.trim().slice(0, 1_400) }
          : {})
      }));
    }
    if (Array.isArray(raw.wikipedia) && raw.wikipedia.length > 0) {
      item.wikipedia = compactResultArray(raw.wikipedia, 3);
    }
    if (raw.web?.results) item.web_results = compactResultArray(raw.web.results, 4);
    if (raw.news?.results) item.news_results = compactResultArray(raw.news.results, 3);
    if (Object.keys(item).length > 0) entries.push(item);
  }

  if (entries.length === 0) return '';

  const chunks = [];
  let used = 0;
  for (const entry of entries) {
    const serialized = JSON.stringify(entry);
    if (used + serialized.length > maxChars && chunks.length > 0) break;
    chunks.push(serialized.slice(0, maxChars));
    used += serialized.length + 1;
  }

  if (chunks.length === 0) return '';
  return `[LIVE SEARCH / PAGE RESULTS ALREADY FETCHED IN THIS TURN — use these exact numbers, specs, and fetched page facts first; do NOT say you cannot open a link whose content appears here, and if ok:false is shown for a URL explain honestly why it failed. Only call fetch_url/search if something specific is still missing:]\n${chunks.join('\n')}`;
}

export function appendRecoveredSearchEvidenceToTurns(turns, allSearchResults) {
  if (!Array.isArray(turns) || turns.length === 0) return turns;
  const note = buildRecoveredSearchContext(allSearchResults);
  if (!note) return turns;

  const updated = turns.slice();
  const lastIdx = updated.length - 1;
  const lastTurn = updated[lastIdx];
  if (!lastTurn || !Array.isArray(lastTurn.parts)) return turns;

  updated[lastIdx] = {
    ...lastTurn,
    parts: [...lastTurn.parts, { text: note }]
  };
  return updated;
}

function normalizeMemoryNoteKind(kind) {
  return kind === 'file' || kind === 'page' ? kind : 'fact';
}

function normalizeNoteKey(note) {
  const url = note.url ? note.url.toLowerCase() : '';
  return url ? `${note.kind}:${url}` : `${note.kind}:${note.title.toLowerCase()}`;
}

export function sanitizeChatMemory(rawMemory) {
  if (!rawMemory || typeof rawMemory !== 'object') {
    return { notes: [] };
  }

  const rawNotes = Array.isArray(rawMemory.notes) ? rawMemory.notes : [];
  const notes = [];
  const seen = new Set();

  for (const item of rawNotes) {
    if (!item || typeof item !== 'object') continue;
    const title = cleanText(item.title, 140);
    const summary = typeof item.summary === 'string'
      ? item.summary.replace(/\s+/g, ' ').trim().slice(0, MAX_CHAT_MEMORY_SUMMARY_CHARS)
      : '';
    if (!title || !summary) continue;

    const kind = normalizeMemoryNoteKind(item.kind);
    const url = cleanText(item.url, 280);
    const createdAt = sanitizeCreatedAt(item.createdAt) || new Date().toISOString();
    const entry = {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 80) : `mem_${notes.length + 1}`,
      kind,
      title,
      summary,
      ...(url ? { url } : {}),
      createdAt,
      ...(item.pinned === true ? { pinned: true } : {})
    };

    const key = normalizeNoteKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push(entry);
    if (notes.length >= MAX_CHAT_MEMORY_NOTES) break;
  }

  const rollingSummary =
    typeof rawMemory.rollingSummary === 'string' && rawMemory.rollingSummary.trim()
      ? rawMemory.rollingSummary.trim().slice(0, MAX_ROLLING_SUMMARY_CHARS)
      : undefined;
  const compactedThroughCount =
    Number.isFinite(Number(rawMemory.compactedThroughCount)) && Number(rawMemory.compactedThroughCount) >= 0
      ? Math.floor(Number(rawMemory.compactedThroughCount))
      : undefined;

  return {
    ...(rollingSummary ? { rollingSummary } : {}),
    ...(compactedThroughCount !== undefined ? { compactedThroughCount } : {}),
    notes
  };
}

export function mergeChatMemory(existingRaw, updateRaw) {
  const existing = sanitizeChatMemory(existingRaw);
  const update = sanitizeChatMemory(updateRaw);

  const byKey = new Map();
  for (const note of existing.notes) {
    byKey.set(normalizeNoteKey(note), note);
  }
  for (const note of update.notes) {
    const key = normalizeNoteKey(note);
    const prev = byKey.get(key);
    if (prev) {
      byKey.set(key, {
        ...prev,
        ...note,
        id: prev.id,
        pinned: prev.pinned || note.pinned,
        summary: note.summary.length >= prev.summary.length * 0.65 ? note.summary : prev.summary
      });
    } else {
      byKey.set(key, note);
    }
  }

  const nonPageNotes = Array.from(byKey.values()).filter((n) => n.kind !== 'page');
  const pageNotes = Array.from(byKey.values())
    .filter((n) => n.kind === 'page')
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.createdAt.localeCompare(a.createdAt);
    })
    .slice(0, MAX_CHAT_PAGE_NOTES);

  const mergedNotes = [...nonPageNotes, ...pageNotes]
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (a.kind === 'file' && b.kind !== 'file') return -1;
      if (a.kind !== 'file' && b.kind === 'file') return 1;
      return b.createdAt.localeCompare(a.createdAt);
    })
    .slice(0, MAX_CHAT_MEMORY_NOTES);

  const rollingSummary = update.rollingSummary || existing.rollingSummary;
  const compactedThroughCount = Math.max(
    existing.compactedThroughCount ?? 0,
    update.compactedThroughCount ?? 0
  );

  return {
    ...(rollingSummary ? { rollingSummary } : {}),
    ...(compactedThroughCount > 0 ? { compactedThroughCount } : {}),
    notes: mergedNotes
  };
}

function tokenizeQueryForMemory(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9æøåа-яіїєґ._-]+/iu)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
    )
  ).slice(0, 40);
}

/**
 * Selects the most relevant and recent remembered files/pages/facts for the active turn,
 * ensuring files and important pages stay recalled even 40+ turns later.
 */
export function selectDynamicChatMemories(notes, queryText = '', maxItems = 12) {
  const cleaned = sanitizeChatMemory({ notes }).notes;
  if (cleaned.length <= maxItems) return cleaned;

  const queryLower = String(queryText || '').toLowerCase();
  const queryTokens = tokenizeQueryForMemory(queryText);

  const byRecency = cleaned.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const recentIds = new Set(byRecency.slice(0, 4).map((n) => n.id));

  const scored = byRecency.map((note, recencyIdx) => {
    let score = 0;
    if (recentIds.has(note.id)) score += 30 - recencyIdx * 3;
    if (note.pinned) score += 25;
    if (note.kind === 'file') score += 8;

    const titleLower = note.title.toLowerCase();
    const urlLower = (note.url || '').toLowerCase();
    const haystack = `${titleLower} ${urlLower} ${note.summary.toLowerCase()}`;

    if (titleLower && queryLower.includes(titleLower)) score += 100;
    if (urlLower && queryLower.includes(urlLower)) score += 90;

    for (const token of queryTokens) {
      if (haystack.includes(token)) {
        score += titleLower.includes(token) ? 16 : 8;
      }
    }

    return { note, score, recencyIdx };
  });

  return scored
    .sort((a, b) => b.score - a.score || a.recencyIdx - b.recencyIdx)
    .slice(0, maxItems)
    .map((entry) => entry.note);
}

export function buildChatMemoryContextBlock(chatMemory, queryText = '') {
  const sanitized = sanitizeChatMemory(chatMemory);
  const selectedNotes = selectDynamicChatMemories(sanitized.notes, queryText, 12);
  if (!sanitized.rollingSummary && selectedNotes.length === 0) return '';

  const sections = [];
  if (sanitized.rollingSummary) {
    sections.push(
      `[EARLIER CONVERSATION SUMMARY — older turns before the active 20-exchange window]\n${sanitized.rollingSummary}`
    );
  }
  if (selectedNotes.length > 0) {
    const lines = selectedNotes.map((note) => {
      const label = note.kind === 'file' ? 'FILE' : note.kind === 'page' ? 'PAGE' : 'NOTE';
      const urlPart = note.url ? ` (${note.url})` : '';
      return `- [${label}] ${note.title}${urlPart}: ${note.summary}`;
    });
    sections.push(
      `[PERSISTENT CHAT MEMORY — IMPORTANT FILES & PAGES IN THIS CHAT (preserve exact facts/numbers even 40+ turns later)]\n${lines.join('\n')}`
    );
  }

  return sections.join('\n\n');
}
