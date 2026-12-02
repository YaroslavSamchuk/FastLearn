export const MAX_FACT_CHARS: number;
export const MAX_FACTS_PER_SCOPE: number;
export const MAX_CHAT_THINKING_TOKENS: number;
export const DEFAULT_GEMINI_MODEL_LIST: string[];
export const DEFAULT_GEMINI_MODELS: string;
export const USER_DAILY_MESSAGE_LIMIT: number;
export const USER_QUOTA_RESET_MS: number;
export const CHAT_MODEL_QUOTA_TIERS: Array<{
  name: string;
  limit: number;
  models: string[];
}>;

export function normalizeServerQuota(
  rawQuota: { remaining?: number; limit?: number; resetAt?: string } | null | undefined,
  now?: number
): { remaining: number; limit: number; resetAt: string; reset: boolean };

export function getQuotaUsedInWindow(quota: { remaining?: number; limit?: number } | null | undefined): number;

export function selectChatModelsForUsage(
  models?: string[] | string,
  usedInWindow?: number,
  options?: { hasBinaryAttachments?: boolean; hasNonImageBinary?: boolean }
): string[];

export function getFastModelCandidates(models?: string[] | string, limit?: number): string[];

export function getThinkingConfig(model: string): {
  thinkingLevel: 'minimal' | 'low' | 'medium';
  thinkingBudget?: never;
} | {
  thinkingBudget: number;
  thinkingLevel?: never;
} | null;

export function getFastThinkingConfig(model: string): {
  thinkingLevel: 'minimal' | 'low';
  thinkingBudget?: never;
} | {
  thinkingBudget: number;
  thinkingLevel?: never;
} | null;

export function getModelRoundTimeoutMs(
  model: string,
  round?: number,
  hasMoreModels?: boolean,
  hasBinaryAttachments?: boolean
): number;

export function getChatLanguageInstruction(language: 'da' | 'en'): string;

export const MEMORY_TOOL_DECLARATIONS: Array<{
  name: 'save_memory' | 'update_memory' | 'forget_memory';
  description: string;
  parameters: Record<string, unknown>;
}>;

export const SEARCH_TOOL_DECLARATIONS: Array<{
  name:
    | 'web_search'
    | 'media_search'
    | 'wiki_search'
    | 'wiki_page'
    | 'news_search'
    | 'fetch_url'
    | 'research_topic';
  description: string;
  parameters: Record<string, unknown>;
}>;

export const ALL_TOOL_DECLARATIONS: Array<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}>;

export const BASE_PROMPTS: Record<'da' | 'en', string>;

export function buildSystemPrompt(
  language?: 'da' | 'en',
  userMemories?: { global?: string[]; da?: string[]; en?: string[] } | null,
  enableTools?: boolean
): string;

export function buildPrimingAcknowledgement(language?: 'da' | 'en'): string;
export function lockLatestUserMessage(content: string, language: 'da' | 'en'): string;
