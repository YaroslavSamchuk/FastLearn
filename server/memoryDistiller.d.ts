import type { ChatAttachmentPayload, ChatContextMemory, ChatMemoryNote } from './historyCompactor.js';
import type { OpenAIProviderTarget } from './openaiCompat.js';

export function distillChatTurnMemory(options: {
  userContent?: string;
  attachments?: ChatAttachmentPayload[];
  assistantReply?: string;
  searchResults?: unknown[];
  overflowMessages?: Array<{ role: string; content: string; attachments?: unknown[] }>;
  existingMemory?: ChatContextMemory;
  geminiKeys?: string[];
  geminiModels?: string[];
  openAiTargets?: OpenAIProviderTarget[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowIso?: string;
}): Promise<{ notes: ChatMemoryNote[]; rollingSummary?: string } | null>;
