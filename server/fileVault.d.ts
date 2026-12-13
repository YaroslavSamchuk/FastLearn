import type { ChatMemoryNote } from './historyCompactor.js';

export const MAX_VERBATIM_FILE_TEXT_CHARS: number;
export const MAX_CHAT_VAULT_FILES: number;
export const MAX_CHAT_VAULT_TOTAL_TEXT_CHARS: number;
export const MAX_ATTACHMENT_BASE64_VAULT_CHARS: number;
export const FILE_TOOL_NAMES: Set<string>;

export interface GeminiRefRecord {
  uri: string;
  mimeType: string;
  expiresAt?: string;
}

export interface ChatFileVaultEntry {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt?: string;
  summary?: string;
  inActiveWindow?: boolean;
  totalLines?: number;
  textContent?: string;
  dataBase64?: string;
  geminiRefs?: Record<string, GeminiRefRecord>;
}

export interface VerbatimTextChunk {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  charStart?: number;
  charEnd?: number;
  text: string;
}

export interface IssuedFileRefEvent {
  attachmentId: string;
  keyHint: string;
  uri: string;
  mimeType: string;
  expiresAt: string;
}

export function computeTextHash(text: string): string;
export function sanitizeChatFileEntries(rawFiles: unknown, nowMs?: number): ChatFileVaultEntry[];
export function chunkTextVerbatim(
  rawText: string,
  options?: { maxLines?: number; overlapLines?: number; maxChunkChars?: number }
): VerbatimTextChunk[];
export function extractFileLineRange(
  rawText: string,
  startLine?: number,
  endLine?: number,
  maxChars?: number,
  charOffset?: number
): {
  startLine: number;
  endLine: number;
  totalLines: number;
  charOffset?: number;
  nextCharOffset?: number;
  totalChars?: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  text: string;
};
export function lexicalScoreText(text: string, query: string): number;
export function findMatchingVaultFile(
  files: ChatFileVaultEntry[],
  target: string,
  chatMemoryNotes?: ChatMemoryNote[]
): ChatFileVaultEntry | null;
export function searchFileChunksHybrid(options: {
  files: ChatFileVaultEntry[];
  query: string;
  fileTarget?: string;
  geminiKeys?: string[];
  env?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  maxHits?: number;
}): Promise<{
  matches: Array<{
    fileId: string;
    fileName: string;
    startLine: number;
    endLine: number;
    totalLines: number;
    score: number;
    text: string;
  }>;
  searchedFiles: number;
  mode: string;
}>;
export function buildChatFileCatalogBlock(
  files: ChatFileVaultEntry[],
  chatMemoryNotes?: ChatMemoryNote[]
): string;
export function searchPastChatsCatalog(
  pastChats: unknown[],
  query: string,
  language?: string,
  activeChatId?: string
): Array<{
  chatId: string;
  title: string;
  language?: string;
  updatedAt?: string;
  rollingSummary?: string;
  matchingNotes: Array<{ kind: string; title: string; url?: string; summary: string }>;
}>;
export function executeChatFileTool(options: {
  name: string;
  args?: Record<string, unknown>;
  chatFiles?: ChatFileVaultEntry[];
  pastChats?: unknown[];
  chatMemoryNotes?: ChatMemoryNote[];
  activeChatId?: string;
  language?: string;
  geminiApiKey?: string;
  geminiKeys?: string[];
  env?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{
  result: Record<string, unknown>;
  recalledMediaParts?: Array<
    | { inlineData: { mimeType: string; data: string } }
    | { fileData: { mimeType: string; fileUri: string } }
  >;
  newFileRef?: IssuedFileRefEvent;
}>;
