// language: TypeScript, file: worker/index.ts, target: Cloudflare Workers
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, type Document, type Filter, type UpdateFilter } from 'mongodb';
import {
  lookupWordFallbackFromDictionaries,
  resolveWordListPronunciation
} from '../server/ipa.js';
import {
  applyMemoryTool as applyMemoryMutation,
  type MemoryToolEvent
} from '../server/memory.js';
import {
  ALL_TOOL_DECLARATIONS,
  DEFAULT_GEMINI_MODEL_LIST,
  MAX_FACTS_PER_SCOPE,
  THINKING_MODES,
  buildPrimingAcknowledgement,
  buildSystemPrompt,
  getFastModelCandidates,
  getFastThinkingConfig,
  getMaxOutputTokensForThinkingMode,
  getModelRoundTimeoutMs,
  getQuotaUsedInWindow,
  getThinkingConfig,
  lockLatestUserMessage,
  normalizeServerQuota,
  normalizeThinkingMode,
  selectChatModelsForUsage,
  type ThinkingMode
} from '../server/modelConfig.js';
import {
  getOpenAIProviderTargets,
  runOpenAIChatCompletion,
  runOpenAITextCompletion
} from '../server/openaiCompat.js';
import {
  MAX_CHAT_HISTORY_MESSAGES,
  appendRecoveredSearchEvidenceToTurns,
  buildChatContextTurns,
  buildStableChatAnchorBlock,
  buildVolatileTurnContext,
  compactActiveContentsToolHistory,
  compactMessagesSources,
  extractSearchDigest,
  sanitizeAttachmentMeta,
  sanitizeAttachmentPayloads,
  sanitizeChatMemory,
  sanitizeCreatedAt,
  sanitizeMessageSources,
  sanitizeTimeZone,
  stripEchoedTimestampPrefix,
  type ChatAttachmentPayload,
  type ChatContextMemory,
  type CompactSource
} from '../server/historyCompactor.js';
import {
  FILE_TOOL_NAMES,
  buildChatFileCatalogBlock,
  executeChatFileTool,
  sanitizeChatFileEntries,
  type ChatFileVaultEntry,
  type IssuedFileRefEvent
} from '../server/fileVault.js';
import { fingerprintApiKey, selectStickyKeyOrder, uploadGeminiFile } from '../server/geminiFiles.js';
import { distillChatTurnMemory } from '../server/memoryDistiller.js';
import {
  SEARCH_TOOL_NAMES,
  SearchRouterState,
  createTurnSearchBudget,
  executeSearchBatch,
  parseSearchServers,
  prefetchMessageUrls,
  prewarmSearchServers,
  type SearchCoordinator,
  type SearchJob,
  type SearchRelease,
  type SearchReservation
} from '../server/searchRouter.js';
import {
  DEFAULT_PLAYBACK_SPEEDS,
  DEFAULT_VOICES,
  isValidVoice,
  normalizePlaybackSpeeds,
  normalizeVoices,
  resolveVoice
} from '../server/ttsConfig.js';
import {
  DEFAULT_TTS_SERVERS,
  TtsRateLimitError,
  TtsRouterState,
  TtsSupersededError,
  acquireUserTtsSlot,
  executeTtsBatchViaRouter,
  executeTtsSingleViaRouter,
  parseTtsServers,
  prewarmTtsServers,
  type TtsAcquireResult,
  type TtsCoordinator,
  type TtsUserQueueResult
} from '../server/ttsRouter.js';
import { synthesizeEdgeSpeech, synthesizeEdgeSpeechBatch } from './edgeTts';

export interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  MONGO: DurableObjectNamespace;
  MONGODB_URI: string;
  DB_NAME?: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GEMINI_API_KEYS?: string;
  GEMINI_MODELS?: string;
  GROQ_API_KEYS?: string;
  GROQ_MODELS?: string;
  CEREBRAS_API_KEYS?: string;
  CEREBRAS_MODELS?: string;
  OPENROUTER_API_KEYS?: string;
  OPENROUTER_MODELS?: string;
  NVIDIA_API_KEYS?: string;
  NVIDIA_MODELS?: string;
  MISTRAL_API_KEYS?: string;
  MISTRAL_MODELS?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_KEYS?: string;
  CLOUDFLARE_AI_MODELS?: string;
  OPENAI_COMPAT_BASE_URL?: string;
  OPENAI_COMPAT_API_KEYS?: string;
  OPENAI_COMPAT_MODELS?: string;
  APP_ORIGIN?: string;
  SEARXNG_URLS?: string;
  SEARXNG_API_KEY?: string;
  EDGE_TTS_URLS?: string;
  EDGE_TTS_API_KEY?: string;
}

type MongoCommand =
  | { operation: 'findOne'; collection: string; filter: Record<string, unknown> }
  | { operation: 'findOneAndDelete'; collection: string; filter: Record<string, unknown> }
  | { operation: 'insertOne'; collection: string; document: Record<string, unknown> }
  | {
      operation: 'updateOne';
      collection: string;
      filter: Record<string, unknown>;
      update: Record<string, unknown>;
      upsert?: boolean;
    }
  | { operation: 'deleteOne'; collection: string; filter: Record<string, unknown> };

function mongoFilter(filter: Record<string, unknown>): Filter<Document> {
  const normalized = { ...filter };
  const expiresAt = normalized.expiresAt;
  if (expiresAt && typeof expiresAt === 'object') {
    const operators = { ...(expiresAt as Record<string, unknown>) };
    if (typeof operators.$gt === 'number') operators.$gt = new Date(operators.$gt);
    normalized.expiresAt = operators;
  }
  return normalized as Filter<Document>;
}

function mongoDocument(document: Record<string, unknown>): Document {
  const normalized = { ...document };
  if (typeof normalized.expiresAt === 'number') normalized.expiresAt = new Date(normalized.expiresAt);
  return normalized;
}

export class MongoDatabase extends DurableObject<Env> {
  private clientPromise?: Promise<MongoClient>;
  private searchState = new SearchRouterState();
  private ttsState = new TtsRouterState();

  private async getDatabase() {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const client = new MongoClient(this.env.MONGODB_URI, {
          maxPoolSize: 5,
          minPoolSize: 0,
          serverSelectionTimeoutMS: 8000,
          maxIdleTimeMS: 60_000
        });
        await client.connect();
        const db = client.db(this.env.DB_NAME || 'fastlearn');
        await Promise.all([
          db.collection('users').createIndex({ googleSub: 1 }, { unique: true }),
          db.collection('sessions').createIndex({ tokenHash: 1 }, { unique: true }),
          db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
          db.collection('oauth_states').createIndex({ state: 1 }, { unique: true }),
          db.collection('oauth_states').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
          db.collection('workspaces').createIndex({ ownerId: 1 }, { unique: true })
        ]);
        return client;
      })().catch((error: unknown) => {
        this.clientPromise = undefined;
        throw error;
      });
    }
    return (await this.clientPromise).db(this.env.DB_NAME || 'fastlearn');
  }

  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    if (request.method === 'POST' && pathname === '/router/reserve') {
      const payload = await request.json() as {
        servers: string[];
        jobs: SearchJob[];
        statsByUrl: Record<string, unknown>;
      };
      return Response.json(this.searchState.reserveBatch(payload));
    }

    if (request.method === 'POST' && pathname === '/router/release') {
      const payload = await request.json() as { releases: SearchRelease[] };
      this.searchState.releaseBatch(payload.releases || []);
      return Response.json({ ok: true });
    }

    if (request.method === 'GET' && pathname === '/router/snapshot') {
      return Response.json({ servers: this.searchState.snapshot() });
    }

    if (request.method === 'POST' && pathname === '/tts-router/acquire') {
      const payload = await request.json() as {
        servers?: string[];
        excludeIds?: string[];
        includeLocal?: boolean;
      };
      this.ttsState.syncServers(payload.servers || []);
      return Response.json(
        this.ttsState.acquireNextNode({
          excludeIds: payload.excludeIds,
          includeLocal: payload.includeLocal
        })
      );
    }

    if (request.method === 'POST' && pathname === '/tts-router/select') {
      const payload = await request.json() as { servers?: string[] };
      this.ttsState.syncServers(payload.servers || []);
      return Response.json(this.ttsState.selectOrderedNodes());
    }

    if (request.method === 'POST' && pathname === '/tts-router/report') {
      const payload = await request.json() as { nodeId: string; ok: boolean; status?: number; error?: string };
      this.ttsState.reportOutcome(payload);
      return Response.json({ ok: true });
    }

    if (request.method === 'POST' && pathname === '/tts-router/user-enter') {
      const payload = await request.json() as { userId?: string };
      return Response.json(this.ttsState.enterUserQueue(payload));
    }

    if (request.method === 'POST' && pathname === '/tts-router/user-claim') {
      const payload = await request.json() as { userId?: string; ticketId?: number };
      return Response.json(this.ttsState.claimUserQueue(payload));
    }

    if (request.method === 'POST' && pathname === '/tts-router/user-wait') {
      const payload = await request.json() as { userId?: string; ticketId?: number };
      return Response.json(await this.ttsState.waitUserQueue(payload));
    }

    if (request.method === 'POST' && pathname === '/tts-router/user-cancel') {
      const payload = await request.json() as { userId?: string; ticketId?: number };
      return Response.json(this.ttsState.cancelUserQueue(payload));
    }

    if (request.method === 'GET' && pathname === '/tts-router/snapshot') {
      return Response.json({ nodes: this.ttsState.snapshot() });
    }

    if (request.method !== 'POST' || pathname !== '/execute') {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }

    try {
      const command = await request.json() as MongoCommand;
      const allowedCollections = new Set(['users', 'sessions', 'oauth_states', 'workspaces']);
      if (!allowedCollections.has(command.collection)) {
        return Response.json({ error: 'Unsupported collection' }, { status: 400 });
      }

      const db = await this.getDatabase();
      const collection = db.collection<Document>(command.collection);
      let result: unknown;

      switch (command.operation) {
        case 'findOne':
          result = await collection.findOne(mongoFilter(command.filter));
          break;
        case 'findOneAndDelete':
          result = await collection.findOneAndDelete(mongoFilter(command.filter));
          break;
        case 'insertOne':
          result = await collection.insertOne(mongoDocument(command.document));
          break;
        case 'updateOne':
          result = await collection.updateOne(
            mongoFilter(command.filter),
            command.update as UpdateFilter<Document>,
            { upsert: command.upsert ?? false }
          );
          break;
        case 'deleteOne':
          result = await collection.deleteOne(command.filter as Filter<Document>);
          break;
        default:
          return Response.json({ error: 'Unsupported operation' }, { status: 400 });
      }

      return Response.json({ result });
    } catch (error) {
      console.error('[mongo] operation failed', error);
      // Reset cached MongoClient promise so dropped/stale Atlas sockets reconnect cleanly.
      const brokenClient = this.clientPromise;
      this.clientPromise = undefined;
      if (brokenClient) {
        brokenClient.then((client) => client.close().catch(() => {})).catch(() => {});
      }
      return Response.json({ error: 'Database operation failed' }, { status: 500 });
    }
  }
}

const DEFAULT_MODELS = [...DEFAULT_GEMINI_MODEL_LIST];

const MAX_MESSAGES = MAX_CHAT_HISTORY_MESSAGES;
const MAX_MESSAGE_CHARS = 6_000;
const MAX_TOTAL_CHARS = 120_000;
const MAX_BODY_CHARS = 160_000;
const MAX_CHAT_BODY_CHARS = 16_000_000;
const MAX_MEMORY_ITEMS = MAX_FACTS_PER_SCOPE;
const MAX_MEMORY_CHARS = 220;
const MAX_TTS_CHARS = 1_200;
const TTS_CHUNK_CHARS = 360;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'x-fastlearn-model, x-fastlearn-tts-source, x-fastlearn-tts-superseded'
};

interface ClientMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
  sources?: CompactSource[];
  attachments?: ChatAttachmentPayload[];
}

interface UserMemories {
  global: string[];
  da: string[];
  en: string[];
}

interface ErrorPayload {
  error?: { message?: string };
  message?: string;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

function requestId(): string {
  try {
    return crypto.randomUUID().slice(0, 8);
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
}

function logEvent(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extra
    }
  });
}

const AUTH_ORIGINS = new Set([
  'https://fastlearn.pages.dev',
  'https://fastlearn.samchukyaroslav.workers.dev',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
  'http://localhost:8788',
  'http://127.0.0.1:8788'
]);
const SESSION_COOKIE = 'fastlearn_session';
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

async function mongoCommand<T>(env: Env, command: MongoCommand): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const stub = env.MONGO.get(env.MONGO.idFromName('fastlearn-mongo'));
      const response = await stub.fetch('https://mongo.internal/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command)
      });
      if (!response.ok) {
        if (attempt === 0 && response.status >= 500) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        throw new HttpError(503, 'MongoDB is unavailable');
      }
      const payload = (await response.json()) as { result: T };
      return payload.result;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError || 'unknown error');
  throw new HttpError(503, `Database temporarily unavailable (${reason.slice(0, 120)})`);
}

function createDurableSearchCoordinator(env: Env): SearchCoordinator {
  const stub = env.MONGO.get(env.MONGO.idFromName('fastlearn-search-router'));
  return {
    async reserve(payload) {
      const response = await stub.fetch('https://search-router.internal/router/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'Search router coordinator failed');
      return response.json() as Promise<{ assignments: SearchReservation[] }>;
    },
    async release(payload) {
      await stub.fetch('https://search-router.internal/router/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(() => {});
    }
  };
}

function createDurableTtsCoordinator(env: Env): TtsCoordinator {
  const stub = env.MONGO.get(env.MONGO.idFromName('fastlearn-tts-router'));
  return {
    async acquire(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/acquire', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'TTS router coordinator failed');
      return response.json() as Promise<TtsAcquireResult>;
    },
    async select(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'TTS router coordinator failed');
      return response.json() as Promise<{ nodes: string[] }>;
    },
    async report(outcome) {
      await stub.fetch('https://tts-router.internal/tts-router/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(outcome)
      }).catch(() => {});
    },
    async enterUser(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/user-enter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'TTS user queue coordinator failed');
      return response.json() as Promise<TtsUserQueueResult>;
    },
    async claimUser(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/user-claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'TTS user queue coordinator failed');
      return response.json() as Promise<TtsUserQueueResult>;
    },
    async waitUser(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/user-wait', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new HttpError(503, 'TTS user queue coordinator failed');
      return response.json() as Promise<TtsUserQueueResult>;
    },
    async cancelUser(payload) {
      const response = await stub.fetch('https://tts-router.internal/tts-router/user-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(() => null);
      return response?.ok ? (response.json() as Promise<{ ok: boolean }>) : { ok: false };
    }
  };
}

function getAllowedOrigin(request: Request): string {
  const forwardedOrigin = request.headers.get('x-fastlearn-origin');
  const requestOrigin = new URL(request.url).origin;
  const origin = forwardedOrigin && AUTH_ORIGINS.has(forwardedOrigin) ? forwardedOrigin : requestOrigin;
  if (!AUTH_ORIGINS.has(origin)) throw new HttpError(403, 'Unrecognized application origin');
  return origin;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function oauthCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function cookieValue(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return null;
  const part = cookieHeader.split(';').map((item) => item.trim()).find((item) => item.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

function sessionCookie(token: string, origin: string, clear = false): string {
  const secure = origin.startsWith('https://') ? '; Secure' : '';
  const maxAge = clear ? 0 : SESSION_LIFETIME_MS / 1000;
  const value = clear ? '' : encodeURIComponent(token);
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

interface StoredUser {
  googleSub: string;
  name: string;
  email: string;
  avatar: string;
}

interface Workspace {
  ownerId: string;
  theme: 'dark' | 'light';
  currentLanguage: 'da' | 'en';
  voices?: Record<'da' | 'en', string>;
  playbackSpeeds?: Record<'da' | 'en', [number, number, number]>;
  chats: unknown[];
  messages: Record<string, unknown[]>;
  memories: UserMemories;
  quota: { remaining: number; limit: number; resetAt: string };
  activeChatId: Record<'da' | 'en', string | null>;
}

const SESSION_CACHE_TTL_MS = 60_000;
const SESSION_CACHE_LIMIT = 200;
const sessionCache = new Map<string, { user: StoredUser; expiresAt: number }>();
const pendingSessionLookups = new Map<string, Promise<StoredUser | null>>();

function rememberSession(tokenHash: string, user: StoredUser, sessionExpiresAt: number): void {
  const cacheUntil = Math.min(Date.now() + SESSION_CACHE_TTL_MS, sessionExpiresAt);
  if (cacheUntil <= Date.now()) return;
  sessionCache.set(tokenHash, { user, expiresAt: cacheUntil });
  while (sessionCache.size > SESSION_CACHE_LIMIT) {
    const oldestKey = sessionCache.keys().next().value;
    if (!oldestKey) break;
    sessionCache.delete(oldestKey);
  }
}

async function getAuthenticatedUser(request: Request, env: Env): Promise<StoredUser | null> {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;

  const tokenHash = await hashToken(token);
  const cached = sessionCache.get(tokenHash);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.user;
    sessionCache.delete(tokenHash);
  }

  const inFlight = pendingSessionLookups.get(tokenHash);
  if (inFlight) return inFlight;

  const lookup = (async () => {
    const session = await mongoCommand<{ googleSub: string; expiresAt: number } | null>(env, {
      operation: 'findOne',
      collection: 'sessions',
      filter: { tokenHash, expiresAt: { $gt: Date.now() } }
    });
    if (!session) return null;

    const user = await mongoCommand<StoredUser | null>(env, {
      operation: 'findOne',
      collection: 'users',
      filter: { googleSub: session.googleSub }
    });
    if (user) {
      const expiresAtMs = typeof session.expiresAt === 'number'
        ? session.expiresAt
        : Date.parse(String(session.expiresAt));
      rememberSession(
        tokenHash,
        user,
        Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + SESSION_CACHE_TTL_MS
      );
    }
    return user;
  })().finally(() => {
    if (pendingSessionLookups.get(tokenHash) === lookup) {
      pendingSessionLookups.delete(tokenHash);
    }
  });

  pendingSessionLookups.set(tokenHash, lookup);
  return lookup;
}

async function requireAuthenticatedUser(request: Request, env: Env): Promise<StoredUser> {
  const user = await getAuthenticatedUser(request, env);
  if (!user) throw new HttpError(401, 'Sign in required');
  return user;
}

function emptyWorkspace(ownerId: string): Workspace {
  const initialQuota = normalizeServerQuota(null);
  return {
    ownerId,
    theme: 'dark',
    currentLanguage: 'da',
    voices: { ...DEFAULT_VOICES },
    playbackSpeeds: {
      da: [...DEFAULT_PLAYBACK_SPEEDS.da],
      en: [...DEFAULT_PLAYBACK_SPEEDS.en]
    },
    chats: [],
    messages: {},
    memories: {
      global: ['Рідна мова — українська.', 'Цінує короткі, природні відповіді без повчань і зайвих слів.'],
      da: ['Вивчає розмовну данську для повсякденного спілкування.'],
      en: ['Практикує природну англійську для роботи та подорожей.']
    },
    quota: {
      remaining: initialQuota.remaining,
      limit: initialQuota.limit,
      resetAt: initialQuota.resetAt
    },
    activeChatId: { da: null, en: null }
  };
}

async function getWorkspace(env: Env, ownerId: string): Promise<Workspace> {
  let workspace = await mongoCommand<Workspace | null>(env, {
    operation: 'findOne',
    collection: 'workspaces',
    filter: { ownerId }
  });
  if (workspace) {
    const normalizedQuota = normalizeServerQuota(workspace.quota);
    const cleanQuota = {
      remaining: normalizedQuota.remaining,
      limit: normalizedQuota.limit,
      resetAt: normalizedQuota.resetAt
    };
    if (normalizedQuota.reset) {
      await mongoCommand(env, {
        operation: 'updateOne',
        collection: 'workspaces',
        filter: { ownerId },
        update: { $set: { quota: cleanQuota, updatedAt: Date.now() } }
      }).catch(() => {});
    }
    return { ...workspace, quota: cleanQuota };
  }

  const initial = emptyWorkspace(ownerId);
  await mongoCommand(env, {
    operation: 'updateOne',
    collection: 'workspaces',
    filter: { ownerId },
    update: { $setOnInsert: { ...initial, updatedAt: Date.now() } },
    upsert: true
  });
  workspace = await mongoCommand<Workspace | null>(env, {
    operation: 'findOne',
    collection: 'workspaces',
    filter: { ownerId }
  });
  if (!workspace) throw new HttpError(503, 'Could not load account workspace');
  return workspace;
}

function getKeys(env: Env): string[] {
  return (env.GEMINI_API_KEYS ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

function getModels(env: Env): string[] {
  const custom = (env.GEMINI_MODELS ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  return custom.length > 0 ? custom : DEFAULT_MODELS;
}

function rotate<T>(items: T[]): T[] {
  if (items.length < 2) return items.slice();
  const start = Math.floor(Math.random() * items.length);
  return [...items.slice(start), ...items.slice(0, start)];
}

async function readJsonBody(request: Request, maxChars = MAX_BODY_CHARS): Promise<unknown> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, 'Expected an application/json request body');
  }

  const raw = await request.text();
  if (raw.length > maxChars) {
    throw new HttpError(413, 'Request body is too large');
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

function cleanString(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxChars);
}

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => cleanString(item, MAX_MEMORY_CHARS))
    .filter(Boolean)
    .slice(0, MAX_MEMORY_ITEMS);
}

function parseMemories(value: unknown): UserMemories {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    global: cleanStringList(raw.global),
    da: cleanStringList(raw.da),
    en: cleanStringList(raw.en)
  };
}

function parseMessages(value: unknown): ClientMessage[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'messages must be an array');

  const cleaned: ClientMessage[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const role = record.role === 'assistant' ? 'assistant' : record.role === 'user' ? 'user' : null;
    const content = cleanString(record.content, MAX_MESSAGE_CHARS);
    const attachments = role === 'user' ? sanitizeAttachmentPayloads(record.attachments) : [];
    if (!role || (!content && attachments.length === 0)) continue;
    const createdAt = sanitizeCreatedAt(record.createdAt);
    const sources = role === 'assistant' ? sanitizeMessageSources(record.sources) : [];
    cleaned.push({
      role,
      content,
      ...(createdAt ? { createdAt } : {}),
      ...(sources.length > 0 ? { sources } : {}),
      ...(attachments.length > 0 ? { attachments } : {})
    });
  }

  if (cleaned.length === 0) throw new HttpError(400, 'At least one message is required');
  if (cleaned[cleaned.length - 1]?.role !== 'user') {
    throw new HttpError(400, 'The last message must be from the user');
  }

  const recent = compactMessagesSources(cleaned.slice(-MAX_MESSAGES));
  let total = recent.reduce((sum, message) => sum + message.content.length, 0);
  while (total > MAX_TOTAL_CHARS && recent.length > 1) {
    const removed = recent.shift();
    total -= removed?.content.length ?? 0;
  }
  while (recent.length > 1 && recent[0]?.role === 'assistant') {
    recent.shift();
  }

  return compactMessagesSources(recent);
}

function parseOverflowMessages(value: unknown): Array<{ role: 'user' | 'assistant'; content: string; attachments?: unknown[] }> {
  if (!Array.isArray(value)) return [];
  return value.slice(-24).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const role = record.role === 'assistant' ? 'assistant' : record.role === 'user' ? 'user' : null;
    const content = cleanString(record.content, 800);
    const attachments = role === 'user' ? sanitizeAttachmentMeta(record.attachments) : [];
    if (!role || (!content && attachments.length === 0)) return [];
    return [{ role, content, ...(attachments.length > 0 ? { attachments } : {}) }];
  });
}

function buildContents(
  messages: ClientMessage[],
  language: 'da' | 'en',
  memories: UserMemories,
  timeZone: string,
  chatMemory?: ChatContextMemory | null,
  chatFiles: ChatFileVaultEntry[] = [],
  thinkingMode: ThinkingMode = 'auto'
) {
  const latestMsg = messages[messages.length - 1];
  const prevMsg = messages.length > 1 ? messages[messages.length - 2] : undefined;
  const queryContext = `${prevMsg?.content ?? ''}\n${latestMsg?.content ?? ''}`;
  const stableChatAnchor = buildStableChatAnchorBlock(chatMemory);
  const chatFilesBlock = buildChatFileCatalogBlock(chatFiles, chatMemory?.notes);
  const systemPrompt = buildSystemPrompt(language, memories, true, stableChatAnchor, chatFilesBlock);
  const volatileContext = buildVolatileTurnContext(messages, chatMemory, queryContext);
  const contextTurns = buildChatContextTurns(messages, {
    language,
    timeZone,
    lockLatestMessage: (text: string, msgLang: 'da' | 'en') =>
      lockLatestUserMessage(text, msgLang, thinkingMode),
    maxMessages: MAX_CHAT_HISTORY_MESSAGES,
    volatileContext,
    cacheImmutableHistory: true
  });

  return {
    systemPrompt,
    contextTurns,
    contents: [
      { role: 'user', parts: [{ text: `[System instructions]\n${systemPrompt}` }] },
      {
        role: 'model',
        parts: [{ text: buildPrimingAcknowledgement(language) }]
      },
      ...contextTurns
    ]
  };
}

async function applyMemoryTool(
  env: Env,
  ownerId: string,
  memories: UserMemories,
  name: string,
  args: unknown
): Promise<ReturnType<typeof applyMemoryMutation>> {
  const result = applyMemoryMutation(memories, name, args);
  if (result.event) {
    await mongoCommand(env, {
      operation: 'updateOne',
      collection: 'workspaces',
      filter: { ownerId },
      update: { $set: { memories: result.memories, updatedAt: Date.now() } },
      upsert: true
    });
  }
  return result;
}

function extractReplyText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return '';

  const first = candidates[0] as { content?: { parts?: unknown } };
  const parts = first?.content?.parts;
  if (!Array.isArray(parts)) return '';

  return parts
    .filter((part): part is { text?: unknown; thought?: unknown } => Boolean(part && typeof part === 'object'))
    .filter((part) => part.thought !== true && typeof part.text === 'string')
    .map((part) => (part.text as string).trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

async function readUpstreamError(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as ErrorPayload;
      return parsed.error?.message || parsed.message || text.slice(0, 240);
    } catch {
      return text.slice(0, 240);
    }
  } catch {
    return `HTTP ${response.status}`;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Upstream timeout')), timeoutMs);
  const forwardAbort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', forwardAbort, { once: true });

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', forwardAbort);
  }
}

interface AssistantStatusEvent {
  phase: 'thinking' | 'searching' | 'analyzing' | 'memory';
  tools?: string[];
  sources?: string[];
  count?: number;
}

async function generateReply(
  env: Env,
  messages: ClientMessage[],
  language: 'da' | 'en',
  timeZone: string,
  memories: UserMemories,
  chatMemory: ChatContextMemory,
  overflowMessages: Array<{ role: 'user' | 'assistant'; content: string; attachments?: unknown[] }>,
  chatFiles: ChatFileVaultEntry[],
  pastChats: unknown[],
  activeChatId: string,
  thinkingMode: ThinkingMode,
  signal: AbortSignal,
  id: string,
  ownerId: string,
  usedInWindow: number,
  onMemory: (event: MemoryToolEvent) => void,
  onSearch: (event: { tools: string[] }) => void,
  onSources: (sources: CompactSource[]) => void,
  onStatus: (event: AssistantStatusEvent) => void
): Promise<{
  text: string;
  model: string;
  meta?: Record<string, unknown>;
  afterStream?: () => Promise<Record<string, unknown> | null>;
}> {
  const keys = activeChatId ? selectStickyKeyOrder(getKeys(env), activeChatId) : rotate(getKeys(env));
  const openAiTargets = getOpenAIProviderTargets(env as unknown as Record<string, unknown>);
  if (keys.length === 0 && openAiTargets.length === 0) {
    throw new HttpError(
      503,
      'AI is not configured on the server. Add GEMINI_API_KEYS (or GROQ_API_KEYS / OPENROUTER_API_KEYS) as a Worker secret.'
    );
  }

  const hasBinaryAttachments =
    messages.some(
      (msg) =>
        msg.role === 'user' &&
        Array.isArray(msg.attachments) &&
        msg.attachments.some((att) => Boolean(att.dataBase64))
    ) || chatFiles.some((f) => Boolean(f.dataBase64 || f.geminiRefs));
  const hasNonImageBinary =
    messages.some(
      (msg) =>
        msg.role === 'user' &&
        Array.isArray(msg.attachments) &&
        msg.attachments.some((att) => Boolean(att.dataBase64) && !att.mimeType.startsWith('image/'))
    ) ||
    chatFiles.some(
      (f) => Boolean(f.dataBase64 || f.geminiRefs) && !String(f.mimeType || '').startsWith('image/')
    );

  const maxOutputTokens = getMaxOutputTokensForThinkingMode(thinkingMode);
  const models = selectChatModelsForUsage(getModels(env), usedInWindow, {
    hasBinaryAttachments,
    hasNonImageBinary,
    thinkingMode
  });
  logEvent('chat_model_tier', { id, usedInWindow, models, hasBinaryAttachments, thinkingMode });
  const { systemPrompt, contextTurns, contents } = buildContents(
    messages,
    language,
    memories,
    timeZone,
    chatMemory,
    chatFiles,
    thinkingMode
  );
  const latestUserMsg = messages[messages.length - 1];
  const makeAfterStream =
    (
      finalText: string,
      searchResultsForTurn: unknown[],
      winningGeminiKey = '',
      issuedRefs: IssuedFileRefEvent[] = []
    ) =>
    async () => {
      const keyHint = winningGeminiKey ? fingerprintApiKey(winningGeminiKey) : '';
      const uncachedLarge = winningGeminiKey
        ? chatFiles
            .filter(
              (f) => f.dataBase64 && f.dataBase64.length > 350_000 && !f.geminiRefs?.[keyHint]?.uri
            )
            .slice(-2)
        : [];

      const [distilled, ...uploadedRefs] = await Promise.all([
        distillChatTurnMemory({
          userContent: latestUserMsg?.content ?? '',
          attachments: latestUserMsg?.attachments ?? [],
          assistantReply: finalText,
          searchResults: searchResultsForTurn,
          overflowMessages,
          existingMemory: chatMemory,
          geminiKeys: keys,
          geminiModels: models,
          openAiTargets,
          signal
        }).catch(() => null),
        ...uncachedLarge.map(async (f) => {
          const ref = await uploadGeminiFile({
            apiKey: winningGeminiKey,
            mimeType: f.mimeType,
            fileName: f.name,
            dataBase64: f.dataBase64 as string,
            signal
          });
          return ref
            ? {
                attachmentId: f.id,
                keyHint: ref.keyHint,
                uri: ref.uri,
                mimeType: ref.mimeType,
                expiresAt: ref.expiresAt
              }
            : null;
        })
      ]);

      const fileRefs = [...issuedRefs, ...uploadedRefs.filter(Boolean)];
      if (!distilled && fileRefs.length === 0) return null;
      return {
        ...(distilled ? { chatMemory: distilled } : {}),
        ...(fileRefs.length > 0 ? { fileRefs } : {})
      };
    };

  const buildGeminiAttemptContents = (baseTurns: unknown[], apiKey: string): unknown[] => {
    const keyHint = fingerprintApiKey(apiKey);
    if (!keyHint || chatFiles.length === 0) return baseTurns;
    const refsByData = new Map<string, { mimeType: string; fileUri: string }>();
    for (const f of chatFiles) {
      const ref = f.geminiRefs?.[keyHint];
      if (ref?.uri && f.dataBase64) {
        refsByData.set(f.dataBase64, { mimeType: ref.mimeType || f.mimeType, fileUri: ref.uri });
      }
    }
    if (refsByData.size === 0) return baseTurns;
    return baseTurns.map((turn) => {
      if (!turn || typeof turn !== 'object') return turn;
      const t = turn as { role?: string; parts?: Array<Record<string, unknown>> };
      if (t.role !== 'user' || !Array.isArray(t.parts)) return turn;
      let changed = false;
      const nextParts = t.parts.map((part) => {
        const inlineData = part?.inlineData as { data?: string } | undefined;
        const b64 = inlineData?.data;
        const fileData = b64 ? refsByData.get(b64) : undefined;
        if (fileData) {
          changed = true;
          return { fileData };
        }
        return part;
      });
      return changed ? { ...t, parts: nextParts } : turn;
    });
  };
  const searchServers = parseSearchServers(env.SEARXNG_URLS);
  const searchApiKey = (env.SEARXNG_API_KEY ?? '').trim();
  const searchCoordinator = createDurableSearchCoordinator(env);
  const turnBudget = createTurnSearchBudget();
  const deadline = Date.now() + 90_000;
  let lastError = 'No model responded';
  const gatheredSearchResults: unknown[] = [];

  const latestUserContent = messages[messages.length - 1]?.content ?? '';
  const prefetchedUrls = await prefetchMessageUrls(latestUserContent, turnBudget, {
    servers: searchServers,
    apiKey: searchApiKey,
    decisionApiKey: keys[0] || '',
    coordinator: searchCoordinator,
    signal,
    onSearch,
    onStatus
  });
  if (prefetchedUrls.length > 0) {
    gatheredSearchResults.push(...prefetchedUrls);
  }

  if (keys.length > 0) {
    for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
      const model = models[mIdx] as string;
      const hasMoreModels = mIdx < models.length - 1;
      for (let index = 0; index < keys.length; index += 1) {
      if (Date.now() > deadline || signal.aborted) break;

      const started = Date.now();
      const thinkingConfig = getThinkingConfig(model, thinkingMode);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(keys[index] as string)}`;

      try {
        const activeKey = keys[index] as string;
        const baseWithRecovered: unknown[] = gatheredSearchResults.length > 0
          ? appendRecoveredSearchEvidenceToTurns(contents, gatheredSearchResults)
          : [...contents];
        let usedFileUriOptimization = true;
        let activeContents: unknown[] = buildGeminiAttemptContents(baseWithRecovered, activeKey);
        const allSearchResults: unknown[] = [...gatheredSearchResults];
        const issuedFileRefs: IssuedFileRefEvent[] = [];
        let totalThoughtsTokens = 0;
        let totalCachedTokens = 0;
        let modelUnavailable = false;

        for (let round = 0; round < 5; round += 1) {
          if (round === 0) onStatus({ phase: 'thinking' });
          const allowToolsThisRound = round < 4;
          const response = await fetchWithTimeout(
            url,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: activeContents,
                tools: [{ functionDeclarations: ALL_TOOL_DECLARATIONS }],
                toolConfig: {
                  functionCallingConfig: { mode: allowToolsThisRound ? 'AUTO' : 'NONE' }
                },
                generationConfig: {
                  temperature: 0.72,
                  maxOutputTokens,
                  ...(thinkingConfig ? { thinkingConfig } : {})
                }
              })
            },
            getModelRoundTimeoutMs(model, round, hasMoreModels, hasBinaryAttachments, thinkingMode),
            signal
          );

          if (
            !response.ok &&
            (response.status === 400 || response.status === 403 || response.status === 404) &&
            round === 0 &&
            usedFileUriOptimization &&
            activeContents !== baseWithRecovered
          ) {
            usedFileUriOptimization = false;
            activeContents = [...baseWithRecovered];
            round -= 1;
            continue;
          }

          if (!response.ok) {
            lastError = await readUpstreamError(response);
            modelUnavailable = response.status === 503 || response.status === 404 || response.status === 400;
            logEvent('gemini_error', {
              id,
              model,
              key: `#${index + 1}`,
              status: response.status,
              ms: Date.now() - started,
              error: lastError
            });
            break;
          }

          const payload = (await response.json()) as unknown;
          const usageMeta =
            payload && typeof payload === 'object'
              ? (payload as { usageMetadata?: { thoughtsTokenCount?: unknown; cachedContentTokenCount?: unknown } }).usageMetadata
              : null;
          totalThoughtsTokens += Number(usageMeta?.thoughtsTokenCount) || 0;
          totalCachedTokens += Number(usageMeta?.cachedContentTokenCount) || 0;
          const candidates = payload && typeof payload === 'object'
            ? (payload as { candidates?: unknown }).candidates
            : null;
          const parts = Array.isArray(candidates) && candidates[0] && typeof candidates[0] === 'object'
            ? (candidates[0] as { content?: { parts?: unknown } }).content?.parts
            : null;
          const functionCallParts = Array.isArray(parts)
            ? parts.filter((part): part is { functionCall: { name?: unknown; args?: unknown } } =>
                Boolean(part && typeof part === 'object' && 'functionCall' in part)
              )
            : [];

          if (allowToolsThisRound && functionCallParts.length > 0) {
            const resultsByIndex: unknown[] = new Array(functionCallParts.length);
            const searchEntries: Array<{ index: number; call: { name: string; args: unknown } }> = [];
            const fileEntries: Array<{ index: number; name: string; args: unknown }> = [];
            const memoryEntries: Array<{ index: number; name: string; args: unknown }> = [];
            const recalledMediaParts: unknown[] = [];

            for (let i = 0; i < functionCallParts.length; i += 1) {
              const call = functionCallParts[i]?.functionCall;
              if (typeof call?.name !== 'string') {
                lastError = 'The model returned an invalid tool action';
                resultsByIndex[i] = { error: 'Invalid tool call name' };
                continue;
              }
              if (SEARCH_TOOL_NAMES.has(call.name)) {
                searchEntries.push({ index: i, call: { name: call.name, args: call.args } });
              } else if (FILE_TOOL_NAMES.has(call.name)) {
                fileEntries.push({ index: i, name: call.name, args: call.args });
              } else {
                memoryEntries.push({ index: i, name: call.name, args: call.args });
              }
            }

            if (searchEntries.length > 0) {
              const tools = searchEntries.map((entry) => entry.call.name);
              const sources = Array.from(
                new Set(
                  searchEntries
                    .filter((entry) => entry.call.name === 'media_search')
                    .flatMap((entry) => {
                      const rawArgs = entry.call.args as { sources?: unknown } | null;
                      return String(rawArgs?.sources ?? '').split(',');
                    })
                    .map((s) => s.trim().toLowerCase())
                    .filter((s) => s && s !== 'all')
                )
              );
              onSearch({ tools });
              onStatus({ phase: 'searching', tools, sources, count: tools.length });
              const batchStarted = Date.now();
              const batchResults = await executeSearchBatch(
                searchEntries.map((entry) => entry.call),
                turnBudget,
                {
                  servers: searchServers,
                  apiKey: searchApiKey,
                  decisionApiKey: keys[index] || keys[0] || '',
                  coordinator: searchCoordinator,
                  signal
                }
              );
              for (let j = 0; j < searchEntries.length; j += 1) {
                const targetIndex = searchEntries[j]?.index;
                if (typeof targetIndex === 'number') {
                  resultsByIndex[targetIndex] = batchResults[j];
                }
              }
              allSearchResults.push(...batchResults);
              gatheredSearchResults.push(...batchResults);
              logEvent('gemini_search_batch', {
                id,
                model,
                tools,
                webUsed: turnBudget.webUsed,
                mediaUsed: turnBudget.mediaUsed,
                ms: Date.now() - batchStarted
              });
            }

            for (const entry of fileEntries) {
              try {
                const outcome = await executeChatFileTool({
                  name: entry.name,
                  args: (entry.args && typeof entry.args === 'object' ? entry.args : {}) as Record<string, unknown>,
                  chatFiles,
                  pastChats,
                  chatMemoryNotes: chatMemory.notes,
                  activeChatId,
                  language,
                  geminiApiKey: activeKey,
                  geminiKeys: keys,
                  env: env as unknown as Record<string, unknown>,
                  signal
                });
                resultsByIndex[entry.index] = outcome.result;
                if (Array.isArray(outcome.recalledMediaParts)) {
                  recalledMediaParts.push(...outcome.recalledMediaParts);
                }
                if (outcome.newFileRef) {
                  issuedFileRefs.push(outcome.newFileRef);
                }
              } catch (toolErr) {
                resultsByIndex[entry.index] = {
                  ok: false,
                  error: toolErr instanceof Error ? toolErr.message : String(toolErr)
                };
              }
            }

            for (const entry of memoryEntries) {
              const operation = await applyMemoryTool(env, ownerId, memories, entry.name, entry.args);
              memories = operation.memories;
              if (operation.event) onMemory(operation.event);
              logEvent('gemini_memory_tool', {
                id,
                model,
                action: entry.name,
                scope: operation.event?.scope,
                ms: Date.now() - started
              });
              resultsByIndex[entry.index] = operation.result;
            }

            if (searchEntries.length > 0) {
              onStatus({
                phase: 'analyzing',
                tools: searchEntries.map((entry) => entry.call.name),
                count: searchEntries.length
              });
            } else if (fileEntries.length > 0) {
              onStatus({
                phase: 'analyzing',
                tools: fileEntries.map((entry) => entry.name),
                count: fileEntries.length
              });
            } else if (memoryEntries.length > 0) {
              onStatus({ phase: 'memory' });
            }

            const responseParts = functionCallParts.flatMap((part, i) => {
              const name = part.functionCall?.name;
              if (typeof name !== 'string') return [];
              return [{
                functionResponse: {
                  name,
                  response: { result: resultsByIndex[i] ?? { ok: true } }
                }
              }];
            });

            if (responseParts.length === 0) break;

            activeContents = compactActiveContentsToolHistory([
              ...activeContents,
              { role: 'model', parts },
              { role: 'user', parts: [...responseParts, ...recalledMediaParts] }
            ]);
            continue;
          }

          const text = stripEchoedTimestampPrefix(extractReplyText(payload)).trim();
          if (!text) {
            lastError = round > 0
              ? 'The model returned no response after tool execution'
              : 'The model returned an empty reply';
            logEvent('gemini_empty', { id, model, key: `#${index + 1}`, ms: Date.now() - started });
            break;
          }

          const digest = extractSearchDigest(allSearchResults);
          if (digest.length > 0) onSources(digest);
          logEvent('gemini_ok', {
            id,
            model,
            key: `#${index + 1}`,
            ms: Date.now() - started,
            chars: text.length
          });
          return {
            text,
            model,
            meta: {
              workerVersion: '2026.12.14-v2',
              model,
              thinkingMode,
              thinkingConfig,
              thoughtsTokens: totalThoughtsTokens,
              cachedTokens: totalCachedTokens,
              stickyKeyHint: fingerprintApiKey(activeKey)
            },
            afterStream: makeAfterStream(text, allSearchResults, activeKey, issuedFileRefs)
          };
        }
        if (modelUnavailable) break;
        continue;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error instanceof Error ? error.message : String(error);
        const isTimeout = error instanceof Error && (error.name === 'AbortError' || /timeout/i.test(error.message));
        logEvent('gemini_exception', {
          id,
          model,
          key: `#${index + 1}`,
          ms: Date.now() - started,
          error: lastError
        });
        if (isTimeout) break;
      }
    }

      if (Date.now() > deadline || signal.aborted) break;
    }
  }

  if (openAiTargets.length > 0 && Date.now() < deadline && !signal.aborted) {
    const fallbackTurns = gatheredSearchResults.length > 0
      ? appendRecoveredSearchEvidenceToTurns(contextTurns, gatheredSearchResults)
      : contextTurns;
    const fallback = await runOpenAIChatCompletion({
      targets: openAiTargets,
      systemPrompt,
      contextTurns: fallbackTurns,
      toolDeclarations: ALL_TOOL_DECLARATIONS,
      enableTools: true,
      thinkingMode,
      activeChatId,
      searchConfig: {
        servers: searchServers,
        apiKey: searchApiKey,
        coordinator: searchCoordinator
      },
      turnBudget,
      priorSearchResults: gatheredSearchResults,
      decisionApiKey: keys[0] || '',
      deadline,
      signal,
      onMemoryTool: async (name, args) => {
        const operation = await applyMemoryTool(env, ownerId, memories, name, args);
        memories = operation.memories;
        if (operation.event) onMemory(operation.event);
        return operation.result;
      },
      onFileTool: (name, args) =>
        executeChatFileTool({
          name,
          args,
          chatFiles,
          pastChats,
          chatMemoryNotes: chatMemory.notes,
          activeChatId,
          language,
          geminiKeys: keys,
          env: env as unknown as Record<string, unknown>,
          signal
        }),
      onSearch,
      onSources,
      onStatus,
      onLog: (event, data) => logEvent(event, { id, ...data })
    });
    if (fallback.ok) {
      const cleanFallback = stripEchoedTimestampPrefix(fallback.text).trim() || fallback.text;
      return {
        text: cleanFallback,
        model: fallback.model,
        meta: {
          workerVersion: '2026.12.14-v2',
          model: fallback.model,
          thinkingMode,
          cachedTokens: fallback.cachedTokens ?? 0
        },
        afterStream: makeAfterStream(cleanFallback, gatheredSearchResults)
      };
    } else if (fallback.error) {
      lastError = fallback.error;
    }
  }

  throw new HttpError(502, `AI request failed: ${lastError}`);
}

function tokenize(text: string): string[] {
  const words = text.match(/\S+\s*/g) ?? [text];
  const chunks: string[] = [];
  for (let index = 0; index < words.length; index += 2) {
    chunks.push(words.slice(index, index + 2).join(''));
  }
  return chunks;
}

function sseReply(
  generate: (callbacks: {
    onMemory: (event: MemoryToolEvent) => void;
    onSearch: (event: { tools: string[] }) => void;
    onSources: (sources: CompactSource[]) => void;
    onStatus: (event: AssistantStatusEvent) => void;
  }) => Promise<{
    text: string;
    model: string;
    meta?: Record<string, unknown>;
    afterStream?: () => Promise<Record<string, unknown> | null>;
  }>,
  signal: AbortSignal
): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: unknown) => {
        if (cancelled || signal.aborted) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      };
      const ping = () => {
        if (cancelled || signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        } catch {
          // ignore closed stream
        }
      };

      // Flush initial comment immediately so mobile browsers & carrier proxies do not buffer an empty stream.
      ping();
      keepalive = setInterval(ping, 4_000);

      try {
        const reply = await generate({
          onMemory: (event) => send({ memory: event }),
          onSearch: (event) => send({ search: event }),
          onSources: (sources) => {
            if (sources.length > 0) send({ sources });
          },
          onStatus: (status) => send({ status })
        });
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = undefined;
        }
        if (reply.meta) {
          send({ meta: reply.meta });
        }
        for (const token of tokenize(reply.text)) {
          if (signal.aborted || cancelled) break;
          send({ token });
          await new Promise((resolve) => setTimeout(resolve, 8));
        }
        if (!cancelled && !signal.aborted && reply.afterStream) {
          const extra = await reply.afterStream().catch(() => null);
          if (extra) send(extra);
        }
        if (!cancelled && !signal.aborted) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
      } catch (error) {
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = undefined;
        }
        if (!signal.aborted && !cancelled) {
          logEvent('chat_stream_error', {
            error: error instanceof Error ? error.message : String(error)
          });
          send({ error: error instanceof Error ? error.message : 'Chat request failed' });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
      } finally {
        if (keepalive) {
          clearInterval(keepalive);
          keepalive = undefined;
        }
        try {
          controller.close();
        } catch {
          // The client may have disconnected already.
        }
      }
    },
    cancel() {
      cancelled = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = undefined;
      }
    }
  });

  return new Response(stream, {
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform'
    }
  });
}

const GOOGLE_TRANSLATE_TIMEOUT_MS = 1_500;
const GOOGLE_TRANSLATE_COOLDOWN_MS = 120_000;
let googleTranslateCooldownUntil = 0;

function isSameNormalizedText(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

async function translateWithGoogle(
  text: string,
  sourceLang: string,
  targetLang: string
): Promise<{ translation: string; failure?: string }> {
  if (Date.now() < googleTranslateCooldownUntil) {
    return { translation: '', failure: 'Google Translate in cooldown' };
  }

  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.searchParams.set('client', 'gtx');
  url.searchParams.set('sl', sourceLang);
  url.searchParams.set('tl', targetLang);
  url.searchParams.set('dt', 't');
  url.searchParams.set('q', text);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GOOGLE_TRANSLATE_TIMEOUT_MS);

  try {
    const response = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      },
      signal: controller.signal
    });

    if (response.status === 429 || response.status === 403) {
      googleTranslateCooldownUntil = Date.now() + GOOGLE_TRANSLATE_COOLDOWN_MS;
      return { translation: '', failure: `Google Translate returned HTTP ${response.status}` };
    }
    if (!response.ok) {
      return { translation: '', failure: `Google Translate returned HTTP ${response.status}` };
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('json') && !contentType.includes('javascript')) {
      return { translation: '', failure: 'Google Translate returned a non-JSON payload' };
    }

    const data = (await response.json()) as unknown;
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      return { translation: '', failure: 'Google Translate returned an unexpected format' };
    }

    const translation = (data[0] as unknown[])
      .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
      .join('')
      .trim();

    if (!translation || isSameNormalizedText(translation, text)) {
      return { translation: '', failure: 'Google Translate returned no translation' };
    }
    return { translation };
  } catch (error) {
    const reason = error instanceof Error && error.name === 'AbortError'
      ? 'request timed out'
      : error instanceof Error
        ? error.message
        : 'unknown error';
    return { translation: '', failure: `Google Translate: ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithGemini(
  text: string,
  sourceLang: string,
  targetLang: string,
  env: Env
): Promise<{ translation: string; failures: string[] }> {
  const keys = rotate(getKeys(env)).slice(0, 2);
  if (keys.length === 0) {
    return { translation: '', failures: ['GEMINI_API_KEYS is not configured on the Worker'] };
  }

  const models = getFastModelCandidates(getModels(env), 4);
  const languageNames: Record<string, string> = {
    da: 'Danish',
    en: 'English',
    uk: 'Ukrainian'
  };
  const prompt = `Translate this ${languageNames[sourceLang] ?? sourceLang} text into ${languageNames[targetLang] ?? targetLang}. Preserve its meaning and punctuation. Return only the translation, with no explanation or quotes.\n\n${JSON.stringify(text)}`;
  const failures: string[] = [];

  for (const model of models) {
    const thinkingConfig = getFastThinkingConfig(model);
    for (const key of keys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_500);
      let response: Response;
      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                maxOutputTokens: 120,
                temperature: 0.1,
                ...(thinkingConfig ? { thinkingConfig } : {})
              }
            })
          }
        );
      } catch (error) {
        const reason = error instanceof Error && error.name === 'AbortError'
          ? 'request timed out'
          : 'network request failed';
        failures.push(`Gemini (${model}) ${reason}`);
        logEvent('translation_provider_failed', { provider: 'Gemini', model, reason });
        break;
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        failures.push(`Gemini (${model}) returned HTTP ${response.status}`);
        logEvent('translation_provider_failed', {
          provider: 'Gemini',
          model,
          status: response.status
        });
        if (response.status === 503 || response.status === 404 || response.status === 400) break;
        continue;
      }

      try {
        const data = await response.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        const translation = parts
          .filter((part) => !part.thought && typeof part.text === 'string')
          .map((part) => part.text ?? '')
          .join('')
          .trim();
        if (translation) return { translation, failures };
        failures.push(`Gemini (${model}) returned an empty translation`);
      } catch {
        failures.push(`Gemini (${model}) returned invalid JSON`);
      }
    }
  }

  return { translation: '', failures };
}

function buildTranslationCacheRequest(sourceLang: string, targetLang: string, text: string): Request {
  const normalized = text.trim().toLowerCase();
  return new Request(
    `https://fastlearn-cache.internal/translate?v=1&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&q=${encodeURIComponent(normalized)}`,
    { method: 'GET' }
  );
}

async function translateText(
  text: string,
  sourceLang: string,
  targetLang: string,
  env: Env,
  id: string,
  ctx?: ExecutionContext
): Promise<string> {
  let edgeCache: Cache | null = null;
  const cacheKey = buildTranslationCacheRequest(sourceLang, targetLang, text);
  try {
    edgeCache = (caches as unknown as { default?: Cache }).default ?? null;
  } catch {
    edgeCache = null;
  }

  if (edgeCache) {
    try {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        const cached = (await hit.text()).trim();
        if (cached) return cached;
      }
    } catch {
      // Cache lookup failed; proceed to upstream providers.
    }
  }

  const failures: string[] = [];
  const google = await translateWithGoogle(text, sourceLang, targetLang);
  let resolved = google.translation;

  if (!resolved) {
    if (google.failure) {
      failures.push(google.failure);
      logEvent('translation_provider_failed', { id, provider: 'Google Translate', reason: google.failure });
    }
    const gemini = await translateWithGemini(text, sourceLang, targetLang, env);
    resolved = gemini.translation;
    if (!resolved) {
      failures.push(...gemini.failures);
      const openAiTargets = getOpenAIProviderTargets(env as unknown as Record<string, unknown>);
      if (openAiTargets.length > 0) {
        const languageNames: Record<string, string> = { da: 'Danish', en: 'English', uk: 'Ukrainian' };
        const prompt = `Translate this ${languageNames[sourceLang] ?? sourceLang} text into ${languageNames[targetLang] ?? targetLang}. Preserve its meaning and punctuation. Return only the translation, with no explanation or quotes.\n\n${JSON.stringify(text)}`;
        const openAi = await runOpenAITextCompletion({
          targets: openAiTargets,
          prompt,
          maxTokens: 120,
          temperature: 0.1,
          timeoutMs: 3_500
        });
        if (openAi.ok && openAi.text) {
          resolved = openAi.text;
        } else {
          failures.push(...openAi.failures);
        }
      }
    }
  }

  if (resolved) {
    if (edgeCache) {
      const cachedResponse = new Response(resolved, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=86400'
        }
      });
      const putPromise = edgeCache.put(cacheKey, cachedResponse).catch(() => {});
      if (ctx) ctx.waitUntil(putPromise);
    }
    return resolved;
  }

  logEvent('translation_failed', { id, providers: failures });
  throw new HttpError(502, `Translation failed: ${failures.join('; ')}`);
}

const IPA_SHARD_CACHE = new Map<string, string>();
const IPA_SHARD_CACHE_LIMIT = 64;

function rememberIpaShard(key: string, text: string): void {
  IPA_SHARD_CACHE.set(key, text);
  if (IPA_SHARD_CACHE.size > IPA_SHARD_CACHE_LIMIT) {
    const oldest = IPA_SHARD_CACHE.keys().next().value;
    if (oldest) IPA_SHARD_CACHE.delete(oldest);
  }
}

async function readAssetIpaShard(
  env: Env,
  requestUrl: string,
  language: 'da' | 'en',
  hash: string
): Promise<string> {
  const cacheKey = `${language}:${hash}`;
  const cached = IPA_SHARD_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const assetUrl = new URL(`/ipa/${language}/${hash}.txt`, requestUrl).toString();
    const response = await env.ASSETS.fetch(new Request(assetUrl));
    if (!response.ok) {
      rememberIpaShard(cacheKey, '');
      return '';
    }
    const text = await response.text();
    rememberIpaShard(cacheKey, text);
    return text;
  } catch {
    return '';
  }
}

async function fetchEdgeCachedWordFallback(
  word: string,
  language: 'da' | 'en',
  ctx?: ExecutionContext
): Promise<string> {
  const edgeCacheUrl = `https://ipa-fallback.fastlearn.internal/v3/${language}/${encodeURIComponent(word)}`;
  let edgeCache: Cache | null = null;
  try {
    edgeCache = (caches as unknown as { default?: Cache }).default ?? null;
  } catch {
    edgeCache = null;
  }

  if (edgeCache) {
    try {
      const hit = await edgeCache.match(edgeCacheUrl);
      if (hit) {
        const value = (await hit.text()).trim();
        if (value) return value;
      }
    } catch {
      // continue to live dictionary lookup
    }
  }

  const value = await lookupWordFallbackFromDictionaries(word, language);

  if (value && edgeCache) {
    const cacheResponse = new Response(value, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=2592000'
      }
    });
    const putPromise = edgeCache.put(edgeCacheUrl, cacheResponse).catch(() => {});
    if (ctx) ctx.waitUntil(putPromise);
  }

  return value;
}

async function resolveIpa(
  text: string,
  language: 'da' | 'en',
  env: Env,
  requestUrl: string,
  ctx?: ExecutionContext
): Promise<string> {
  return resolveWordListPronunciation(text, language, {
    readShard: (lang, hash) => readAssetIpaShard(env, requestUrl, lang, hash),
    fetchFallbackWord: (word, lang) => fetchEdgeCachedWordFallback(word, lang, ctx)
  });
}

function splitTtsText(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  const sentences = text.match(/[^.!?…]+[.!?…]*\s*/g) ?? [text];
  let current = '';

  const pushWords = (value: string) => {
    for (const word of value.split(/\s+/).filter(Boolean)) {
      if (`${current} ${word}`.trim().length <= maxChars) {
        current = `${current} ${word}`.trim();
      } else {
        if (current) chunks.push(current);
        current = word.slice(0, maxChars);
      }
    }
  };

  for (const sentence of sentences) {
    if ((current + sentence).trim().length <= maxChars) {
      current += sentence;
    } else {
      if (current.trim()) chunks.push(current.trim());
      current = '';
      if (sentence.trim().length <= maxChars) {
        current = sentence;
      } else {
        pushWords(sentence);
      }
    }
  }

  if (current.trim()) chunks.push(current.trim());
  return chunks.filter(Boolean);
}

async function synthesizeSpeech(
  text: string,
  language: 'da' | 'en',
  speed: number,
  id: string,
  voice: string
): Promise<{ audio: Uint8Array; source: string; cacheable: boolean }> {
  const clipped = text.length > MAX_TTS_CHARS ? text.slice(0, MAX_TTS_CHARS) : text;
  if (clipped.length !== text.length) {
    logEvent('tts_truncated', { id, original: text.length, used: clipped.length });
  }

  const chunks = splitTtsText(clipped, TTS_CHUNK_CHARS);
  const results = await Promise.all(chunks.map(async (chunk, index) => {
    const started = Date.now();
    try {
      const result = await synthesizeEdgeSpeech(chunk, language, speed, voice);
      logEvent('tts_chunk_ok', {
        id,
        chunk: index + 1,
        of: chunks.length,
        chars: chunk.length,
        source: result.source,
        ms: Date.now() - started
      });
      return result;
    } catch (error) {
      logEvent('tts_chunk_error', {
        id,
        chunk: index + 1,
        of: chunks.length,
        ms: Date.now() - started,
        error: error instanceof Error ? error.message : String(error)
      });
      throw new HttpError(502, 'Speech synthesis is unavailable right now');
    }
  }));

  const total = results.reduce((sum, result) => sum + result.audio.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  let allCacheable = true;
  for (const result of results) {
    merged.set(result.audio, offset);
    offset += result.audio.byteLength;
    if (result.source.startsWith('bing-http')) allCacheable = false;
  }

  const source = results.every((result) => result.source === results[0]?.source)
    ? (results[0]?.source ?? 'edge')
    : (allCacheable ? 'edge' : 'bing-http');
  logEvent('tts_ok', { id, chunks: chunks.length, bytes: total, language, speed, voice, source });
  return { audio: merged, source, cacheable: allCacheable };
}

async function handleChat(request: Request, env: Env, id: string, user: StoredUser): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/chat');
  const body = (await readJsonBody(request, MAX_CHAT_BODY_CHARS)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Request body must be an object');

  const language = body.language === 'en' ? 'en' : 'da';
  const timeZone = sanitizeTimeZone(body.timeZone);
  const messages = parseMessages(body.messages);
  const chatMemory = sanitizeChatMemory(body.chatMemory);
  const overflowMessages = parseOverflowMessages(body.overflowMessages);
  const chatFiles = sanitizeChatFileEntries(body.chatFiles);
  const activeChatId = typeof body.activeChatId === 'string' ? body.activeChatId.trim().slice(0, 80) : '';
  const thinkingMode = normalizeThinkingMode(body.thinkingMode);
  const workspace = await getWorkspace(env, user.googleSub);
  const pastChats = Array.isArray(workspace.chats) ? workspace.chats : [];
  const quota = normalizeServerQuota(workspace.quota);
  if (quota.remaining <= 0) {
    throw new HttpError(429, 'Добовий ліміт повідомлень вичерпано');
  }
  const usedInWindow = getQuotaUsedInWindow(quota);
  const memories = parseMemories(workspace.memories);

  return sseReply(
    async ({ onMemory, onSearch, onSources, onStatus }) => {
      const reply = await generateReply(
        env,
        messages,
        language,
        timeZone,
        memories,
        chatMemory,
        overflowMessages,
        chatFiles,
        pastChats,
        activeChatId,
        thinkingMode,
        request.signal,
        id,
        workspace.ownerId,
        usedInWindow,
        onMemory,
        onSearch,
        onSources,
        onStatus
      );
      const nextQuota = {
        remaining: Math.max(0, quota.remaining - 1),
        limit: quota.limit,
        resetAt: quota.resetAt
      };
      await mongoCommand(env, {
        operation: 'updateOne',
        collection: 'workspaces',
        filter: { ownerId: user.googleSub },
        update: { $set: { quota: nextQuota, updatedAt: Date.now() } },
        upsert: true
      }).catch(() => {});
      return reply;
    },
    request.signal
  );
}

async function handleTranslation(
  request: Request,
  env: Env,
  id: string,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/translate');
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be an object');
  }

  const text = cleanString(body.text, 500);
  if (!text) throw new HttpError(400, 'text is required');
  if (body.lang !== 'da' && body.lang !== 'en') throw new HttpError(400, 'lang must be "da" or "en"');
  const userLang = typeof body.userLang === 'string' && /^[a-z]{2}$/.test(body.userLang)
    ? body.userLang
    : 'uk';
  const translation = await translateText(text, body.lang, userLang, env, id, ctx);
  return json({ original: text, translation, sourceLang: body.lang, userLang });
}

async function handlePronunciation(
  request: Request,
  env: Env,
  id: string,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/ipa');
  const body = await readJsonBody(request) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be an object');
  }

  const text = cleanString(body.text, 500);
  if (!text) throw new HttpError(400, 'text is required');
  if (body.lang !== 'da' && body.lang !== 'en') throw new HttpError(400, 'lang must be "da" or "en"');
  const started = Date.now();
  const ipa = await resolveIpa(text, body.lang, env, request.url, ctx);
  logEvent('pronunciation_ok', {
    id,
    language: body.lang,
    chars: text.length,
    ms: Date.now() - started,
    hasIpa: Boolean(ipa)
  });
  return json({ ipa, sourceLang: body.lang });
}

async function handleTranscribe(
  request: Request,
  env: Env,
  id: string,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/transcribe');
  const body = (await readJsonBody(request)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Request body must be an object');

  const text = cleanString(body.text, 500);
  if (!text) throw new HttpError(400, 'text is required');
  if (body.lang !== 'da' && body.lang !== 'en') throw new HttpError(400, 'lang must be "da" or "en"');

  const language = body.lang;
  const userLang =
    typeof body.userLang === 'string' && /^[a-z]{2}$/.test(body.userLang) ? body.userLang : 'uk';

  const started = Date.now();
  const [translation, ipa] = await Promise.all([
    translateText(text, language, userLang, env, id, ctx),
    resolveIpa(text, language, env, request.url, ctx).catch((error: unknown) => {
      logEvent('ipa_lookup_failed', {
        id,
        error: error instanceof Error ? error.message : String(error)
      });
      return '';
    })
  ]);

  if (!translation) throw new HttpError(502, 'Translation service returned an empty result');

  logEvent('transcribe_ok', {
    id,
    language,
    userLang,
    chars: text.length,
    ms: Date.now() - started,
    hasIpa: Boolean(ipa)
  });

  return json({
    original: text,
    translation,
    ipa,
    sourceLang: language,
    userLang
  });
}

function buildTtsCacheRequest(
  language: 'da' | 'en',
  voice: string,
  speed: number,
  text: string
): Request {
  return new Request(
    `https://fastlearn-cache.internal/tts?v=3&lang=${language}&voice=${encodeURIComponent(voice)}&speed=${speed}&text=${encodeURIComponent(text)}`,
    { method: 'GET' }
  );
}

async function readCachedTts(cacheKey: Request, id: string, language: 'da' | 'en', voice: string, chars: number): Promise<Response | null> {
  try {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      logEvent('tts_cache_hit', { id, language, voice, chars });
      return cached;
    }
  } catch {
    // Edge cache is an optimization only.
  }
  return null;
}

function buildAudioResponse(audio: Uint8Array, source = 'edge', cacheable = true): Response {
  return new Response(audio, {
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audio.byteLength),
      'Cache-Control': cacheable ? 'public, max-age=86400' : 'no-store',
      'x-fastlearn-tts-source': source
    }
  });
}

function writeCachedTts(cacheKey: Request, audio: Uint8Array, source: string, ctx?: ExecutionContext): void {
  const promise = (async () => {
    try {
      await caches.default.put(cacheKey, buildAudioResponse(audio, source, true));
    } catch {
      // Ignore cache write failures.
    }
  })();
  if (ctx) ctx.waitUntil(promise);
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function handleTts(
  request: Request,
  url: URL,
  env: Env,
  id: string,
  user: StoredUser,
  ctx?: ExecutionContext
): Promise<Response> {
  const text = cleanString(url.searchParams.get('text'), MAX_TTS_CHARS);
  if (!text) throw new HttpError(400, 'text is required');

  const language = url.searchParams.get('lang') === 'en' ? 'en' : 'da';
  const rawSpeed = Number.parseFloat(url.searchParams.get('speed') ?? '1');
  const speed = Number.isFinite(rawSpeed) ? Math.max(0.4, Math.min(1.5, rawSpeed)) : 1;
  const requestedVoice = url.searchParams.get('voice');
  if (requestedVoice && !isValidVoice(language, requestedVoice)) {
    throw new HttpError(400, 'Unknown voice for this language');
  }
  const voice = resolveVoice(language, requestedVoice);
  const cacheKey = buildTtsCacheRequest(language, voice, speed, text);

  const cached = await readCachedTts(cacheKey, id, language, voice, text.length);
  if (cached) return cached;

  const ttsServers = parseTtsServers(env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
  const ttsApiKey = (env.EDGE_TTS_API_KEY ?? env.SEARXNG_API_KEY ?? '').trim();
  const coordinator = createDurableTtsCoordinator(env);

  try {
    await acquireUserTtsSlot({
      userId: user.googleSub,
      coordinator,
      signal: request.signal
    });
  } catch (error) {
    if (error instanceof TtsSupersededError) {
      logEvent('tts_user_superseded', { id, user: user.googleSub });
      return json(
        { error: error.message, superseded: true },
        409,
        { 'x-fastlearn-tts-superseded': '1' }
      );
    }
    if (request.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return json({ error: 'TTS request aborted' }, 499);
    }
    throw error;
  }

  try {
    const result = await executeTtsSingleViaRouter({
      text,
      language,
      speed,
      voice,
      servers: ttsServers,
      apiKey: ttsApiKey,
      coordinator,
      signal: request.signal,
      synthesizeLocal: () => synthesizeSpeech(text, language, speed, id, voice),
      onLog: (event, data) => logEvent(event, { id, ...data })
    });
    const response = buildAudioResponse(result.audio, result.source, result.cacheable);
    if (result.cacheable) writeCachedTts(cacheKey, result.audio, result.source, ctx);
    return response;
  } catch (error) {
    if (error instanceof TtsRateLimitError) {
      return json(
        { error: error.message, retryAfterMs: error.retryAfterMs },
        429,
        { 'Retry-After': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) }
      );
    }
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'Speech synthesis is unavailable right now');
  }
}

async function handleTtsBatch(
  request: Request,
  env: Env,
  id: string,
  user: StoredUser,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/tts/batch');
  const parsed = await readJsonBody(request);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be an object');
  }

  const raw = parsed as Record<string, unknown>;
  const text = cleanString(raw.text, MAX_TTS_CHARS);
  if (!text) throw new HttpError(400, 'text is required');

  const language = raw.lang === 'en' ? 'en' : 'da';
  const requestedVoice = typeof raw.voice === 'string' && raw.voice.trim() ? raw.voice.trim() : null;
  if (requestedVoice && !isValidVoice(language, requestedVoice)) {
    throw new HttpError(400, 'Unknown voice for this language');
  }
  const voice = resolveVoice(language, requestedVoice);

  const rawSpeeds = Array.isArray(raw.speeds) ? raw.speeds : [1, 0.7, 0.5];
  const speeds = Array.from(
    new Set(
      rawSpeeds
        .map((item) => {
          const parsedSpeed = Number(item);
          return Number.isFinite(parsedSpeed) ? Math.max(0.4, Math.min(1.5, parsedSpeed)) : 1;
        })
        .slice(0, 3)
    )
  );
  if (speeds.length === 0) throw new HttpError(400, 'speeds must not be empty');

  const encoder = new TextEncoder();
  const clipped = text.length > MAX_TTS_CHARS ? text.slice(0, MAX_TTS_CHARS) : text;
  const chunks = splitTtsText(clipped, TTS_CHUNK_CHARS);
  const ttsServers = parseTtsServers(env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
  const ttsApiKey = (env.EDGE_TTS_API_KEY ?? env.SEARXNG_API_KEY ?? '').trim();
  const coordinator = createDurableTtsCoordinator(env);

  const preloadedMatches = await Promise.all(
    speeds.map(async (speed) => {
      const cacheKey = buildTtsCacheRequest(language, voice, speed, clipped);
      const cached = await readCachedTts(cacheKey, id, language, voice, clipped.length);
      return { speed, cached };
    })
  );
  const hasMissingSpeeds = preloadedMatches.some(({ cached }) => !cached);

  if (hasMissingSpeeds) {
    try {
      await acquireUserTtsSlot({
        userId: user.googleSub,
        coordinator,
        signal: request.signal
      });
    } catch (error) {
      if (error instanceof TtsSupersededError) {
        logEvent('tts_batch_user_superseded', { id, user: user.googleSub });
        return json(
          { error: error.message, superseded: true },
          409,
          { 'x-fastlearn-tts-superseded': '1' }
        );
      }
      if (request.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        return json({ error: 'TTS request aborted' }, 499);
      }
      throw error;
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendLine = (payload: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
      };

      try {
        const missingSpeeds: number[] = [];
        for (const { speed, cached } of preloadedMatches) {
          if (cached) {
            const bytes = new Uint8Array(await cached.arrayBuffer());
            sendLine({ speed, audioBase64: encodeBase64(bytes), source: 'cache' });
          } else {
            missingSpeeds.push(speed);
          }
        }

        if (missingSpeeds.length > 0) {
          const failed = await executeTtsBatchViaRouter({
            text: clipped,
            language,
            speeds: missingSpeeds,
            voice,
            servers: ttsServers,
            apiKey: ttsApiKey,
            coordinator,
            signal: request.signal,
            onLog: (event, data) => logEvent(event, { id, ...data }),
            synthesizeLocalBatch: async (requestedSpeeds, emitVariant) => {
              if (chunks.length === 1) {
                return synthesizeEdgeSpeechBatch(
                  chunks[0],
                  language,
                  requestedSpeeds,
                  voice,
                  emitVariant
                );
              }
              const buffersBySpeed = new Map<number, Uint8Array[]>(
                requestedSpeeds.map((sp) => [sp, new Array<Uint8Array>(chunks.length)])
              );
              const sourcesBySpeed = new Map<number, string[]>(
                requestedSpeeds.map((sp) => [sp, new Array<string>(chunks.length)])
              );
              const failedSet = new Set<number>();

              await Promise.all(
                chunks.map(async (chunk, chunkIndex) => {
                  const chunkMissing = await synthesizeEdgeSpeechBatch(
                    chunk,
                    language,
                    requestedSpeeds,
                    voice,
                    (variant) => {
                      const arr = buffersBySpeed.get(variant.speed);
                      if (arr) arr[chunkIndex] = variant.audio;
                      const srcArr = sourcesBySpeed.get(variant.speed);
                      if (srcArr) srcArr[chunkIndex] = variant.source;
                    }
                  );
                  for (const sp of chunkMissing) failedSet.add(sp);
                })
              );

              for (const sp of requestedSpeeds) {
                if (failedSet.has(sp)) continue;
                const parts = buffersBySpeed.get(sp) ?? [];
                const total = parts.reduce((sum, part) => sum + (part?.byteLength ?? 0), 0);
                if (parts.some((part) => !part) || total === 0) continue;
                const merged = new Uint8Array(total);
                let offset = 0;
                for (const part of parts) {
                  merged.set(part, offset);
                  offset += part.byteLength;
                }
                const speedSources = sourcesBySpeed.get(sp) ?? [];
                const source = speedSources.some((src) => src.startsWith('bing-http'))
                  ? 'bing-http'
                  : (speedSources[0] || 'edge');
                await emitVariant({ speed: sp, audio: merged, source, voice });
              }
              return undefined;
            },
            onVariant: async (variant) => {
              sendLine({
                speed: variant.speed,
                audioBase64: encodeBase64(variant.audio),
                source: variant.source
              });
              if (!variant.source.startsWith('bing-http')) {
                writeCachedTts(
                  buildTtsCacheRequest(language, voice, variant.speed, clipped),
                  variant.audio,
                  variant.source,
                  ctx
                );
              }
              logEvent('tts_ok', {
                id,
                chunks: chunks.length,
                bytes: variant.audio.byteLength,
                language,
                speed: variant.speed,
                voice: variant.voice || voice,
                source: variant.source
              });
            }
          });

          for (const speed of failed) {
            sendLine({ speed, error: 'Speech synthesis is unavailable right now' });
          }
        }
      } catch (error) {
        logEvent('tts_batch_error', {
          id,
          error: error instanceof Error ? error.message : String(error)
        });
      } finally {
        controller.close();
      }
    }
  });

  return new Response(stream, {
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function handleTitle(request: Request, env: Env, id: string): Promise<Response> {
  if (request.method !== 'POST') {
    throw new HttpError(405, 'POST required');
  }

  const parsed = await readJsonBody(request);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const raw = parsed as Record<string, unknown>;
  const message = cleanString(raw.message, 500);
  if (!message) throw new HttpError(400, 'message is required');

  const language = raw.language === 'en' ? 'en' : 'da';
  const keys = activeChatId ? selectStickyKeyOrder(getKeys(env), activeChatId) : rotate(getKeys(env));
  const models = getFastModelCandidates(getModels(env), 4);

  const prompt = language === 'da'
    ? `Giv en meget kort og præcis overskrift (2-5 ord, maks 35 tegn) til en samtale, der starter med: "${message.slice(0, 300)}". Svar KUN med selve overskriften uden citationstegn, punktum eller forklaringer.`
    : `Generate a very short, concise title (2-5 words, max 35 characters) for a conversation that starts with: "${message.slice(0, 300)}". Respond ONLY with the title itself, without quotes, periods, or explanations.`;

  for (const model of models) {
    const thinkingConfig = getFastThinkingConfig(model);
    for (const key of keys) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_500);
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const upstream = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              maxOutputTokens: 120,
              temperature: 0.3,
              ...(thinkingConfig ? { thinkingConfig } : {})
            }
          })
        });
        if (!upstream.ok) {
          if (upstream.status === 503 || upstream.status === 404 || upstream.status === 400) break;
          continue;
        }
        const data = await upstream.json();
        const rawText = extractReplyText(data);
        if (rawText) {
          const title = rawText.replace(/["'\n\r#*_]/g, '').trim().slice(0, 45);
          if (title) {
            logEvent('title_ok', { id, model, title });
            return json({ title });
          }
        }
      } catch {
        // try next
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const openAiTargets = getOpenAIProviderTargets(env as unknown as Record<string, unknown>);
  if (openAiTargets.length > 0) {
    const openAiTitle = await runOpenAITextCompletion({
      targets: openAiTargets,
      prompt,
      maxTokens: 60,
      temperature: 0.3,
      timeoutMs: 4_500
    });
    if (openAiTitle.ok && openAiTitle.text) {
      const title = openAiTitle.text.replace(/["'\n\r#*_]/g, '').trim().slice(0, 45);
      if (title) {
        logEvent('title_ok', { id, model: openAiTitle.model, title });
        return json({ title });
      }
    }
  }

  const fallback = message.slice(0, 35).trim();
  const title = fallback.charAt(0).toUpperCase() + fallback.slice(1);
  return json({ title });
}

async function handleGoogleStart(request: Request, env: Env): Promise<Response> {
  const missing = ([
    ['GOOGLE_CLIENT_ID', env.GOOGLE_CLIENT_ID],
    ['GOOGLE_CLIENT_SECRET', env.GOOGLE_CLIENT_SECRET],
    ['MONGODB_URI', env.MONGODB_URI]
  ] as const)
    .filter(([, value]) => typeof value !== 'string' || !value.trim())
    .map(([name]) => name);

  if (missing.length > 0) {
    logEvent('worker_config_missing', { endpoint: '/api/auth/google/start', missing });
    return json({
      error: `Google login cannot start: missing Worker runtime secret(s): ${missing.join(', ')}.`,
      code: 'WORKER_CONFIG_MISSING',
      missing,
      hint: 'Add these under Worker Settings > Variables and secrets for Production (not Builds), then deploy a new Worker version.'
    }, 503);
  }

  const origin = getAllowedOrigin(request);
  const state = randomToken();
  const codeVerifier = randomToken();
  await mongoCommand(env, {
    operation: 'insertOne',
    collection: 'oauth_states',
    document: {
      state,
      origin,
      codeVerifier,
      expiresAt: Date.now() + 10 * 60 * 1000
    }
  });

  const redirectUri = `${origin}/api/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    prompt: 'select_account',
    state,
    code_challenge: await oauthCodeChallenge(codeVerifier),
    code_challenge_method: 'S256'
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, 302);
}

async function handleGoogleCallback(request: Request, env: Env, url: URL): Promise<Response> {
  const origin = getAllowedOrigin(request);
  const code = url.searchParams.get('code') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const oauthError = url.searchParams.get('error');
  if (oauthError) throw new HttpError(400, url.searchParams.get('error_description') || oauthError);
  if (!code || !state) throw new HttpError(400, 'Google returned an incomplete response');

  const pending = await mongoCommand<{ origin: string; codeVerifier: string } | null>(env, {
    operation: 'findOneAndDelete',
    collection: 'oauth_states',
    filter: { state, expiresAt: { $gt: Date.now() } }
  });
  if (!pending || pending.origin !== origin) {
    throw new HttpError(400, 'Google login state is invalid or expired');
  }

  const redirectUri = `${pending.origin}/api/auth/google/callback`;
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pending.codeVerifier
    })
  });
  if (!tokenResponse.ok) {
    logEvent('google_token_exchange_failed', { status: tokenResponse.status });
    throw new HttpError(502, 'Google could not complete sign-in');
  }

  const tokens = await tokenResponse.json() as { access_token?: string };
  if (!tokens.access_token) throw new HttpError(502, 'Google did not return an access token');
  const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` }
  });
  if (!profileResponse.ok) throw new HttpError(502, 'Google could not load the account profile');

  const profile = await profileResponse.json() as {
    sub?: string;
    name?: string;
    email?: string;
    email_verified?: boolean;
    picture?: string;
  };
  if (!profile.sub || !profile.email || profile.email_verified !== true) {
    throw new HttpError(403, 'Google account profile is missing a verified email');
  }

  const name = cleanString(profile.name, 120) || profile.email.split('@')[0];
  await mongoCommand(env, {
    operation: 'updateOne',
    collection: 'users',
    filter: { googleSub: profile.sub },
    update: {
      $set: {
        googleSub: profile.sub,
        name,
        email: profile.email,
        avatar: cleanString(profile.picture, 1000),
        updatedAt: Date.now()
      },
      $setOnInsert: { createdAt: Date.now() }
    },
    upsert: true
  });

  const sessionToken = randomToken();
  const now = Date.now();
  await mongoCommand(env, {
    operation: 'insertOne',
    collection: 'sessions',
    document: {
      tokenHash: await hashToken(sessionToken),
      googleSub: profile.sub,
      expiresAt: now + SESSION_LIFETIME_MS,
      createdAt: now
    }
  });
  await getWorkspace(env, profile.sub);

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${origin}/`,
      'Cache-Control': 'no-store',
      'Set-Cookie': sessionCookie(sessionToken, origin)
    }
  });
}

async function handleAuthMe(request: Request, env: Env): Promise<Response> {
  const origin = getAllowedOrigin(request);
  const user = await getAuthenticatedUser(request, env);
  if (!user) return json({ user: null });
  const workspace = await getWorkspace(env, user.googleSub);
  return json({
    user: {
      id: `google_${user.googleSub}`,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      currentLanguage: workspace.currentLanguage
    }
  }, 200, { 'Access-Control-Allow-Origin': origin });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const origin = getAllowedOrigin(request);
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) {
    const tokenHash = await hashToken(token);
    sessionCache.delete(tokenHash);
    await mongoCommand(env, {
      operation: 'deleteOne',
      collection: 'sessions',
      filter: { tokenHash }
    });
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', origin, true) });
}

async function handleWorkspace(request: Request, env: Env, user: StoredUser): Promise<Response> {
  if (request.method === 'GET') {
    return json({ workspace: await getWorkspace(env, user.googleSub) });
  }
  if (request.method !== 'PUT') throw new HttpError(405, 'Use GET or PUT for /api/workspace');

  const rawBody = await request.text();
  if (rawBody.length > 2_000_000) throw new HttpError(413, 'Workspace is too large');
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody) as unknown;
  } catch {
    throw new HttpError(400, 'Workspace must be valid JSON');
  }
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    throw new HttpError(400, 'Workspace must be a JSON object');
  }
  const body = parsedBody as Record<string, unknown>;

  const update: Record<string, unknown> = { updatedAt: Date.now() };
  if (body.theme === 'dark' || body.theme === 'light') update.theme = body.theme;
  if (body.thinkingMode !== undefined) {
    update.thinkingMode = normalizeThinkingMode(body.thinkingMode);
  }
  if (body.currentLanguage === 'da' || body.currentLanguage === 'en') {
    update.currentLanguage = body.currentLanguage;
  }
  if (body.voices && typeof body.voices === 'object') {
    update.voices = normalizeVoices(body.voices);
  }
  if (body.playbackSpeeds && typeof body.playbackSpeeds === 'object') {
    update.playbackSpeeds = normalizePlaybackSpeeds(body.playbackSpeeds);
  }
  if (Array.isArray(body.chats)) {
    update.chats = body.chats.slice(0, 60).flatMap((chat) => {
      if (!chat || typeof chat !== 'object') return [];
      const item = chat as Record<string, unknown>;
      const id = cleanString(item._id, 160);
      if (!id || (item.language !== 'da' && item.language !== 'en')) return [];
      const now = new Date().toISOString();
      const memory = sanitizeChatMemory(item.memory);
      const hasMemory = Boolean(
        memory.rollingSummary || memory.notes.length > 0 || memory.compactedThroughCount
      );
      return [{
        _id: id,
        userId: `google_${user.googleSub}`,
        language: item.language,
        title: cleanString(item.title, 80) || 'New conversation',
        createdAt: cleanString(item.createdAt, 40) || now,
        updatedAt: cleanString(item.updatedAt, 40) || now,
        ...(hasMemory ? { memory } : {})
      }];
    });
  }
  if (body.messages && typeof body.messages === 'object' && !Array.isArray(body.messages)) {
    const messages = body.messages as Record<string, unknown>;
    const chatIds = new Set(
      (Array.isArray(update.chats) ? update.chats as Array<{ _id: string }> : [])
        .map((chat) => chat._id)
    );
    const cleaned: Record<string, unknown[]> = {};
    for (const [chatId, list] of Object.entries(messages)) {
      if (!chatIds.has(chatId) || !Array.isArray(list)) continue;
      cleaned[chatId] = compactMessagesSources(
        list.slice(-300).flatMap((message) => {
          if (!message || typeof message !== 'object') return [];
          const item = message as Record<string, unknown>;
          if (item.role !== 'assistant' && item.role !== 'user') return [];
          const content = cleanString(item.content, MAX_MESSAGE_CHARS);
          const attachments = item.role === 'user' ? sanitizeAttachmentMeta(item.attachments) : [];
          if (!content && attachments.length === 0) return [];
          const sources = item.role === 'assistant' ? sanitizeMessageSources(item.sources) : [];
          return [{
            _id: cleanString(item._id, 160),
            chatId,
            userId: item.role === 'user' ? `google_${user.googleSub}` : 'ai',
            role: item.role,
            content,
            createdAt: cleanString(item.createdAt, 40) || new Date().toISOString(),
            ...(sources.length > 0 ? { sources } : {}),
            ...(attachments.length > 0 ? { attachments } : {})
          }];
        })
      );
    }
    update.messages = cleaned;
  }
  if (body.memories && typeof body.memories === 'object') update.memories = parseMemories(body.memories);
  if (body.activeChatId && typeof body.activeChatId === 'object') {
    const active = body.activeChatId as Record<string, unknown>;
    update.activeChatId = {
      da: cleanString(active.da, 160) || null,
      en: cleanString(active.en, 160) || null
    };
  }

  await mongoCommand(env, {
    operation: 'updateOne',
    collection: 'workspaces',
    filter: { ownerId: user.googleSub },
    update: { $set: update },
    upsert: true
  });
  return json({ ok: true });
}

async function routeApi(
  request: Request,
  env: Env,
  url: URL,
  id: string,
  ctx?: ExecutionContext
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === '/api/health') {
    const hasGemini = getKeys(env).length > 0;
    const openAiTargets = getOpenAIProviderTargets(env as unknown as Record<string, unknown>);
    const geminiModels = getModels(env);
    const providers = [
      ...(hasGemini ? ['Google Gemini'] : []),
      ...openAiTargets.map((target) => target.label)
    ];
    const models = [
      ...(hasGemini ? geminiModels : []),
      ...openAiTargets.flatMap((target) => target.models.map((model) => `${target.id}:${model}`))
    ];
    const configured = providers.length > 0;
    const searchServers = parseSearchServers(env.SEARXNG_URLS);
    const ttsServers = parseTtsServers(env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
    const warmSearch = prewarmSearchServers(searchServers, {
      apiKey: (env.SEARXNG_API_KEY ?? '').trim()
    });
    const warmTts = prewarmTtsServers(ttsServers, {
      apiKey: (env.EDGE_TTS_API_KEY ?? env.SEARXNG_API_KEY ?? '').trim()
    });
    if (ctx) ctx.waitUntil(Promise.allSettled([warmSearch, warmTts]));
    return json({
      status: configured ? 'online' : 'degraded',
      edge: 'Cloudflare Worker',
      version: '2026.12.14-v2',
      contextCaching: true,
      thinkingModes: THINKING_MODES,
      provider: providers.join(', ') || 'Google Gemini',
      providers,
      models: configured ? models : geminiModels,
      searchServers,
      ttsServers: ['local', ...ttsServers],
      configured,
      time: new Date().toISOString()
    });
  }

  if (url.pathname === '/api/auth/google/start') {
    if (request.method !== 'GET') throw new HttpError(405, 'Use GET to start Google login');
    return handleGoogleStart(request, env);
  }
  if (url.pathname === '/api/auth/google/callback') return handleGoogleCallback(request, env, url);
  if (url.pathname === '/api/auth/me') {
    if (request.method !== 'GET') throw new HttpError(405, 'Use GET for /api/auth/me');
    return handleAuthMe(request, env);
  }
  if (url.pathname === '/api/auth/logout') {
    if (request.method !== 'POST') throw new HttpError(405, 'Use POST for /api/auth/logout');
    return handleLogout(request, env);
  }
  if (url.pathname === '/api/workspace') {
    const user = await requireAuthenticatedUser(request, env);
    return handleWorkspace(request, env, user);
  }

  const user = await requireAuthenticatedUser(request, env);
  if (url.pathname === '/api/chat') return handleChat(request, env, id, user);
  if (url.pathname === '/api/title') return handleTitle(request, env, id);
  if (url.pathname === '/api/translate') return handleTranslation(request, env, id, ctx);
  if (url.pathname === '/api/ipa') return handlePronunciation(request, env, id, ctx);
  if (url.pathname === '/api/transcribe') return handleTranscribe(request, env, id, ctx);
  if (url.pathname === '/api/tts') return handleTts(request, url, env, id, user, ctx);
  if (url.pathname === '/api/tts/batch') return handleTtsBatch(request, env, id, user, ctx);

  throw new HttpError(404, `Unknown API route: ${url.pathname}`);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    const id = requestId();
    const started = Date.now();

    try {
      const response = await routeApi(request, env, url, id, ctx);
      logEvent('request', {
        id,
        method: request.method,
        path: url.pathname,
        status: response.status,
        ms: Date.now() - started
      });
      return response;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const errorDetail = error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180);
      const message =
        error instanceof HttpError
          ? error.message
          : errorDetail
            ? `Unexpected server error: ${errorDetail}`
            : 'The server hit an unexpected error. Check the Worker logs.';

      logEvent('request_error', {
        id,
        method: request.method,
        path: url.pathname,
        status,
        ms: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.stack ? { stack: error.stack.slice(0, 500) } : {})
      });

      return json({ error: message }, status);
    }
  }
};
