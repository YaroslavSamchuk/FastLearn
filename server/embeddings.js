// language: JavaScript, file: server/embeddings.js, target: Node.js & Cloudflare Workers

const EMBED_TIMEOUT_MS = 1_800;
const MAX_CACHE_ENTRIES = 64;
const MAX_EMBED_TEXT_CHARS = 3_600;
const vectorCache = new Map();

function trimCache() {
  while (vectorCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = vectorCache.keys().next().value;
    if (oldestKey === undefined) break;
    vectorCache.delete(oldestKey);
  }
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function embedWithGemini(texts, apiKey, fetchImpl, signal) {
  if (!apiKey || texts.length === 0) return null;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents?key=${encodeURIComponent(
    apiKey
  )}`;
  const requests = texts.map((text) => ({
    model: 'models/gemini-embedding-001',
    content: { parts: [{ text: String(text || '').slice(0, MAX_EMBED_TEXT_CHARS) || ' ' }] }
  }));

  const res = await fetchImpl(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests })
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const embeddings = data?.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== texts.length) return null;
  const vectors = embeddings.map((item) => (Array.isArray(item?.values) ? item.values : null));
  return vectors.every(Boolean) ? vectors : null;
}

async function embedWithCloudflare(texts, accountId, apiKey, fetchImpl, signal) {
  if (!accountId || !apiKey || texts.length === 0) return null;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
    accountId
  )}/ai/run/@cf/baai/bge-m3`;
  const res = await fetchImpl(url, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      text: texts.map((text) => String(text || '').slice(0, MAX_EMBED_TEXT_CHARS) || ' ')
    })
  });
  if (!res.ok) return null;
  const payload = await res.json().catch(() => null);
  const rows = payload?.result?.data;
  if (!Array.isArray(rows) || rows.length !== texts.length) return null;
  return rows.every((row) => Array.isArray(row)) ? rows : null;
}

/**
 * Generates embedding vectors for a batch of texts using Gemini Embeddings or Cloudflare Workers AI,
 * with tight latency caps and silent null fallback for pure lexical retrieval.
 */
export async function embedTexts({
  texts,
  cacheKey = '',
  geminiKeys = [],
  env = {},
  fetchImpl = fetch,
  signal,
  timeoutMs = EMBED_TIMEOUT_MS
}) {
  if (!Array.isArray(texts) || texts.length === 0) return null;
  if (cacheKey && vectorCache.has(cacheKey)) {
    const hit = vectorCache.get(cacheKey);
    if (Array.isArray(hit) && hit.length === texts.length) return hit;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    const cleanGeminiKeys = Array.isArray(geminiKeys)
      ? geminiKeys.filter((k) => typeof k === 'string' && k.trim())
      : [];
    for (const key of cleanGeminiKeys.slice(0, 2)) {
      const vectors = await embedWithGemini(texts, key, fetchImpl, controller.signal).catch(() => null);
      if (vectors) {
        if (cacheKey) {
          vectorCache.set(cacheKey, vectors);
          trimCache();
        }
        return vectors;
      }
    }

    const cfAccount = typeof env?.CLOUDFLARE_ACCOUNT_ID === 'string' ? env.CLOUDFLARE_ACCOUNT_ID.trim() : '';
    const cfRawKeys = typeof env?.CLOUDFLARE_API_KEYS === 'string' ? env.CLOUDFLARE_API_KEYS : '';
    const cfKey = cfRawKeys
      .split(',')
      .map((k) => k.trim())
      .find(Boolean);
    if (cfAccount && cfKey) {
      const vectors = await embedWithCloudflare(texts, cfAccount, cfKey, fetchImpl, controller.signal).catch(
        () => null
      );
      if (vectors) {
        if (cacheKey) {
          vectorCache.set(cacheKey, vectors);
          trimCache();
        }
        return vectors;
      }
    }

    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}
