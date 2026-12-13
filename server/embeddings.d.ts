export function cosineSimilarity(vecA: number[], vecB: number[]): number;

export function embedTexts(options: {
  texts: string[];
  cacheKey?: string;
  geminiKeys?: string[];
  env?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<number[][] | null>;
