export const MAX_COMPACT_SOURCES: number;
export const DETAILED_ASSISTANT_TURNS: number;
export const MAX_CHAT_HISTORY_MESSAGES: number;
export const CACHE_WINDOW_STRIDE: number;
export const MAX_CONTEXT_SOURCES_RECENT: number;
export const MAX_CONTEXT_SOURCES_OLDER: number;
export const MAX_SOURCE_HISTORY_TURNS: number;
export const MAX_ATTACHMENTS_PER_MESSAGE: number;
export const MAX_ATTACHMENT_NAME_CHARS: number;
export const MAX_ATTACHMENT_TEXT_CHARS: number;
export const MAX_ATTACHMENT_BASE64_CHARS: number;
export const MAX_ATTACHMENT_PREVIEW_CHARS: number;
export const MAX_BINARY_ATTACHMENT_TURNS: number;
export const MAX_CHAT_MEMORY_NOTES: number;
export const MAX_CHAT_PAGE_NOTES: number;
export const MAX_CHAT_MEMORY_SUMMARY_CHARS: number;
export const MAX_ROLLING_SUMMARY_CHARS: number;

export interface CompactSource {
  site: string;
  title: string;
  url?: string;
  note?: string;
}

export interface ChatMemoryNote {
  id: string;
  kind: 'file' | 'page' | 'fact';
  title: string;
  summary: string;
  url?: string;
  createdAt: string;
  pinned?: boolean;
}

export interface ChatContextMemory {
  rollingSummary?: string;
  compactedThroughCount?: number;
  notes: ChatMemoryNote[];
}

export interface ChatAttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  previewDataUrl?: string;
  textExcerpt?: string;
}

export interface ChatAttachmentPayload {
  name: string;
  mimeType: string;
  size: number;
  dataBase64?: string;
  textContent?: string;
}

export interface GeminiPart {
  text?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  fileData?: {
    mimeType: string;
    fileUri: string;
  };
}

export function isSupportedBinaryAttachmentMime(mimeType: string): boolean;
export function sanitizeAttachmentMeta(rawAttachments: unknown): ChatAttachmentMeta[];
export function sanitizeAttachmentPayloads(rawAttachments: unknown): ChatAttachmentPayload[];
export function stripEchoedTimestampPrefix(text: string): string;

export function sanitizeTimeZone(timeZone: unknown): string;
export function sanitizeCreatedAt(value: unknown): string | undefined;
export function computeCacheAlignedWindowStart(
  totalMessages: number,
  compactedThrough?: number,
  maxMessages?: number,
  stride?: number
): number;
export function buildStableChatAnchorBlock(chatMemory: unknown): string;
export function buildVolatileTurnContext(
  messages: Array<{ role?: string; content?: string; sources?: CompactSource[] }>,
  chatMemory: unknown,
  queryText?: string
): string;
export function formatMessageTimestamp(createdAt: unknown, timeZone?: string): string;
export function buildChatContextTurns(
  messages: Array<{
    role: 'user' | 'assistant';
    content: string;
    createdAt?: string;
    sources?: CompactSource[];
    attachments?: ChatAttachmentPayload[];
  }>,
  options?: {
    language?: 'da' | 'en';
    timeZone?: string;
    lockLatestMessage?: (content: string, language: 'da' | 'en') => string;
    maxMessages?: number;
    nowIso?: string;
    volatileContext?: string;
    cacheImmutableHistory?: boolean;
  }
): Array<{ role: 'user' | 'model'; parts: GeminiPart[] }>;

export function extractSearchDigest(batchResults: unknown[], maxItems?: number): CompactSource[];

export function sanitizeMessageSources(
  rawSources: unknown,
  options?: { compactOnly?: boolean; maxItems?: number }
): CompactSource[];

export function compactMessagesSources<T extends { role?: string; sources?: unknown }>(
  messages: T[],
  keepDetailedTurns?: number
): T[];

export function formatAssistantContextWithSources(
  content: string,
  sources: CompactSource[] | undefined,
  assistantAgeFromEnd: number
): string;

export function compactEarlierRoundToolResult(result: unknown): unknown;
export function compactActiveContentsToolHistory<T>(activeContents: T[], keepLatestTurns?: number): T[];
export function buildRecoveredSearchContext(allSearchResults: unknown[], maxChars?: number): string;
export function appendRecoveredSearchEvidenceToTurns<T>(turns: T[], allSearchResults: unknown[]): T[];
export function sanitizeChatMemory(rawMemory: unknown): ChatContextMemory;
export function mergeChatMemory(existingRaw: unknown, updateRaw: unknown): ChatContextMemory;
export function selectDynamicChatMemories(
  notes: ChatMemoryNote[],
  queryText?: string,
  maxItems?: number
): ChatMemoryNote[];
export function buildChatMemoryContextBlock(chatMemory: unknown, queryText?: string): string;
