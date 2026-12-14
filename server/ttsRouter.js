// language: JavaScript, file: server/ttsRouter.js, target: Node.js & Cloudflare Workers

export const DEFAULT_TTS_SERVERS = [
  'https://searchedgetts.samchukyaroslavofficial1.workers.dev',
  'https://searchedgetts1.samchukyaroslavofficial2.workers.dev'
];

export const DEFAULT_TTS_COOLDOWN_MS = 20_000;
export const DEFAULT_TTS_RATE_LIMIT_COOLDOWN_MS = 45_000;
export const DEFAULT_TTS_MAX_COOLDOWN_MS = 120_000;
export const DEFAULT_TTS_TIMEOUT_MS = 10_000;
export const DEFAULT_TTS_BATCH_TIMEOUT_MS = 14_000;
export const TTS_PREWARM_INTERVAL_MS = 4 * 60 * 1000;

export function parseTtsServers(rawUrls) {
  const input = Array.isArray(rawUrls) ? rawUrls.join(',') : String(rawUrls || '');
  if (!input.trim()) return [];
  const seen = new Set();
  const servers = [];
  for (const raw of input.split(',')) {
    const cleaned = raw.trim().replace(/\/+$/, '');
    if (!cleaned || cleaned === 'local' || seen.has(cleaned)) continue;
    if (!/^https?:\/\//i.test(cleaned)) continue;
    seen.add(cleaned);
    servers.push(cleaned);
  }
  return servers;
}

export function decodeBase64Bytes(base64) {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

function buildAuthHeaders(apiKey, extra = {}) {
  const headers = { ...extra };
  if (typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function createNodeRecord(id) {
  return {
    id,
    cooldownUntil: 0,
    consecutiveErrors: 0,
    totalRequests: 0,
    totalSuccesses: 0,
    totalErrors: 0,
    lastError: '',
    lastUsedAt: 0
  };
}

/**
 * Stateful multi-node Edge TTS router coordinating the local Worker/server node plus
 * any configured remote SearchEdgeTTS instances with round-robin balancing and cooldown backoff.
 */
export class TtsRouterState {
  constructor({
    servers = [],
    cooldownMs = DEFAULT_TTS_COOLDOWN_MS,
    rateLimitCooldownMs = DEFAULT_TTS_RATE_LIMIT_COOLDOWN_MS,
    maxCooldownMs = DEFAULT_TTS_MAX_COOLDOWN_MS
  } = {}) {
    this.cooldownMs = cooldownMs;
    this.rateLimitCooldownMs = rateLimitCooldownMs;
    this.maxCooldownMs = maxCooldownMs;
    this.nodeIds = ['local'];
    this.nodes = new Map([['local', createNodeRecord('local')]]);
    this.cursor = 0;
    this.syncServers(servers);
  }

  syncServers(serverUrls) {
    const remotes = parseTtsServers(serverUrls);
    const nextIds = ['local', ...remotes];
    const nextMap = new Map();
    for (const id of nextIds) {
      nextMap.set(id, this.nodes.get(id) || createNodeRecord(id));
    }
    this.nodeIds = nextIds;
    this.nodes = nextMap;
    if (this.cursor >= this.nodeIds.length) {
      this.cursor = 0;
    }
  }

  selectOrderedNodes(now = Date.now()) {
    const ready = [];
    const cooling = [];
    for (const id of this.nodeIds) {
      const rec = this.nodes.get(id);
      if (!rec) continue;
      if (now >= rec.cooldownUntil) {
        ready.push(rec);
      } else {
        cooling.push(rec);
      }
    }

    let orderedReady = [];
    if (ready.length > 0) {
      const start = this.cursor % ready.length;
      this.cursor = (this.cursor + 1) % Math.max(1, this.nodeIds.length);
      for (let i = 0; i < ready.length; i += 1) {
        orderedReady.push(ready[(start + i) % ready.length]);
      }
    }

    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const ordered = [...orderedReady, ...cooling];
    for (const rec of ordered) {
      rec.totalRequests += 1;
      rec.lastUsedAt = now;
    }
    return {
      nodes: ordered.map((rec) => rec.id)
    };
  }

  reportOutcome({ nodeId, ok, status = 0, error = '' }, now = Date.now()) {
    const rec = this.nodes.get(nodeId);
    if (!rec) return;

    if (ok) {
      rec.consecutiveErrors = 0;
      rec.cooldownUntil = 0;
      rec.lastError = '';
      rec.totalSuccesses += 1;
      return;
    }

    rec.consecutiveErrors += 1;
    rec.totalErrors += 1;
    rec.lastError = String(error || (status ? `HTTP ${status}` : 'TTS error')).slice(0, 180);
    const baseMs = status === 403 || status === 429 ? this.rateLimitCooldownMs : this.cooldownMs;
    const backoffMs = Math.min(
      this.maxCooldownMs,
      baseMs * (2 ** Math.min(rec.consecutiveErrors - 1, 2))
    );
    rec.cooldownUntil = Math.max(rec.cooldownUntil, now + backoffMs);
  }

  snapshot(now = Date.now()) {
    return this.nodeIds.map((id) => {
      const rec = this.nodes.get(id);
      if (!rec) return { id, status: 'unknown' };
      const cooldownRemainingMs = Math.max(0, rec.cooldownUntil - now);
      return {
        id: rec.id,
        status: cooldownRemainingMs > 0 ? 'cooldown' : 'ready',
        cooldownRemainingMs,
        consecutiveErrors: rec.consecutiveErrors,
        totalRequests: rec.totalRequests,
        totalSuccesses: rec.totalSuccesses,
        totalErrors: rec.totalErrors,
        lastError: rec.lastError || null
      };
    });
  }
}

export function createInMemoryTtsCoordinator(state = new TtsRouterState()) {
  return {
    async select({ servers = [] } = {}) {
      if (Array.isArray(servers)) state.syncServers(servers);
      return state.selectOrderedNodes();
    },
    async report(outcome) {
      state.reportOutcome(outcome);
    }
  };
}

const defaultProcessTtsState = new TtsRouterState();
export const defaultTtsCoordinator = createInMemoryTtsCoordinator(defaultProcessTtsState);

function combineAbortSignals(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('TTS node request timed out')),
    timeoutMs
  );
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  };
}

function formatRoutedSource(rawSource, nodeId) {
  const src = typeof rawSource === 'string' && rawSource.trim() ? rawSource.trim() : 'edge';
  if (nodeId === 'local') return src;
  if (src.startsWith('bing-http')) return src;
  return `remote:${src}`;
}

async function fetchRemoteSingle({
  nodeUrl,
  text,
  language,
  speed,
  voice,
  apiKey,
  fetchImpl,
  timeoutMs,
  signal
}) {
  const { signal: reqSignal, cleanup } = combineAbortSignals(timeoutMs, signal);
  try {
    const response = await fetchImpl(`${nodeUrl}/api/tts`, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text, lang: language, speed, voice }),
      signal: reqSignal
    });
    if (!response.ok) {
      const err = new Error(`Remote TTS (${nodeUrl}) returned HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    const audio = new Uint8Array(await response.arrayBuffer());
    if (audio.byteLength === 0) {
      const err = new Error(`Remote TTS (${nodeUrl}) returned empty audio`);
      err.status = 502;
      throw err;
    }
    const rawSource = response.headers.get('x-fastlearn-tts-source') || 'edge';
    const resolvedVoice = response.headers.get('x-fastlearn-tts-voice') || voice || '';
    const source = formatRoutedSource(rawSource, nodeUrl);
    return {
      audio,
      source,
      voice: resolvedVoice,
      cacheable: !source.startsWith('bing-http')
    };
  } finally {
    cleanup();
  }
}

/**
 * Synthesize single-speed speech across local + configured remote SearchEdgeTTS nodes,
 * automatically failing over across healthy nodes and cooling down failing ones.
 */
export async function executeTtsSingleViaRouter({
  text,
  language = 'da',
  speed = 1,
  voice = '',
  servers = [],
  apiKey = '',
  coordinator = defaultTtsCoordinator,
  synthesizeLocal,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TTS_TIMEOUT_MS,
  signal,
  onLog
}) {
  const remoteServers = parseTtsServers(servers);
  let orderedNodes = ['local', ...remoteServers];
  try {
    const selection = await coordinator.select({ servers: remoteServers });
    if (Array.isArray(selection?.nodes) && selection.nodes.length > 0) {
      orderedNodes = selection.nodes;
    }
  } catch {
    // Coordinator failure falls back cleanly to static local + remote order.
  }

  let lastError = null;
  for (const nodeId of orderedNodes) {
    if (signal?.aborted) break;
    if (nodeId === 'local' && typeof synthesizeLocal !== 'function') continue;

    try {
      const result =
        nodeId === 'local'
          ? await synthesizeLocal()
          : await fetchRemoteSingle({
              nodeUrl: nodeId,
              text,
              language,
              speed,
              voice,
              apiKey,
              fetchImpl,
              timeoutMs,
              signal
            });

      await coordinator.report({ nodeId, ok: true }).catch(() => {});
      onLog?.('tts_router_ok', { node: nodeId, source: result.source });
      return {
        audio: result.audio,
        source: result.source,
        voice: result.voice || voice,
        cacheable: result.cacheable !== false && !String(result.source || '').startsWith('bing-http'),
        node: nodeId
      };
    } catch (error) {
      lastError = error;
      const status = Number(error?.status) || (/HTTP\s+(403|429)/.test(String(error?.message || '')) ? 429 : 502);
      const message = error instanceof Error ? error.message : String(error);
      await coordinator.report({ nodeId, ok: false, status, error: message }).catch(() => {});
      onLog?.('tts_router_failover', { node: nodeId, status, error: message });
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Speech synthesis is unavailable right now');
}

async function consumeRemoteBatchStream({
  nodeUrl,
  text,
  language,
  speeds,
  voice,
  apiKey,
  fetchImpl,
  timeoutMs,
  signal,
  missing,
  onVariant
}) {
  const { signal: reqSignal, cleanup } = combineAbortSignals(timeoutMs, signal);
  let deliveredCount = 0;

  try {
    const response = await fetchImpl(`${nodeUrl}/api/tts/batch`, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text, lang: language, speeds, voice }),
      signal: reqSignal
    });
    if (!response.ok) {
      const err = new Error(`Remote TTS batch (${nodeUrl}) returned HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }

    const handleParsedLine = async (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.speed !== 'number' ||
        typeof parsed.audioBase64 !== 'string' ||
        !missing.has(parsed.speed)
      ) {
        return;
      }
      const audio = decodeBase64Bytes(parsed.audioBase64);
      if (audio.byteLength === 0) return;
      missing.delete(parsed.speed);
      deliveredCount += 1;
      const source = formatRoutedSource(parsed.source, nodeIdFromUrl(nodeUrl));
      await onVariant({
        speed: parsed.speed,
        audio,
        source,
        voice: typeof parsed.voice === 'string' && parsed.voice ? parsed.voice : voice,
        node: nodeUrl
      });
    };

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          await handleParsedLine(line);
          newlineIdx = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) await handleParsedLine(buffer);
    } else {
      const fullText = await response.text();
      for (const line of fullText.split('\n')) {
        await handleParsedLine(line);
      }
    }

    return deliveredCount;
  } finally {
    cleanup();
  }
}

function nodeIdFromUrl(url) {
  return url;
}

/**
 * Stream multi-speed TTS batch across local + remote SearchEdgeTTS nodes, automatically
 * spilling any missing/failed speeds onto the next healthy node in the pool.
 */
export async function executeTtsBatchViaRouter({
  text,
  language = 'da',
  speeds = [1, 0.7, 0.5],
  voice = '',
  servers = [],
  apiKey = '',
  coordinator = defaultTtsCoordinator,
  synthesizeLocalBatch,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TTS_BATCH_TIMEOUT_MS,
  onVariant,
  signal,
  onLog
}) {
  const remoteServers = parseTtsServers(servers);
  const missing = new Set(speeds);
  if (missing.size === 0) return [];

  let orderedNodes = ['local', ...remoteServers];
  try {
    const selection = await coordinator.select({ servers: remoteServers });
    if (Array.isArray(selection?.nodes) && selection.nodes.length > 0) {
      orderedNodes = selection.nodes;
    }
  } catch {
    // Coordinator failure falls back cleanly to static local + remote order.
  }

  for (const nodeId of orderedNodes) {
    if (missing.size === 0 || signal?.aborted) break;
    if (nodeId === 'local' && typeof synthesizeLocalBatch !== 'function') continue;

    let delivered = 0;
    try {
      if (nodeId === 'local') {
        const requested = [...missing];
        await synthesizeLocalBatch(requested, async (variant) => {
          if (!missing.has(variant.speed)) return;
          missing.delete(variant.speed);
          delivered += 1;
          await onVariant({ ...variant, node: 'local' });
        });
      } else {
        delivered = await consumeRemoteBatchStream({
          nodeUrl: nodeId,
          text,
          language,
          speeds: [...missing],
          voice,
          apiKey,
          fetchImpl,
          timeoutMs,
          signal,
          missing,
          onVariant
        });
      }

      if (delivered > 0) {
        await coordinator.report({ nodeId, ok: true }).catch(() => {});
        onLog?.('tts_router_batch_node', { node: nodeId, delivered, remaining: missing.size });
      } else {
        await coordinator
          .report({ nodeId, ok: false, status: 502, error: 'TTS batch produced no speeds' })
          .catch(() => {});
        onLog?.('tts_router_failover', { node: nodeId, status: 502, error: 'No speeds produced' });
      }
    } catch (error) {
      const status = Number(error?.status) || (/HTTP\s+(403|429)/.test(String(error?.message || '')) ? 429 : 502);
      const message = error instanceof Error ? error.message : String(error);
      await coordinator.report({ nodeId, ok: false, status, error: message }).catch(() => {});
      onLog?.('tts_router_failover', { node: nodeId, status, error: message });
    }
  }

  return [...missing];
}

let lastTtsPrewarmAt = 0;

export function prewarmTtsServers(
  serverUrls,
  { apiKey = '', fetchImpl = fetch, force = false } = {}
) {
  const urls = parseTtsServers(serverUrls);
  if (urls.length === 0) return Promise.resolve();
  const now = Date.now();
  if (!force && now - lastTtsPrewarmAt < TTS_PREWARM_INTERVAL_MS) return Promise.resolve();
  lastTtsPrewarmAt = now;

  const headers = buildAuthHeaders(apiKey);
  return Promise.allSettled(
    urls.map((url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      return fetchImpl(`${url}/ping`, { method: 'GET', headers, signal: controller.signal })
        .catch(() => {})
        .finally(() => clearTimeout(timer));
    })
  );
}
