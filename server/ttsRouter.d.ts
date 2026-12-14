export const DEFAULT_TTS_SERVERS: string[];
export const DEFAULT_TTS_COOLDOWN_MS: number;
export const DEFAULT_TTS_RATE_LIMIT_COOLDOWN_MS: number;
export const DEFAULT_TTS_MAX_COOLDOWN_MS: number;
export const DEFAULT_TTS_TIMEOUT_MS: number;
export const DEFAULT_TTS_BATCH_TIMEOUT_MS: number;
export const TTS_PREWARM_INTERVAL_MS: number;

export function parseTtsServers(rawUrls?: string | string[] | null): string[];
export function decodeBase64Bytes(base64: string): Uint8Array;

export interface TtsNodeSnapshot {
  id: string;
  status: 'ready' | 'cooldown' | 'unknown';
  cooldownRemainingMs?: number;
  consecutiveErrors?: number;
  totalRequests?: number;
  totalSuccesses?: number;
  totalErrors?: number;
  lastError?: string | null;
}

export class TtsRouterState {
  constructor(options?: {
    servers?: string[] | string;
    cooldownMs?: number;
    rateLimitCooldownMs?: number;
    maxCooldownMs?: number;
  });
  syncServers(serverUrls?: string[] | string): void;
  selectOrderedNodes(now?: number): { nodes: string[] };
  reportOutcome(
    outcome: { nodeId: string; ok: boolean; status?: number; error?: string },
    now?: number
  ): void;
  snapshot(now?: number): TtsNodeSnapshot[];
}

export interface TtsCoordinator {
  select: (payload: { servers?: string[] }) => Promise<{ nodes: string[] }>;
  report: (outcome: { nodeId: string; ok: boolean; status?: number; error?: string }) => Promise<void>;
}

export function createInMemoryTtsCoordinator(state?: TtsRouterState): TtsCoordinator;
export const defaultTtsCoordinator: TtsCoordinator;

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
  onVariant: (variant: TtsBatchVariant) => void | Promise<void>;
  signal?: AbortSignal;
  onLog?: (event: string, data: Record<string, unknown>) => void;
}): Promise<number[]>;

export function prewarmTtsServers(
  serverUrls?: string[] | string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch; force?: boolean }
): Promise<unknown>;
