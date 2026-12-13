import type { CompactSource, GeminiPart } from './historyCompactor.js';
import type { SearchCoordinator, TurnSearchBudget } from './searchRouter.js';

export const DEFAULT_GROQ_MODELS: string[];
export const DEFAULT_CEREBRAS_MODELS: string[];
export const DEFAULT_OPENROUTER_MODELS: string[];
export const DEFAULT_NVIDIA_MODELS: string[];
export const DEFAULT_MISTRAL_MODELS: string[];
export const DEFAULT_CLOUDFLARE_AI_MODELS: string[];

export interface OpenAIProviderTarget {
  id: string;
  label: string;
  endpoint: string;
  keys: string[];
  models: string[];
  extraHeaders: Record<string, string>;
}

export function getOpenAIProviderTargets(env?: Record<string, unknown>): OpenAIProviderTarget[];

export function convertGeminiToolsToOpenAI(
  declarations: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>
): Array<{
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}>;

export function buildOpenAIMessages(
  systemPrompt: string,
  contextTurns: Array<{ role: string; parts: GeminiPart[] }>
): Array<{
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}>;

export function stripThinkingTags(rawText: string): string;
export function getOpenAIReasoningParams(
  providerId: string,
  model: string,
  mode?: 'chat' | 'fast',
  thinkingMode?: 'auto' | 'minimal' | 'medium' | 'high' | string
): Record<string, unknown>;

export function runOpenAIChatCompletion(options: {
  targets: OpenAIProviderTarget[];
  systemPrompt: string;
  contextTurns: Array<{ role: string; parts: GeminiPart[] }>;
  toolDeclarations?: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
  enableTools?: boolean;
  thinkingMode?: 'auto' | 'minimal' | 'medium' | 'high' | string;
  activeChatId?: string;
  searchConfig?: {
    servers?: string[];
    apiKey?: string;
    coordinator?: SearchCoordinator;
  };
  turnBudget?: TurnSearchBudget;
  priorSearchResults?: unknown[];
  decisionApiKey?: string;
  deadline?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onMemoryTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  onFileTool?: (name: string, args: Record<string, unknown>) => Promise<{
    result: Record<string, unknown>;
    recalledMediaParts?: GeminiPart[];
  }>;
  onSearch?: (event: { tools: string[] }) => void;
  onSources?: (sources: CompactSource[]) => void;
  onStatus?: (status: {
    phase: 'thinking' | 'searching' | 'analyzing' | 'memory';
    tools?: string[];
    sources?: string[];
    count?: number;
  }) => void;
  onLog?: (event: string, data: Record<string, unknown>) => void;
}): Promise<{ ok: true; text: string; model: string; cachedTokens?: number } | { ok: false; error: string }>;

export function runOpenAITextCompletion(options: {
  targets: OpenAIProviderTarget[];
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; text: string; model?: string; failures: string[] }>;
