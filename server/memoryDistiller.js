// language: JavaScript, file: server/memoryDistiller.js, target: Node.js & Cloudflare Workers

import {
  MAX_CHAT_MEMORY_SUMMARY_CHARS,
  MAX_ROLLING_SUMMARY_CHARS,
  extractSearchDigest,
  sanitizeChatMemory
} from './historyCompactor.js';
import { getFastModelCandidates, getFastThinkingConfig } from './modelConfig.js';
import { runOpenAITextCompletion } from './openaiCompat.js';

const DISTILL_TIMEOUT_MS = 5_500;

function compactSpace(text, maxChars) {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function collectFetchedPages(searchResults) {
  const pages = [];
  const seen = new Set();

  for (const raw of Array.isArray(searchResults) ? searchResults : []) {
    if (!raw || typeof raw !== 'object' || raw.ok === false) continue;

    if (raw.url && typeof raw.content === 'string' && raw.content.trim()) {
      const url = compactSpace(raw.url, 280);
      if (url && !seen.has(url)) {
        seen.add(url);
        pages.push({
          title: compactSpace(raw.title || url, 140),
          url,
          content: raw.content.trim().slice(0, 3_200)
        });
      }
    }

    if (Array.isArray(raw.results)) {
      for (const item of raw.results) {
        if (!item || typeof item !== 'object' || !item.url || typeof item.content !== 'string' || !item.content.trim()) {
          continue;
        }
        const url = compactSpace(item.url, 280);
        if (url && !seen.has(url)) {
          seen.add(url);
          pages.push({
            title: compactSpace(item.title || url, 140),
            url,
            content: item.content.trim().slice(0, 2_400)
          });
        }
      }
    }
  }

  return pages.slice(0, 4);
}

function buildDeterministicFallback({
  attachments,
  fetchedPages,
  overflowMessages,
  existingMemory,
  assistantReply,
  nowIso
}) {
  const notes = [];
  const cleanReply = compactSpace(assistantReply, 700);

  for (const att of attachments) {
    if (!att || !att.name) continue;
    const summary = att.textContent
      ? compactSpace(att.textContent, MAX_CHAT_MEMORY_SUMMARY_CHARS)
      : cleanReply || `Attached ${att.mimeType || 'file'}: ${att.name}`;
    notes.push({
      id: `file_${Date.now()}_${notes.length}`,
      kind: 'file',
      title: compactSpace(att.name, 140),
      summary,
      createdAt: nowIso,
      pinned: true
    });
  }

  for (const page of fetchedPages) {
    let host = '';
    try {
      host = new URL(page.url).hostname.replace(/^www\./, '');
    } catch {
      host = '';
    }
    const brief = compactSpace(page.content, 240);
    notes.push({
      id: `page_${Date.now()}_${notes.length}`,
      kind: 'page',
      title: page.title,
      url: page.url,
      summary: compactSpace(`${host ? `[${host}] ` : ''}${brief}`, 320),
      createdAt: nowIso
    });
  }

  let rollingSummary = existingMemory.rollingSummary;
  if (overflowMessages.length > 0) {
    const snippets = overflowMessages
      .map((msg) => `${msg.role === 'assistant' ? 'AI' : 'User'}: ${compactSpace(msg.content || '', 160)}`)
      .filter(Boolean)
      .join(' | ');
    const combined = [existingMemory.rollingSummary, snippets].filter(Boolean).join('\n');
    rollingSummary = combined.slice(-MAX_ROLLING_SUMMARY_CHARS);
  }

  return {
    notes,
    ...(rollingSummary ? { rollingSummary } : {})
  };
}

function parseJsonFromModel(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function runGeminiDistill({ prompt, keys, models, fetchImpl, signal }) {
  const fastModels = getFastModelCandidates(models, 2);
  for (const model of fastModels) {
    const thinkingConfig = getFastThinkingConfig(model);
    for (const key of keys.slice(0, 2)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DISTILL_TIMEOUT_MS);
      const forwardAbort = () => controller.abort();
      signal?.addEventListener('abort', forwardAbort, { once: true });

      try {
        const response = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 1000,
                responseMimeType: 'application/json',
                ...(thinkingConfig ? { thinkingConfig } : {})
              }
            })
          }
        );
        if (!response.ok) continue;
        const payload = await response.json();
        const parts = payload?.candidates?.[0]?.content?.parts ?? [];
        const text = parts
          .filter((p) => p && !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim();
        const parsed = parseJsonFromModel(text);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // try next key/model
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', forwardAbort);
      }
    }
  }
  return null;
}

/**
 * Distills important attached files, fetched web pages, and overflowing chat turns into
 * compact persistent per-chat memory notes so nothing is forgotten even 40+ turns later.
 */
export async function distillChatTurnMemory({
  userContent = '',
  attachments = [],
  assistantReply = '',
  searchResults = [],
  overflowMessages = [],
  existingMemory = { notes: [] },
  geminiKeys = [],
  geminiModels = [],
  openAiTargets = [],
  signal,
  fetchImpl = fetch,
  nowIso = new Date().toISOString()
}) {
  const cleanAttachments = Array.isArray(attachments)
    ? attachments.filter((a) => a && typeof a === 'object' && a.name)
    : [];
  const fetchedPages = collectFetchedPages(searchResults);
  const cleanOverflow = Array.isArray(overflowMessages)
    ? overflowMessages.filter((m) => m && typeof m === 'object' && (m.content || (Array.isArray(m.attachments) && m.attachments.length > 0)))
    : [];

  // Only incur extra work when this turn contains attachments, read web pages, or overflowing history.
  if (cleanAttachments.length === 0 && fetchedPages.length === 0 && cleanOverflow.length === 0) {
    return null;
  }

  const sanitizedExisting = sanitizeChatMemory(existingMemory);
  const fallback = buildDeterministicFallback({
    attachments: cleanAttachments,
    fetchedPages,
    overflowMessages: cleanOverflow,
    existingMemory: sanitizedExisting,
    assistantReply,
    nowIso
  });

  if (signal?.aborted) return fallback;

  const sections = [];
  if (cleanAttachments.length > 0) {
    const fileBlocks = cleanAttachments.map((att) => {
      const contentInfo = att.textContent
        ? `\nText excerpt:\n${att.textContent.slice(0, 3_500)}`
        : ` (binary ${att.mimeType}; rely on the assistant analysis below for its contents)`;
      return `- File: ${att.name} (${att.mimeType})${contentInfo}`;
    });
    sections.push(`ATTACHED FILES IN THIS TURN:\n${fileBlocks.join('\n')}`);
  }

  if (fetchedPages.length > 0) {
    const pageBlocks = fetchedPages.map(
      (page) => `- Page: ${page.title} (${page.url})\nContent:\n${page.content.slice(0, 2_800)}`
    );
    sections.push(`FETCHED WEB PAGES IN THIS TURN:\n${pageBlocks.join('\n')}`);
  } else {
    const digest = extractSearchDigest(searchResults, 4);
    if (digest.length > 0 && cleanAttachments.length === 0 && cleanOverflow.length === 0) {
      // Casual search without fetch_url does not need a separate distiller call unless pages were fetched.
      return null;
    }
  }

  if (userContent || assistantReply) {
    sections.push(
      `CURRENT TURN EXCHANGE:\nUser: ${compactSpace(userContent, 800)}\nAssistant analysis/reply: ${compactSpace(assistantReply, 3_500)}`
    );
  }

  if (cleanOverflow.length > 0) {
    const overflowText = cleanOverflow
      .slice(-20)
      .map((m) => `${m.role === 'assistant' ? 'AI' : 'User'}: ${compactSpace(m.content || '', 400)}`)
      .join('\n');
    sections.push(
      `OLDER CONVERSATION TURNS ROLLING OUT OF WINDOW:\nExisting summary: ${sanitizedExisting.rollingSummary || '(none)'}\nNew turns to merge:\n${overflowText}`
    );
  }

  const existingNoteLines = sanitizedExisting.notes
    .slice(0, 16)
    .map((n) => `- [${n.kind}] ${n.title}${n.url ? ` (${n.url})` : ''}: ${compactSpace(n.summary, 220)}`)
    .join('\n');

  const needsConsolidation = sanitizedExisting.notes.length >= 14 || cleanOverflow.length >= 6;
  if (needsConsolidation && existingNoteLines) {
    sections.push(`EXISTING MEMORY NOTES TO CONSOLIDATE (keep all file anchors, merge duplicates):\n${existingNoteLines}`);
  }

  const prompt = `Extract dense, lossless factual memory JSON for long-term chat recall (40+ messages later).
Rules:
1. For EVERY attached file, output a "file" note preserving exact filename as title, file type/topic, and ALL concrete facts, numbers, specs, tables, names, errors, or structure so the AI knows what is inside even 40 turns later (<= 850 chars).
2. Websites do NOT need full transcripts stored permanently: for EVERY fetched web page, output a compact "page" search-breadcrumb note with exact title, exact url, what query/topic was researched, and 1-2 key conclusions so the AI can re-fetch if needed later (<= 280 chars).
3. If OLDER CONVERSATION TURNS ROLLING OUT OF WINDOW are provided, output "rollingSummary" merging Existing summary + New turns into crisp structured sections: Goals/Topics, Key Facts & Decisions, Language Progress/Mistakes Worked On, Files Discussed (<= 2200 chars). Keep "rollingSummary" tight (deduplicate repeated chatter) when EXISTING MEMORY NOTES TO CONSOLIDATE is present. Otherwise set "rollingSummary" to null.
4. Return STRICT JSON only: {"notes":[{"kind":"file"|"page"|"fact","title":"...","url":"optional","summary":"..."}],"rollingSummary":string|null}

${sections.join('\n\n')}`;

  let parsed = null;
  if (Array.isArray(geminiKeys) && geminiKeys.length > 0) {
    parsed = await runGeminiDistill({
      prompt,
      keys: geminiKeys,
      models: geminiModels,
      fetchImpl,
      signal
    });
  }

  if (!parsed && Array.isArray(openAiTargets) && openAiTargets.length > 0) {
    const openAi = await runOpenAITextCompletion({
      targets: openAiTargets,
      prompt,
      maxTokens: 1000,
      temperature: 0.1,
      timeoutMs: DISTILL_TIMEOUT_MS,
      fetchImpl,
      signal
    });
    if (openAi.ok && openAi.text) {
      parsed = parseJsonFromModel(openAi.text);
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return fallback;
  }

  const rawNotes = Array.isArray(parsed.notes) ? parsed.notes : [];
  const extractedNotes = [];
  for (const item of rawNotes) {
    if (!item || typeof item !== 'object') continue;
    const kind = item.kind === 'page' ? 'page' : item.kind === 'file' ? 'file' : item.kind === 'fact' ? 'fact' : null;
    const title = compactSpace(item.title, 140);
    const maxLen = kind === 'page' ? 320 : MAX_CHAT_MEMORY_SUMMARY_CHARS;
    const summary = compactSpace(item.summary, maxLen);
    if (!kind || !title || !summary) continue;
    const url = typeof item.url === 'string' ? compactSpace(item.url, 280) : '';
    extractedNotes.push({
      id: `${kind}_${Date.now()}_${extractedNotes.length}`,
      kind,
      title,
      summary,
      ...(url ? { url } : {}),
      createdAt: nowIso,
      ...(kind === 'file' ? { pinned: true } : {})
    });
  }

  // Ensure every attached file and fetched page has at least a fallback note if the LLM omitted one.
  const finalNotes = extractedNotes.length > 0 ? [...extractedNotes] : [...fallback.notes];
  const existingTitles = new Set(finalNotes.map((n) => `${n.kind}:${n.title.toLowerCase()}`));
  for (const fb of fallback.notes) {
    const key = `${fb.kind}:${fb.title.toLowerCase()}`;
    if (!existingTitles.has(key)) {
      finalNotes.push(fb);
      existingTitles.add(key);
    }
  }

  const rollingSummary =
    typeof parsed.rollingSummary === 'string' && parsed.rollingSummary.trim()
      ? parsed.rollingSummary.trim().slice(0, MAX_ROLLING_SUMMARY_CHARS)
      : fallback.rollingSummary;

  return {
    notes: finalNotes,
    ...(rollingSummary ? { rollingSummary } : {})
  };
}
