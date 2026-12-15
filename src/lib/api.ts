// language: TypeScript, file: src/lib/api.ts, target: Web

import {
  ChatAttachmentMeta,
  ChatContextMemory,
  ChatFileVaultPayload,
  ChatTurn,
  CompactSource,
  IssuedFileRefEvent,
  Language,
  MemoryToolEvent,
  ThinkingMode,
  UserMemories
} from '../types.ts';
import { sanitizeChatMemory, sanitizeMessageSources } from '../../server/historyCompactor.js';
import { normalizeAssistantText } from '../utils/textTokens.ts';
import { log } from './logger';
import { defaultClientSpeechQueue } from './speechQueue.ts';
import {
  RetryableTtsError,
  createSupersededTtsError,
  isAbortLikeError,
  runWithTransientTtsRetry
} from './speechRetry.ts';
import type { AssistantStatusEvent, WaitingPhase } from './waitingStatus.ts';

const API_SCOPE = 'api';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export async function getSessionUser(): Promise<{
  id: string;
  name: string;
  email: string;
  avatar: string;
  currentLanguage: 'da' | 'en';
} | null> {
  const response = await fetch('/api/auth/me', { credentials: 'same-origin' });
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);
  const data = await response.json() as {
    user?: {
      id: string;
      name: string;
      email: string;
      avatar: string;
      currentLanguage: 'da' | 'en';
    } | null;
  };
  return data.user ?? null;
}

export async function logoutSession(): Promise<void> {
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin'
  });
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);
}

export async function getWorkspace(): Promise<Record<string, unknown>> {
  const response = await fetch('/api/workspace', { credentials: 'same-origin' });
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);
  const data = await response.json() as { workspace: Record<string, unknown> };
  return data.workspace;
}

export async function saveWorkspace(workspace: Record<string, unknown>): Promise<void> {
  const response = await fetch('/api/workspace', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(workspace)
  });
  if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);
}

interface StreamChatOptions {
  messages: ChatTurn[];
  language: Language;
  memories: UserMemories;
  chatMemory?: ChatContextMemory;
  overflowMessages?: Array<{
    role: 'user' | 'assistant';
    content: string;
    attachments?: ChatAttachmentMeta[];
  }>;
  chatFiles?: ChatFileVaultPayload[];
  activeChatId?: string;
  thinkingMode?: ThinkingMode;
  signal?: AbortSignal;
  onText: (text: string) => void;
  onMemory?: (event: MemoryToolEvent) => void;
  onSearch?: (tools: string[]) => void;
  onStatus?: (status: AssistantStatusEvent) => void;
  onChatMemory?: (event: ChatContextMemory) => void;
  onFileRefs?: (refs: IssuedFileRefEvent[]) => void;
}

interface StreamChatMeta {
  workerVersion?: string;
  model?: string;
  thinkingMode?: ThinkingMode;
  thinkingConfig?: Record<string, unknown> | null;
  thoughtsTokens?: number;
  cachedTokens?: number;
  stickyKeyHint?: string;
}

interface StreamChatResult {
  text: string;
  model?: string;
  meta?: StreamChatMeta;
  status: number;
  sources?: CompactSource[];
  chatMemory?: ChatContextMemory;
  fileRefs?: IssuedFileRefEvent[];
}

export interface TranscribeResult {
  original: string;
  translation: string;
  ipa: string;
  sourceLang?: string;
  userLang?: string;
}

interface HealthResponse {
  status: string;
  version?: string;
  thinkingModes?: ThinkingMode[];
  provider?: string;
  models?: string[];
  database?: string;
}

function requestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // fall through
  }
  return Math.random().toString(36).slice(2, 10);
}

async function readErrorMessage(response: Response): Promise<string> {
  const contentType = response.headers.get('content-type') || '';
  try {
    if (contentType.includes('application/json')) {
      const body = (await response.json()) as { error?: string; message?: string };
      return body.error || body.message || `HTTP ${response.status}`;
    }
    const text = await response.text();
    return text.trim().slice(0, 300) || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

function isWaitingPhase(value: unknown): value is WaitingPhase {
  return value === 'thinking' || value === 'searching' || value === 'analyzing' || value === 'memory';
}

function parseSseEvent(
  raw: string
): {
  token?: string;
  error?: string;
  memory?: MemoryToolEvent;
  search?: string[];
  sources?: CompactSource[];
  status?: AssistantStatusEvent;
  chatMemory?: ChatContextMemory;
  fileRefs?: IssuedFileRefEvent[];
  meta?: StreamChatMeta;
  done?: boolean;
} | null {
  const dataLines = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart());

  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n').trim();
  if (!payload) return null;
  if (payload === '[DONE]') return { done: true };

  try {
    const parsed = JSON.parse(payload) as {
      token?: unknown;
      error?: unknown;
      memory?: { action?: unknown; fact?: unknown; previousFact?: unknown; scope?: unknown };
      search?: { tools?: unknown };
      sources?: unknown;
      status?: { phase?: unknown; tools?: unknown; sources?: unknown; count?: unknown };
      chatMemory?: unknown;
      fileRefs?: unknown;
      meta?: unknown;
      message?: unknown;
    };
    if (typeof parsed.error === 'string') return { error: parsed.error };
    if (typeof parsed.token === 'string') return { token: parsed.token };
    if (parsed.meta && typeof parsed.meta === 'object') {
      const m = parsed.meta as Record<string, unknown>;
      return {
        meta: {
          ...(typeof m.workerVersion === 'string' ? { workerVersion: m.workerVersion } : {}),
          ...(typeof m.model === 'string' ? { model: m.model } : {}),
          ...(typeof m.thinkingMode === 'string' ? { thinkingMode: m.thinkingMode as ThinkingMode } : {}),
          ...(m.thinkingConfig && typeof m.thinkingConfig === 'object'
            ? { thinkingConfig: m.thinkingConfig as Record<string, unknown> }
            : {}),
          ...(typeof m.thoughtsTokens === 'number' ? { thoughtsTokens: m.thoughtsTokens } : {}),
          ...(typeof m.cachedTokens === 'number' ? { cachedTokens: m.cachedTokens } : {}),
          ...(typeof m.stickyKeyHint === 'string' ? { stickyKeyHint: m.stickyKeyHint } : {})
        }
      };
    }

    const out: {
      chatMemory?: ChatContextMemory;
      fileRefs?: IssuedFileRefEvent[];
    } = {};

    if (parsed.chatMemory && typeof parsed.chatMemory === 'object') {
      const cleaned = sanitizeChatMemory(parsed.chatMemory);
      if (cleaned.notes.length > 0 || cleaned.rollingSummary) {
        out.chatMemory = cleaned;
      }
    }

    if (Array.isArray(parsed.fileRefs)) {
      const refs = parsed.fileRefs.filter(
        (ref): ref is IssuedFileRefEvent =>
          Boolean(
            ref &&
              typeof ref === 'object' &&
              typeof (ref as IssuedFileRefEvent).attachmentId === 'string' &&
              typeof (ref as IssuedFileRefEvent).keyHint === 'string' &&
              typeof (ref as IssuedFileRefEvent).uri === 'string' &&
              typeof (ref as IssuedFileRefEvent).mimeType === 'string'
          )
      );
      if (refs.length > 0) out.fileRefs = refs;
    }

    if (out.chatMemory || out.fileRefs) {
      return out;
    }
    if (Array.isArray(parsed.sources)) {
      const cleaned = sanitizeMessageSources(parsed.sources);
      return cleaned.length > 0 ? { sources: cleaned } : null;
    }
    if (parsed.status && isWaitingPhase(parsed.status.phase)) {
      return {
        status: {
          phase: parsed.status.phase,
          ...(Array.isArray(parsed.status.tools)
            ? { tools: parsed.status.tools.filter((t): t is string => typeof t === 'string') }
            : {}),
          ...(Array.isArray(parsed.status.sources)
            ? { sources: parsed.status.sources.filter((s): s is string => typeof s === 'string') }
            : {}),
          ...(typeof parsed.status.count === 'number' ? { count: parsed.status.count } : {})
        }
      };
    }
    if (parsed.search && Array.isArray(parsed.search.tools)) {
      return {
        search: parsed.search.tools.filter((tool): tool is string => typeof tool === 'string')
      };
    }
    if (
      parsed.memory &&
      typeof parsed.memory.fact === 'string' &&
      (parsed.memory.action === 'save' ||
        parsed.memory.action === 'update' ||
        parsed.memory.action === 'forget') &&
      (parsed.memory.scope === 'global' || parsed.memory.scope === 'da' || parsed.memory.scope === 'en')
    ) {
      return {
        memory: {
          action: parsed.memory.action,
          fact: parsed.memory.fact,
          scope: parsed.memory.scope,
          ...(typeof parsed.memory.previousFact === 'string'
            ? { previousFact: parsed.memory.previousFact }
            : {})
        }
      };
    }
    return null;
  } catch {
    log.warn(API_SCOPE, 'Ignoring malformed SSE event', { payload: payload.slice(0, 120) });
    return null;
  }
}

function getClientTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

export async function streamChat({
  messages,
  language,
  memories,
  chatMemory,
  overflowMessages,
  chatFiles,
  activeChatId,
  thinkingMode,
  signal,
  onText,
  onMemory,
  onSearch,
  onStatus,
  onChatMemory,
  onFileRefs
}: StreamChatOptions): Promise<StreamChatResult> {
  const id = requestId();
  const startedAt = performance.now();
  const timeZone = getClientTimeZone();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), 105_000);

  const forwardAbort = () => controller.abort(new DOMException('Request cancelled', 'AbortError'));
  signal?.addEventListener('abort', forwardAbort, { once: true });

  log.info(API_SCOPE, 'Chat request started', {
    id,
    language,
    turns: messages.length,
    chars: messages.reduce((sum, message) => sum + message.content.length, 0)
  });

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages,
        language,
        memories,
        ...(chatMemory ? { chatMemory } : {}),
        ...(overflowMessages && overflowMessages.length > 0 ? { overflowMessages } : {}),
        ...(chatFiles && chatFiles.length > 0 ? { chatFiles } : {}),
        ...(activeChatId ? { activeChatId } : {}),
        ...(thinkingMode ? { thinkingMode } : {}),
        ...(timeZone ? { timeZone } : {})
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const message = await readErrorMessage(response);
      throw new ApiError(message, response.status);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const message = await readErrorMessage(response);
      throw new ApiError(message || 'Unexpected response from the model', response.status);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new ApiError('Response stream is unavailable', 0);

    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let latestSources: CompactSource[] | undefined;
    let latestChatMemory: ChatContextMemory | undefined;
    let latestFileRefs: IssuedFileRefEvent[] | undefined;
    let latestMeta: StreamChatMeta | undefined;
    let streamError: string | null = null;
    let done = false;

    const consume = (raw: string) => {
      const event = parseSseEvent(raw);
      if (!event) return;
      if (event.done) {
        done = true;
        return;
      }
      if (event.error) {
        streamError = event.error;
        return;
      }
      if (event.meta) {
        latestMeta = event.meta;
        return;
      }
      if (event.status) {
        onStatus?.(event.status);
        return;
      }
      if (event.memory) {
        onMemory?.(event.memory);
        return;
      }
      if (event.chatMemory || event.fileRefs) {
        if (event.chatMemory) {
          latestChatMemory = event.chatMemory;
          onChatMemory?.(event.chatMemory);
        }
        if (event.fileRefs) {
          latestFileRefs = event.fileRefs;
          onFileRefs?.(event.fileRefs);
        }
        return;
      }
      if (event.search) {
        onSearch?.(event.search);
        return;
      }
      if (event.sources) {
        latestSources = event.sources;
        return;
      }
      if (event.token) {
        text += event.token;
        onText(normalizeAssistantText(text));
      }
    };

    while (!done) {
      const { value, done: readerDone } = await reader.read();
      if (readerDone) break;

      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        consume(raw);
        boundary = buffer.indexOf('\n\n');
      }
    }

    if (buffer.trim()) consume(buffer);

    if (streamError) throw new ApiError(streamError, 502);
    if (!text.trim()) throw new ApiError('The model returned an empty reply', 502);

    const duration = Math.round(performance.now() - startedAt);
    const model = latestMeta?.model || response.headers.get('x-fastlearn-model') || undefined;
    log.info(API_SCOPE, 'Chat request finished', {
      id,
      duration,
      chars: text.length,
      model,
      requestedThinkingMode: thinkingMode ?? 'auto',
      ...(latestMeta ? {
        workerVersion: latestMeta.workerVersion,
        thinkingConfig: latestMeta.thinkingConfig,
        thoughtsTokens: latestMeta.thoughtsTokens,
        cachedTokens: latestMeta.cachedTokens ?? 0,
        ...(latestMeta.stickyKeyHint ? { stickyKeyHint: latestMeta.stickyKeyHint } : {})
      } : { workerStale: true })
    });

    return {
      text: normalizeAssistantText(text.trim()),
      model,
      ...(latestMeta ? { meta: latestMeta } : {}),
      status: response.status,
      ...(latestSources && latestSources.length > 0 ? { sources: latestSources } : {}),
      ...(latestChatMemory ? { chatMemory: latestChatMemory } : {}),
      ...(latestFileRefs && latestFileRefs.length > 0 ? { fileRefs: latestFileRefs } : {})
    };
  } catch (error) {
    const duration = Math.round(performance.now() - startedAt);
    if (error instanceof DOMException && error.name === 'AbortError') {
      log.warn(API_SCOPE, 'Chat request cancelled', { id, duration });
    } else {
      log.error(API_SCOPE, 'Chat request failed', {
        id,
        duration,
        status: error instanceof ApiError ? error.status : undefined,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

export async function transcribe(text: string, language: Language): Promise<TranscribeResult> {
  const id = requestId();
  const startedAt = performance.now();
  log.info(API_SCOPE, 'Translation request started', { id, language, chars: text.length });

  try {
    const response = await fetch('/api/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, lang: language, userLang: 'uk' })
    });

    if (!response.ok) {
      throw new ApiError(await readErrorMessage(response), response.status);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new ApiError('Translation service returned an unexpected format', response.status);
    }

    const result = (await response.json()) as TranscribeResult;
    if (!result || typeof result.translation !== 'string') {
      throw new ApiError('Translation service returned an empty result', response.status);
    }

    log.info(API_SCOPE, 'Translation request finished', {
      id,
      duration: Math.round(performance.now() - startedAt)
    });
    return result;
  } catch (error) {
    log.error(API_SCOPE, 'Translation request failed', {
      id,
      duration: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
}

function createScopedAbort(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(new DOMException('Request timed out', 'TimeoutError')),
    timeoutMs
  );
  const forwardAbort = () => controller.abort(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  if (parentSignal?.aborted) {
    forwardAbort();
  } else {
    parentSignal?.addEventListener('abort', forwardAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer);
      parentSignal?.removeEventListener('abort', forwardAbort);
    }
  };
}

const MYMEMORY_TIMEOUT_MS = 1_400;
const MYMEMORY_COOLDOWN_MS = 10 * 60 * 1000;
let myMemoryCooldownUntil = 0;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function isSameNormalizedText(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

async function translateWithMyMemoryClient(
  text: string,
  language: Language,
  parentSignal?: AbortSignal
): Promise<string | null> {
  if (Date.now() < myMemoryCooldownUntil) return null;

  const cleanInput = text.trim();
  if (!cleanInput) return null;

  const scoped = createScopedAbort(parentSignal, MYMEMORY_TIMEOUT_MS);
  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleanInput)}&langpair=${language}|uk`;
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: scoped.signal
    });

    if (response.status === 429 || response.status === 403) {
      myMemoryCooldownUntil = Date.now() + MYMEMORY_COOLDOWN_MS;
      return null;
    }
    if (!response.ok) return null;

    const payload = (await response.json()) as {
      quotaFinished?: boolean;
      responseStatus?: number | string;
      responseData?: { translatedText?: unknown };
    };

    const statusCode = Number(payload.responseStatus);
    if (payload.quotaFinished === true || statusCode === 429 || statusCode === 403) {
      myMemoryCooldownUntil = Date.now() + MYMEMORY_COOLDOWN_MS;
      return null;
    }
    if (Number.isFinite(statusCode) && statusCode !== 200) {
      return null;
    }

    const rawTranslated = payload.responseData?.translatedText;
    if (typeof rawTranslated !== 'string') return null;

    const upper = rawTranslated.toUpperCase();
    if (upper.includes('MYMEMORY WARNING') || upper.includes('INVALID LANGUAGE PAIR')) {
      if (upper.includes('MYMEMORY WARNING')) {
        myMemoryCooldownUntil = Date.now() + MYMEMORY_COOLDOWN_MS;
      }
      return null;
    }

    const translated = decodeHtmlEntities(rawTranslated).trim();
    if (!translated || isSameNormalizedText(translated, cleanInput)) return null;
    return translated;
  } catch (error) {
    if (parentSignal?.aborted) throw error;
    return null;
  } finally {
    scoped.cleanup();
  }
}

async function translateViaServerFallback(
  text: string,
  language: Language,
  parentSignal?: AbortSignal
): Promise<string> {
  const scoped = createScopedAbort(parentSignal, 12_000);
  try {
    const response = await fetch('/api/translate', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, lang: language, userLang: 'uk' }),
      signal: scoped.signal
    });
    if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);

    const data = await response.json() as { translation?: unknown };
    if (typeof data.translation !== 'string' || !data.translation.trim()) {
      throw new ApiError('Translation service returned an empty result', response.status);
    }
    return data.translation.trim();
  } finally {
    scoped.cleanup();
  }
}

export async function translateSelection(
  text: string,
  language: Language,
  signal?: AbortSignal
): Promise<string> {
  const clientTranslation = await translateWithMyMemoryClient(text, language, signal);
  if (clientTranslation) return clientTranslation;
  return translateViaServerFallback(text, language, signal);
}

export async function getPronunciation(
  text: string,
  language: Language,
  signal?: AbortSignal
): Promise<string> {
  const scoped = createScopedAbort(signal, 12_000);
  try {
    const response = await fetch('/api/ipa', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, lang: language }),
      signal: scoped.signal
    });
    if (!response.ok) throw new ApiError(await readErrorMessage(response), response.status);

    const data = await response.json() as { ipa?: unknown };
    return typeof data.ipa === 'string' ? data.ipa : '';
  } finally {
    scoped.cleanup();
  }
}

const transientSpeechBlobs = new WeakSet<Blob>();

export function isCacheableSpeechAudio(audio: Blob): boolean {
  return !transientSpeechBlobs.has(audio);
}

export async function fetchSpeechAudio(
  text: string,
  language: Language,
  speed: number,
  signal?: AbortSignal,
  voice?: string
): Promise<Blob> {
  return await defaultClientSpeechQueue.enqueue(async () => {
    const scoped = createScopedAbort(signal, 24_000);
    try {
      return await runWithTransientTtsRetry(
        async () => {
          const response = await fetch(ttsUrl(text, language, speed, voice), {
            credentials: 'same-origin',
            signal: scoped.signal
          });
          if (
            response.status === 409 ||
            response.headers.get('x-fastlearn-tts-superseded') === '1'
          ) {
            throw createSupersededTtsError();
          }
          const contentType = response.headers.get('content-type') ?? '';
          if (!response.ok) {
            throw new ApiError(
              `TTS returned HTTP ${response.status} (${contentType || 'no content type'})`,
              response.status
            );
          }
          if (!contentType.includes('audio')) {
            throw new RetryableTtsError(
              `TTS returned HTTP ${response.status} (${contentType || 'no content type'})`,
              response.status
            );
          }

          const audio = await response.blob();
          if (audio.size === 0) {
            throw new RetryableTtsError('TTS returned an empty audio file', response.status);
          }
          if (response.headers.get('x-fastlearn-tts-source')?.startsWith('bing-http')) {
            transientSpeechBlobs.add(audio);
          }
          return audio;
        },
        { signal: scoped.signal }
      );
    } finally {
      scoped.cleanup();
    }
  }, signal);
}

export function ttsUrl(text: string, language: Language, speed: number, voice?: string): string {
  const query = new URLSearchParams({
    text,
    lang: language,
    speed: String(speed)
  });
  if (voice) query.set('voice', voice);
  return `/api/tts?${query.toString()}`;
}

function decodeBase64Audio(audioBase64: string): Blob {
  const binary = atob(audioBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'audio/mpeg' });
}

export function createSpeechBatchLoader(
  text: string,
  language: Language,
  speeds: readonly number[],
  voice?: string,
  signal?: AbortSignal
): (speed: number) => Promise<Blob> {
  const pending = new Map<
    number,
    { settled: boolean; resolve: (audio: Blob) => void; reject: (error: unknown) => void; promise: Promise<Blob> }
  >();

  for (const speed of speeds) {
    let resolve!: (audio: Blob) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Blob>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pending.set(speed, { settled: false, resolve, reject, promise });
  }

  const rejectAllRemaining = (error: unknown) => {
    for (const entry of pending.values()) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.reject(error);
    }
  };

  const fallbackRemaining = () => {
    for (const [speed, entry] of pending.entries()) {
      if (entry.settled) continue;
      entry.settled = true;
      fetchSpeechAudio(text, language, speed, signal, voice).then(entry.resolve, entry.reject);
    }
  };

  void (async () => {
    const scopeHolder: { current: ReturnType<typeof createScopedAbort> | null } = { current: null };
    try {
      const response = await defaultClientSpeechQueue.enqueue(async () => {
        const scoped = createScopedAbort(signal, 28_000);
        scopeHolder.current = scoped;
        return fetch('/api/tts/batch', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            lang: language,
            speeds,
            ...(voice ? { voice } : {})
          }),
          signal: scoped.signal
        });
      }, signal);

      if (
        response.status === 409 ||
        response.headers.get('x-fastlearn-tts-superseded') === '1'
      ) {
        rejectAllRemaining(createSupersededTtsError());
        return;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || !contentType.includes('ndjson') || !response.body) {
        fallbackRemaining();
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: { speed?: unknown; audioBase64?: unknown; source?: unknown; error?: unknown };
        try {
          parsed = JSON.parse(line) as { speed?: unknown; audioBase64?: unknown; source?: unknown; error?: unknown };
        } catch {
          return;
        }
        const speed = Number(parsed.speed);
        const entry = pending.get(speed);
        if (!entry || entry.settled) return;

        if (typeof parsed.audioBase64 === 'string' && parsed.audioBase64) {
          const blob = decodeBase64Audio(parsed.audioBase64);
          if (blob.size > 0) {
            if (typeof parsed.source === 'string' && parsed.source.startsWith('bing-http')) {
              transientSpeechBlobs.add(blob);
            }
            entry.settled = true;
            entry.resolve(blob);
            return;
          }
        }

        entry.settled = true;
        fetchSpeechAudio(text, language, speed, signal, voice).then(entry.resolve, entry.reject);
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          handleLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      }

      if (buffer.trim()) handleLine(buffer);
      fallbackRemaining();
    } catch (error) {
      if (isAbortLikeError(error, signal)) {
        rejectAllRemaining(error);
        return;
      }
      fallbackRemaining();
    } finally {
      scopeHolder.current?.cleanup();
    }
  })();

  return (speed: number) =>
    pending.get(speed)?.promise ?? fetchSpeechAudio(text, language, speed, undefined, voice);
}

export async function generateChatTitle(message: string, language: Language): Promise<string> {
  const fallback = message.slice(0, 36).trim();
  const safeFallback = fallback
    ? fallback.charAt(0).toUpperCase() + fallback.slice(1)
    : language === 'da'
      ? 'Ny samtale'
      : 'New conversation';

  try {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    const response = await fetch('/api/title', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, language }),
      signal: controller.signal
    });
    window.clearTimeout(timeout);

    if (response.ok) {
      const data = (await response.json()) as { title?: string };
      if (data.title && typeof data.title === 'string' && data.title.trim()) {
        return data.title.trim();
      }
    }
  } catch (error) {
    log.warn(API_SCOPE, 'Failed to fetch generated title', { error: String(error) });
  }

  return safeFallback;
}

export async function checkHealth(): Promise<HealthResponse> {
  const response = await fetch('/api/health');
  if (!response.ok) throw new ApiError(`Health check failed with HTTP ${response.status}`, response.status);
  return (await response.json()) as HealthResponse;
}
