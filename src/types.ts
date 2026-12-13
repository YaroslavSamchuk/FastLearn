export type Language = 'da' | 'en';
export type ThinkingMode = 'auto' | 'minimal' | 'medium' | 'high';
export type VoiceMap = Record<Language, string>;
export type PlaybackSpeedsTuple = [number, number, number];
export type PlaybackSpeedMap = Record<Language, PlaybackSpeedsTuple>;

export interface UserMemories {
  global: string[];
  da: string[];
  en: string[];
}

export interface MemoryToolEvent {
  action: 'save' | 'update' | 'forget';
  scope: keyof UserMemories;
  fact: string;
  previousFact?: string;
}

export interface User {
  id: string;
  name: string;
  email: string;
  avatar: string;
  currentLanguage: Language;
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

export interface Chat {
  _id: string;
  userId: string;
  language: Language;
  title: string;
  createdAt: string;
  updatedAt: string;
  memory?: ChatContextMemory;
}

export interface CompactSource {
  site: string;
  title: string;
  url?: string;
  note?: string;
}

export interface ChatAttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  previewDataUrl?: string;
  textExcerpt?: string;
}

export interface GeminiRefRecord {
  uri: string;
  mimeType: string;
  expiresAt?: string;
}

export interface IssuedFileRefEvent {
  attachmentId: string;
  keyHint: string;
  uri: string;
  mimeType: string;
  expiresAt: string;
}

export interface ChatAttachmentPayload {
  name: string;
  mimeType: string;
  size: number;
  dataBase64?: string;
  textContent?: string;
  geminiRefs?: Record<string, GeminiRefRecord>;
}

export interface ChatFileVaultPayload {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt?: string;
  summary?: string;
  inActiveWindow?: boolean;
  textContent?: string;
  dataBase64?: string;
  geminiRefs?: Record<string, GeminiRefRecord>;
}

export interface Message {
  _id?: string;
  chatId: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  sources?: CompactSource[];
  attachments?: ChatAttachmentMeta[];
}

export interface WordVaultItem {
  _id?: string;
  phrase: string;
  translation: string;
  ipa: string;
  language: Language;
  createdAt: string;
}

export interface Quota {
  remaining: number;
  limit: number;
  resetAt: string;
}

export interface AppData {
  ownerId?: string | null;
  chats: Chat[];
  messages: Record<string, Message[]>;
  words: WordVaultItem[];
  memories: UserMemories;
  quota: Quota;
  activeChatId: Record<Language, string | null>;
  voices: VoiceMap;
  playbackSpeeds: PlaybackSpeedMap;
}

export interface SelectionData {
  id: number;
  text: string;
  x: number;
  y: number;
  anchorTop: number;
  anchorBottom: number;
  placement: 'top' | 'bottom';
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
  sources?: CompactSource[];
  attachments?: ChatAttachmentPayload[];
}

declare global {
  interface ImportMeta {
    readonly env: Record<string, string | boolean | undefined>;
  }
}
