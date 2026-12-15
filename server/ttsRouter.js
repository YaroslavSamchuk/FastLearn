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

export const DEFAULT_TTS_ENDPOINT_WINDOW_MS = 15_000;
export const DEFAULT_TTS_ENDPOINT_MAX_REQUESTS = 3;
export const DEFAULT_TTS_ENDPOINT_MAX_WAIT_MS = 16_000;

export const DEFAULT_TTS_USER_WINDOW_MS = 10_000;
export const DEFAULT_TTS_USER_MAX_REQUESTS = 4;

export class TtsSupersededError extends Error {
  constructor(message = 'TTS request replaced by a newer request') {
    super(message);
    this.name = 'TtsSupersededError';
    this.status = 409;
    this.superseded = true;
  }
}

export class TtsRateLimitError extends Error {
  constructor(message = 'Edge TTS endpoints are temporarily rate-limited', retryAfterMs = 1000) {
    super(message);
    this.name = 'TtsRateLimitError';
    this.status = 429;
    this.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
  }
}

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

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function waitWithAbort(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError(signal));

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function pruneTimestamps(timestamps, cutoff) {
  while (timestamps.length > 0 && timestamps[0] <= cutoff) {
    timestamps.shift();
  }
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
    lastUsedAt: 0,
    requestTimestamps: []
  };
}

function createUserRecord() {
  return {
    timestamps: [],
    ticketSeq: 0,
    queuedTicketId: 0,
    lastSeenAt: 0,
    waiter: null
  };
}

/**
 * Stateful multi-node Edge TTS router coordinating the local Worker/server node plus
 * any configured remote SearchEdgeTTS instances with strict per-request rotation,
 * 3 req/15s per-endpoint window enforcement, and 4 req/10s per-user single-slot latest-wins queueing.
 */
export class TtsRouterState {
  constructor({
    servers = [],
    cooldownMs = DEFAULT_TTS_COOLDOWN_MS,
    rateLimitCooldownMs = DEFAULT_TTS_RATE_LIMIT_COOLDOWN_MS,
    maxCooldownMs = DEFAULT_TTS_MAX_COOLDOWN_MS,
    endpointWindowMs = DEFAULT_TTS_ENDPOINT_WINDOW_MS,
    endpointMaxRequests = DEFAULT_TTS_ENDPOINT_MAX_REQUESTS,
    userWindowMs = DEFAULT_TTS_USER_WINDOW_MS,
    userMaxRequests = DEFAULT_TTS_USER_MAX_REQUESTS
  } = {}) {
    this.cooldownMs = cooldownMs;
    this.rateLimitCooldownMs = rateLimitCooldownMs;
    this.maxCooldownMs = maxCooldownMs;
    this.endpointWindowMs = endpointWindowMs;
    this.endpointMaxRequests = endpointMaxRequests;
    this.userWindowMs = userWindowMs;
    this.userMaxRequests = userMaxRequests;
    this.nodeIds = ['local'];
    this.nodes = new Map([['local', createNodeRecord('local')]]);
    this.users = new Map();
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

  pruneEndpointWindows(now = Date.now()) {
    const cutoff = now - this.endpointWindowMs;
    for (const rec of this.nodes.values()) {
      pruneTimestamps(rec.requestTimestamps, cutoff);
    }
  }

  computeNodeWaitMs(rec, now) {
    const cooldownWait = rec.cooldownUntil > now ? rec.cooldownUntil - now : 0;
    const windowWait =
      rec.requestTimestamps.length >= this.endpointMaxRequests && rec.requestTimestamps.length > 0
        ? Math.max(1, rec.requestTimestamps[0] + this.endpointWindowMs - now)
        : 0;
    return Math.max(cooldownWait, windowWait);
  }

  /**
   * Picks the next available endpoint strictly rotating around `nodeIds` while enforcing
   * both cooldown backoff and the per-endpoint sliding window (`3 req / 15s`).
   */
  acquireNextNode({ excludeIds = [], includeLocal = true } = {}, now = Date.now()) {
    this.pruneEndpointWindows(now);
    const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : []);
    if (!includeLocal) excluded.add('local');

    const count = this.nodeIds.length;
    for (let offset = 0; offset < count; offset += 1) {
      const idx = (this.cursor + offset) % count;
      const id = this.nodeIds[idx];
      if (excluded.has(id)) continue;
      const rec = this.nodes.get(id);
      if (!rec) continue;
      if (now < rec.cooldownUntil) continue;
      if (rec.requestTimestamps.length >= this.endpointMaxRequests) continue;

      this.cursor = (idx + 1) % Math.max(1, count);
      rec.requestTimestamps.push(now);
      rec.totalRequests += 1;
      rec.lastUsedAt = now;
      return {
        nodeId: rec.id,
        waitMs: 0,
        remainingQuota: Math.max(0, this.endpointMaxRequests - rec.requestTimestamps.length)
      };
    }

    let minWaitMs = null;
    for (const id of this.nodeIds) {
      if (excluded.has(id)) continue;
      const rec = this.nodes.get(id);
      if (!rec) continue;
      const wait = this.computeNodeWaitMs(rec, now);
      if (wait > 0 && (minWaitMs === null || wait < minWaitMs)) {
        minWaitMs = wait;
      }
    }

    return {
      nodeId: null,
      waitMs: minWaitMs ?? 0,
      remainingQuota: 0
    };
  }

  selectOrderedNodes(now = Date.now()) {
    this.pruneEndpointWindows(now);
    const count = this.nodeIds.length;
    const ready = [];
    const rateLimited = [];
    const cooling = [];

    for (let offset = 0; offset < count; offset += 1) {
      const idx = (this.cursor + offset) % count;
      const rec = this.nodes.get(this.nodeIds[idx]);
      if (!rec) continue;
      if (now < rec.cooldownUntil) {
        cooling.push({ rec, idx });
      } else if (rec.requestTimestamps.length >= this.endpointMaxRequests) {
        rateLimited.push({ rec, idx });
      } else {
        ready.push({ rec, idx });
      }
    }

    rateLimited.sort(
      (a, b) =>
        (a.rec.requestTimestamps[0] ?? 0) - (b.rec.requestTimestamps[0] ?? 0)
    );
    cooling.sort((a, b) => a.rec.cooldownUntil - b.rec.cooldownUntil);

    const orderedEntries = [...ready, ...rateLimited, ...cooling];
    if (ready.length > 0) {
      this.cursor = (ready[0].idx + 1) % Math.max(1, count);
    } else if (orderedEntries.length > 0) {
      this.cursor = (orderedEntries[0].idx + 1) % Math.max(1, count);
    }

    return {
      nodes: orderedEntries.map((entry) => entry.rec.id)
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
    this.pruneEndpointWindows(now);
    return this.nodeIds.map((id) => {
      const rec = this.nodes.get(id);
      if (!rec) return { id, status: 'unknown' };
      const cooldownRemainingMs = Math.max(0, rec.cooldownUntil - now);
      const windowRequests = rec.requestTimestamps.length;
      const isRateLimited = cooldownRemainingMs === 0 && windowRequests >= this.endpointMaxRequests;
      return {
        id: rec.id,
        status: cooldownRemainingMs > 0 ? 'cooldown' : isRateLimited ? 'rate_limited' : 'ready',
        cooldownRemainingMs,
        windowRequests,
        windowLimit: this.endpointMaxRequests,
        consecutiveErrors: rec.consecutiveErrors,
        totalRequests: rec.totalRequests,
        totalSuccesses: rec.totalSuccesses,
        totalErrors: rec.totalErrors,
        lastError: rec.lastError || null
      };
    });
  }

  getOrCreateUser(userId, now = Date.now()) {
    const key = typeof userId === 'string' && userId.trim() ? userId.trim() : 'anonymous';
    if (this.users.size > 500) {
      const staleCutoff = now - Math.max(60_000, this.userWindowMs * 4);
      for (const [k, existing] of this.users.entries()) {
        if (k !== key && existing.lastSeenAt < staleCutoff && !existing.queuedTicketId && !existing.waiter) {
          this.users.delete(k);
        }
      }
    }
    let rec = this.users.get(key);
    if (!rec) {
      rec = createUserRecord();
      this.users.set(key, rec);
    }
    rec.lastSeenAt = now;
    pruneTimestamps(rec.timestamps, now - this.userWindowMs);
    return rec;
  }

  /**
   * Checks a user's 4 req/10s quota. When full, puts the request into a 1-slot queue
   * replacing any previously queued ticket (latest-wins) so accidental selections drop cleanly.
   */
  enterUserQueue({ userId = 'anonymous' } = {}, now = Date.now()) {
    const rec = this.getOrCreateUser(userId, now);

    if (rec.waiter) {
      const prevWaiter = rec.waiter;
      rec.waiter = null;
      prevWaiter.resolve({ status: 'superseded' });
    }

    if (rec.timestamps.length < this.userMaxRequests) {
      rec.queuedTicketId = 0;
      rec.ticketSeq += 1;
      rec.timestamps.push(now);
      return {
        status: 'ready',
        ticketId: rec.ticketSeq,
        waitMs: 0,
        remaining: Math.max(0, this.userMaxRequests - rec.timestamps.length)
      };
    }

    rec.ticketSeq += 1;
    const ticketId = rec.ticketSeq;
    rec.queuedTicketId = ticketId;
    const oldestTs = rec.timestamps[0] ?? now;
    const waitMs = Math.max(15, oldestTs + this.userWindowMs - now);

    return {
      status: 'queued',
      ticketId,
      waitMs,
      remaining: 0
    };
  }

  claimUserQueue({ userId = 'anonymous', ticketId } = {}, now = Date.now()) {
    const rec = this.getOrCreateUser(userId, now);
    if (!ticketId || rec.queuedTicketId !== ticketId) {
      return { status: 'superseded', ticketId: Number(ticketId) || 0, waitMs: 0, remaining: 0 };
    }

    if (rec.timestamps.length < this.userMaxRequests) {
      rec.queuedTicketId = 0;
      rec.timestamps.push(now);
      return {
        status: 'ready',
        ticketId,
        waitMs: 0,
        remaining: Math.max(0, this.userMaxRequests - rec.timestamps.length)
      };
    }

    const oldestTs = rec.timestamps[0] ?? now;
    return {
      status: 'queued',
      ticketId,
      waitMs: Math.max(15, oldestTs + this.userWindowMs - now),
      remaining: 0
    };
  }

  cancelUserQueue({ userId = 'anonymous', ticketId } = {}) {
    const key = typeof userId === 'string' && userId.trim() ? userId.trim() : 'anonymous';
    const rec = this.users.get(key);
    if (!rec) return { ok: true };
    if (!ticketId || rec.queuedTicketId === ticketId) {
      rec.queuedTicketId = 0;
    }
    if (rec.waiter && (!ticketId || rec.waiter.ticketId === ticketId)) {
      const waiter = rec.waiter;
      rec.waiter = null;
      waiter.resolve({ status: 'superseded' });
    }
    return { ok: true };
  }

  async waitUserQueue({ userId = 'anonymous', ticketId } = {}) {
    while (true) {
      const claim = this.claimUserQueue({ userId, ticketId }, Date.now());
      if (claim.status === 'ready' || claim.status === 'superseded') {
        return claim;
      }

      const key = typeof userId === 'string' && userId.trim() ? userId.trim() : 'anonymous';
      const rec = this.users.get(key);
      if (!rec || rec.queuedTicketId !== ticketId) {
        return { status: 'superseded', ticketId, waitMs: 0, remaining: 0 };
      }

      const event = await new Promise((resolve) => {
        if (rec.waiter) {
          const prev = rec.waiter;
          rec.waiter = null;
          prev.resolve({ status: 'superseded' });
        }

        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (rec.waiter?.ticketId === ticketId) {
            rec.waiter = null;
          }
          resolve(outcome);
        };

        const timer = setTimeout(() => finish({ status: 'timer' }), claim.waitMs + 5);
        rec.waiter = {
          ticketId,
          resolve: finish
        };
      });

      if (event.status === 'superseded') {
        return { status: 'superseded', ticketId, waitMs: 0, remaining: 0 };
      }
    }
  }

  userSnapshot(userId = 'anonymous', now = Date.now()) {
    const rec = this.getOrCreateUser(userId, now);
    return {
      windowRequests: rec.timestamps.length,
      windowLimit: this.userMaxRequests,
      hasQueuedRequest: rec.queuedTicketId > 0,
      queuedTicketId: rec.queuedTicketId
    };
  }
}

export function createInMemoryTtsCoordinator(state = new TtsRouterState()) {
  return {
    async acquire(payload = {}) {
      if (Array.isArray(payload.servers)) state.syncServers(payload.servers);
      return state.acquireNextNode(
        { excludeIds: payload.excludeIds, includeLocal: payload.includeLocal },
        payload.now ?? Date.now()
      );
    },
    async select({ servers = [] } = {}) {
      if (Array.isArray(servers)) state.syncServers(servers);
      return state.selectOrderedNodes();
    },
    async report(outcome) {
      state.reportOutcome(outcome);
    },
    async enterUser(payload = {}) {
      return state.enterUserQueue(payload, payload.now ?? Date.now());
    },
    async claimUser(payload = {}) {
      return state.claimUserQueue(payload, payload.now ?? Date.now());
    },
    async waitUser(payload = {}) {
      return state.waitUserQueue(payload);
    },
    async cancelUser(payload = {}) {
      return state.cancelUserQueue(payload);
    }
  };
}

const defaultProcessTtsState = new TtsRouterState();
export const defaultTtsCoordinator = createInMemoryTtsCoordinator(defaultProcessTtsState);

/**
 * Enforces the per-user 4 req/10s limit and single-slot latest-wins queue.
 * Resolves when the request can execute, or throws TtsSupersededError if a newer request replaced it.
 */
export async function acquireUserTtsSlot({
  userId = 'anonymous',
  coordinator = defaultTtsCoordinator,
  signal
} = {}) {
  if (signal?.aborted) throw createAbortError(signal);
  if (typeof coordinator?.enterUser !== 'function') {
    return { status: 'ready', queued: false, ticketId: 0 };
  }

  const entered = await coordinator.enterUser({ userId });
  if (entered.status === 'ready') {
    return { status: 'ready', queued: false, ticketId: entered.ticketId };
  }

  const ticketId = entered.ticketId;
  const onAbort = () => {
    if (typeof coordinator.cancelUser === 'function') {
      void Promise.resolve(coordinator.cancelUser({ userId, ticketId })).catch(() => {});
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (typeof coordinator.waitUser === 'function') {
      let rejectAbort;
      const abortPromise = new Promise((_, reject) => {
        if (signal?.aborted) {
          reject(createAbortError(signal));
          return;
        }
        rejectAbort = () => reject(createAbortError(signal));
        signal?.addEventListener('abort', rejectAbort, { once: true });
      });

      try {
        const result = await Promise.race([
          coordinator.waitUser({ userId, ticketId, waitMs: entered.waitMs }),
          abortPromise
        ]);
        if (result?.status === 'superseded') {
          throw new TtsSupersededError();
        }
        return { status: 'ready', queued: true, ticketId };
      } finally {
        if (rejectAbort) {
          signal?.removeEventListener('abort', rejectAbort);
        }
      }
    }

    let currentWaitMs = entered.waitMs;
    while (true) {
      await waitWithAbort(currentWaitMs, signal);
      if (typeof coordinator.claimUser !== 'function') {
        return { status: 'ready', queued: true, ticketId };
      }
      const claimed = await coordinator.claimUser({ userId, ticketId });
      if (claimed.status === 'superseded') {
        throw new TtsSupersededError();
      }
      if (claimed.status === 'ready') {
        return { status: 'ready', queued: true, ticketId };
      }
      currentWaitMs = Math.max(15, claimed.waitMs || 50);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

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

async function pickNextEndpoint({
  coordinator,
  remoteServers,
  attempted,
  includeLocal,
  maxEndpointWaitMs,
  signal,
  onLog
}) {
  if (typeof coordinator?.acquire === 'function') {
    let waited = false;
    while (!signal?.aborted) {
      const pick = await coordinator.acquire({
        servers: remoteServers,
        excludeIds: [...attempted],
        includeLocal
      });
      if (pick?.nodeId) return pick.nodeId;

      if (!waited && attempted.size === 0 && pick?.waitMs > 0 && pick.waitMs <= maxEndpointWaitMs) {
        waited = true;
        onLog?.('tts_router_endpoint_wait', { waitMs: pick.waitMs });
        await waitWithAbort(pick.waitMs + 15, signal);
        continue;
      }

      if (attempted.size === 0 && pick?.waitMs > 0) {
        throw new TtsRateLimitError(
          'All Edge TTS endpoints reached their 15s rate limit',
          pick.waitMs
        );
      }
      return null;
    }
    return null;
  }

  // Fallback for minimal mock coordinators implementing only `.select()`
  let orderedNodes = includeLocal ? ['local', ...remoteServers] : [...remoteServers];
  try {
    const selection = await coordinator.select({ servers: remoteServers });
    if (Array.isArray(selection?.nodes) && selection.nodes.length > 0) {
      orderedNodes = selection.nodes;
    }
  } catch {
    // Coordinator failure falls back to static order.
  }
  for (const id of orderedNodes) {
    if (!attempted.has(id) && (includeLocal || id !== 'local')) return id;
  }
  return null;
}

/**
 * Synthesize single-speed speech across local + configured remote SearchEdgeTTS nodes,
 * strictly rotating across endpoints per request, enforcing 3 req/15s per endpoint,
 * and failing over across healthy nodes.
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
  maxEndpointWaitMs = DEFAULT_TTS_ENDPOINT_MAX_WAIT_MS,
  signal,
  onLog
}) {
  const remoteServers = parseTtsServers(servers);
  const includeLocal = typeof synthesizeLocal === 'function';
  const attempted = new Set();
  let lastError = null;

  while (!signal?.aborted) {
    let nodeId = null;
    try {
      nodeId = await pickNextEndpoint({
        coordinator,
        remoteServers,
        attempted,
        includeLocal,
        maxEndpointWaitMs,
        signal,
        onLog
      });
    } catch (rateError) {
      lastError = rateError;
      break;
    }

    if (!nodeId) break;
    attempted.add(nodeId);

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
      const status =
        Number(error?.status) || (/HTTP\s+(403|429)/.test(String(error?.message || '')) ? 429 : 502);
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
 * Stream multi-speed TTS batch across local + remote SearchEdgeTTS nodes, strictly rotating
 * per-request and enforcing 3 req/15s per endpoint while spilling missing speeds onto the next node.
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
  maxEndpointWaitMs = DEFAULT_TTS_ENDPOINT_MAX_WAIT_MS,
  onVariant,
  signal,
  onLog
}) {
  const remoteServers = parseTtsServers(servers);
  const missing = new Set(speeds);
  if (missing.size === 0) return [];

  const includeLocal = typeof synthesizeLocalBatch === 'function';
  const attempted = new Set();

  while (missing.size > 0 && !signal?.aborted) {
    let nodeId = null;
    try {
      nodeId = await pickNextEndpoint({
        coordinator,
        remoteServers,
        attempted,
        includeLocal,
        maxEndpointWaitMs,
        signal,
        onLog
      });
    } catch {
      break;
    }

    if (!nodeId) break;
    attempted.add(nodeId);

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
      const status =
        Number(error?.status) || (/HTTP\s+(403|429)/.test(String(error?.message || '')) ? 429 : 502);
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
