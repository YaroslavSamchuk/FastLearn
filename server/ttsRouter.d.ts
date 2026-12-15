export const DEFAULT_TTS_SERVERS: string[];
export const DEFAULT_TTS_COOLDOWN_MS: number;
export const DEFAULT_TTS_RATE_LIMIT_COOLDOWN_MS: number;
export const DEFAULT_TTS_MAX_COOLDOWN_MS: number;
export const DEFAULT_TTS_TIMEOUT_MS: number;
export const DEFAULT_TTS_BATCH_TIMEOUT_MS: number;
export const TTS_PREWARM_INTERVAL_MS: number;

export const DEFAULT_TTS_ENDPOINT_WINDOW_MS: number;
export const DEFAULT_TTS_ENDPOINT_MAX_REQUESTS: number;
export const DEFAULT_TTS_ENDPOINT_MAX_WAIT_MS: number;
export const DEFAULT_TTS_USER_WINDOW_MS: number;
export const DEFAULT_TTS_USER_MAX_REQUESTS: number;

export class TtsSupersededError extends Error {
  status: number;
  superseded: boolean;
  constructor(message?: string);
}

export class TtsRateLimitError extends Error {
  status: number;
  retryAfterMs: number;
  constructor(message?: string, retryAfterMs?: number);
}

export function parseTtsServers(rawUrls?: string | string[] | null): string[];
export function decodeBase64Bytes(base64: string): Uint8Array;

export interface TtsNodeSnapshot {
  id: string;
  status: 'ready' | 'rate_limited' | 'cooldown' | 'unknown';
  cooldownRemainingMs?: number;
  windowRequests?: number;
  windowLimit?: number;
  consecutiveErrors?: number;
  totalRequests?: number;
  totalSuccesses?: number;
  totalErrors?: number;
  lastError?: string | null;
}

export interface TtsAcquireResult {
  nodeId: string | null;
  waitMs: number;
  remainingQuota?: number;
}

export interface TtsUserQueueResult {
  status: 'ready' | 'queued' | 'superseded';
  ticketId: number;
  waitMs: number;
  remaining?: number;
}

export class TtsRouterState {
  constructor(options?: {
    servers?: string[] | string;
    cooldownMs?: number;
    rateLimitCooldownMs?: number;
    maxCooldownMs?: number;
    endpointWindowMs?: number;
    endpointMaxRequests?: number;
    userWindowMs?: number;
    userMaxRequests?: number;
  });
  syncServers(serverUrls?: string[] | string): void;
  acquireNextNode(
    options?: { excludeIds?: string[]; includeLocal?: boolean },
    now?: number
  ): TtsAcquireResult;
  selectOrderedNodes(now?: number): { nodes: string[] };
  reportOutcome(
    outcome: { nodeId: string; ok: boolean; status?: number; error?: string },
    now?: number
  ): void;
  snapshot(now?: number): TtsNodeSnapshot[];
  enterUserQueue(payload?: { userId?: string }, now?: number): TtsUserQueueResult;
  claimUserQueue(payload?: { userId?: string; ticketId?: number }, now?: number): TtsUserQueueResult;
  waitUserQueue(payload?: { userId?: string; ticketId?: number }): Promise<TtsUserQueueResult>;
  cancelUserQueue(payload?: { userId?: string; ticketId?: number }): { ok: boolean };
  userSnapshot(
    userId?: string,
    now?: number
  ): {
    windowRequests: number;
    windowLimit: number;
    hasQueuedRequest: boolean;
    queuedTicketId: number;
  };
}

export interface TtsCoordinator {
  acquire?: (payload: {
    servers?: string[];
    excludeIds?: string[];
    includeLocal?: boolean;
    now?: number;
  }) => Promise<TtsAcquireResult>;
  select: (payload: { servers?: string[] }) => Promise<{ nodes: string[] }>;
  report: (outcome: { nodeId: string; ok: boolean; status?: number; error?: string }) => Promise<void>;
  enterUser?: (payload: { userId?: string; now?: number }) => Promise<TtsUserQueueResult>;
  claimUser?: (payload: { userId?: string; ticketId: number; now?: number }) => Promise<TtsUserQueueResult>;
  waitUser?: (payload: { userId?: string; ticketId: number; waitMs?: number }) => Promise<TtsUserQueueResult>;
  cancelUser?: (payload: { userId?: string; ticketId: number }) => Promise<{ ok: boolean }>;
}

export function createInMemoryTtsCoordinator(state?: TtsRouterState): TtsCoordinator;
export const defaultTtsCoordinator: TtsCoordinator;

export function acquireUserTtsSlot(options?: {
  userId?: string;
  coordinator?: TtsCoordinator;
  signal?: AbortSignal;
}): Promise<{ status: 'ready'; queued: boolean; ticketId: number }>;

export interface TtsSingleResult {
  audio: Uint8Array;
  source: string;
  voice: string;
  cacheable: boolean;
  node: string;
}

export interface TtsBatchVariant {
  speed: number;
  audio: Uint8Array;
  source: string;
  voice: string;
  node?: string;
}

export function executeTtsSingleViaRouter(options: {
  text: string;
  language?: 'da' | 'en';
  speed?: number;
  voice?: string;
  servers?: string[] | string;
  apiKey?: string;
  coordinator?: TtsCoordinator;
  synthesizeLocal?: () => Promise<{
    audio: Uint8Array;
    source: string;
    voice?: string;
    cacheable?: boolean;
  }>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxEndpointWaitMs?: number;
  signal?: AbortSignal;
  onLog?: (event: string, data: Record<string, unknown>) => void;
}): Promise<TtsSingleResult>;

export function executeTtsBatchViaRouter(options: {
  text: string;
  language?: 'da' | 'en';
  speeds?: number[];
  voice?: string;
  servers?: string[] | string;
  apiKey?: string;
  coordinator?: TtsCoordinator;
  synthesizeLocalBatch?: (
    requestedSpeeds: number[],
    emitVariant: (variant: TtsBatchVariant) => Promise<void>
  ) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxEndpointWaitMs?: number;
  onVariant: (variant: TtsBatchVariant) => void | Promise<void>;
  signal?: AbortSignal;
  onLog?: (event: string, data: Record<string, unknown>) => void;
}): Promise<number[]>;

export function prewarmTtsServers(
  serverUrls?: string[] | string | null,
  options?: { apiKey?: string; fetchImpl?: typeof fetch; force?: boolean }
): Promise<PromiseSettledResult<unknown>[] | void>;
