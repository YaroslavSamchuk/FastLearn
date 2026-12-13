// language: JavaScript, file: server/geminiFiles.js, target: Node.js & Cloudflare Workers

const UPLOAD_TIMEOUT_MS = 8_000;
const POLL_DELAY_MS = 650;
const MAX_POLL_ATTEMPTS = 3;

/**
 * Generates a short deterministic non-secret fingerprint for an API key
 * so Gemini File URIs stay scoped to keys from the same GCP project.
 */
export function fingerprintApiKey(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) return '';
  let hashLo = 0x811c9dc5;
  let hashHi = 0xcbf29ce4;
  for (let i = 0; i < apiKey.length; i += 1) {
    const ch = apiKey.charCodeAt(i);
    hashLo = Math.imul(hashLo ^ ch, 0x01000193) >>> 0;
    hashHi = Math.imul(hashHi ^ ((ch + i) & 0xff), 0x01000193) >>> 0;
  }
  return `k_${hashHi.toString(16).padStart(8, '0')}${hashLo.toString(16).padStart(8, '0')}`;
}

export function hashAffinityKey(value) {
  if (typeof value !== 'string' || !value) return 0;
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Orders API keys deterministically by session/chat affinity so repeated turns in the same chat
 * consistently hit the same warm context cache and Gemini Files API project before failing over.
 */
export function selectStickyKeyOrder(items, affinityKey = '') {
  if (!Array.isArray(items) || items.length < 2) {
    return Array.isArray(items) ? items.slice() : [];
  }
  const cleanKey = typeof affinityKey === 'string' ? affinityKey.trim() : '';
  if (!cleanKey) return items.slice();
  const start = hashAffinityKey(cleanKey) % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

export function base64ToUint8Array(base64) {
  if (typeof base64 !== 'string' || !base64) return new Uint8Array(0);
  const cleaned = base64.replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(cleaned, 'base64'));
  }
  return new Uint8Array(0);
}

/**
 * Uploads a raw attachment via the Gemini Files Resumable Upload API.
 * Returns null gracefully on timeout/network errors so callers can fall back to inlineData.
 */
export async function uploadGeminiFile({
  apiKey,
  mimeType,
  fileName = 'file',
  dataBase64,
  fetchImpl = fetch,
  signal
}) {
  if (!apiKey || !mimeType || !dataBase64) return null;
  const bytes = base64ToUint8Array(dataBase64);
  if (bytes.byteLength === 0) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  const forwardAbort = () => controller.abort();
  signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    const startRes = await fetchImpl(
      `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(bytes.byteLength),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          file: {
            displayName: String(fileName || 'file').slice(0, 120)
          }
        })
      }
    );

    if (!startRes.ok) return null;
    const uploadUrl =
      startRes.headers.get('x-goog-upload-url') || startRes.headers.get('X-Goog-Upload-URL');
    if (!uploadUrl) return null;

    const uploadRes = await fetchImpl(uploadUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
        'Content-Type': mimeType
      },
      body: bytes
    });

    if (!uploadRes.ok) return null;
    const payload = await uploadRes.json().catch(() => null);
    let fileObj = payload && typeof payload === 'object' && payload.file ? payload.file : payload;
    if (!fileObj || !fileObj.uri) return null;

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS && fileObj.state === 'PROCESSING'; attempt += 1) {
      if (signal?.aborted) return null;
      await new Promise((resolve) => setTimeout(resolve, POLL_DELAY_MS));
      if (!fileObj.name) break;
      const pollRes = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/${fileObj.name}?key=${encodeURIComponent(apiKey)}`,
        { method: 'GET', signal: controller.signal }
      ).catch(() => null);
      if (!pollRes || !pollRes.ok) break;
      const pollData = await pollRes.json().catch(() => null);
      if (pollData && typeof pollData === 'object') {
        fileObj = pollData.file || pollData;
      }
    }

    if (fileObj.state && fileObj.state !== 'ACTIVE') {
      return null;
    }

    return {
      uri: String(fileObj.uri),
      mimeType: String(fileObj.mimeType || mimeType),
      expiresAt:
        typeof fileObj.expirationTime === 'string' && fileObj.expirationTime
          ? fileObj.expirationTime
          : new Date(Date.now() + 47 * 3_600_000).toISOString(),
      keyHint: fingerprintApiKey(apiKey),
      ...(fileObj.name ? { name: String(fileObj.name) } : {})
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}
