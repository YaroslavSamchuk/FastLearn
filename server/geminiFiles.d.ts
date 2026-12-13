export interface GeminiUploadedFileRef {
  uri: string;
  mimeType: string;
  expiresAt: string;
  keyHint: string;
  name?: string;
}

export function fingerprintApiKey(apiKey: string): string;
export function hashAffinityKey(value: string): number;
export function selectStickyKeyOrder<T>(items: T[], affinityKey?: string): T[];
export function base64ToUint8Array(base64: string): Uint8Array;
export function uploadGeminiFile(options: {
  apiKey: string;
  mimeType: string;
  fileName?: string;
  dataBase64: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<GeminiUploadedFileRef | null>;
