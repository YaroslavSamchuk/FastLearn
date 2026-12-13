// language: TypeScript, file: src/lib/attachmentCache.ts, target: Web / Mobile Browser
import { ChatAttachmentPayload, IssuedFileRefEvent } from '../types.ts';

interface CachedAttachmentRecord {
  id: string;
  chatId: string;
  payload: ChatAttachmentPayload;
  sizeBytes: number;
  lastUsedAt: number;
}

const DB_NAME = 'fastlearn_attachment_vault';
const STORE_NAME = 'attachments';
const DB_VERSION = 1;
const DB_TIMEOUT_MS = 1_200;
const MAX_VAULT_BYTES = 200 * 1024 * 1024;
const memoryFallback = new Map<string, ChatAttachmentPayload>();
let dbPromise: Promise<IDBDatabase> | null = null;

function estimateBytes(payload: ChatAttachmentPayload): number {
  return (payload.dataBase64?.length ?? 0) + (payload.textContent?.length ?? 0) + 256;
}

function openVault(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise.catch(() => null);

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('chatId', 'chatId', { unique: false });
        store.createIndex('lastUsedAt', 'lastUsedAt', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed'));
  });

  return Promise.race([
    dbPromise.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), DB_TIMEOUT_MS))
  ]);
}

function runTx<T>(
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T | null> {
  return openVault().then((db) => {
    if (!db) return null;
    return new Promise<T | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, DB_TIMEOUT_MS);

      try {
        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);
        const req = executor(store);
        req.onsuccess = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(req.result ?? null);
        };
        req.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        };
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
  });
}

async function trimVaultIfNeeded(): Promise<void> {
  const all = await runTx<CachedAttachmentRecord[]>('readonly', (store) => store.getAll());
  if (!Array.isArray(all) || all.length === 0) return;

  let total = all.reduce((sum, item) => sum + (item.sizeBytes || 0), 0);
  if (total <= MAX_VAULT_BYTES) return;

  const sorted = all.slice().sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
  for (const item of sorted) {
    if (total <= MAX_VAULT_BYTES * 0.8) break;
    await runTx('readwrite', (store) => store.delete(item.id));
    memoryFallback.delete(item.id);
    total -= item.sizeBytes || 0;
  }
}

export async function saveCachedAttachment(
  id: string,
  chatId: string,
  payload: ChatAttachmentPayload
): Promise<void> {
  if (!id) return;
  const existing = memoryFallback.get(id);
  const mergedPayload: ChatAttachmentPayload = existing?.geminiRefs && !payload.geminiRefs
    ? { ...payload, geminiRefs: existing.geminiRefs }
    : payload;
  memoryFallback.set(id, mergedPayload);
  const record: CachedAttachmentRecord = {
    id,
    chatId,
    payload: mergedPayload,
    sizeBytes: estimateBytes(mergedPayload),
    lastUsedAt: Date.now()
  };
  await runTx('readwrite', (store) => store.put(record));
  void trimVaultIfNeeded();
}

export async function loadCachedAttachment(id: string): Promise<ChatAttachmentPayload | null> {
  if (!id) return null;
  const now = Date.now();
  const cleanRefs = (payload: ChatAttachmentPayload): ChatAttachmentPayload => {
    if (!payload.geminiRefs) return payload;
    const valid: NonNullable<ChatAttachmentPayload['geminiRefs']> = {};
    for (const [k, ref] of Object.entries(payload.geminiRefs)) {
      const exp = ref.expiresAt ? Date.parse(ref.expiresAt) : NaN;
      if (!Number.isFinite(exp) || exp > now + 60_000) {
        valid[k] = ref;
      }
    }
    if (Object.keys(valid).length === Object.keys(payload.geminiRefs).length) return payload;
    const updated = { ...payload };
    if (Object.keys(valid).length > 0) updated.geminiRefs = valid;
    else delete updated.geminiRefs;
    return updated;
  };

  const cachedMem = memoryFallback.get(id);
  if (cachedMem) return cleanRefs(cachedMem);

  const record = await runTx<CachedAttachmentRecord | undefined>('readonly', (store) => store.get(id));
  if (!record || !record.payload) return null;

  const cleaned = cleanRefs(record.payload);
  memoryFallback.set(id, cleaned);
  void runTx('readwrite', (store) =>
    store.put({ ...record, payload: cleaned, lastUsedAt: now })
  );
  return cleaned;
}

export async function saveAttachmentGeminiRefs(refs: IssuedFileRefEvent[]): Promise<void> {
  if (!Array.isArray(refs) || refs.length === 0) return;
  for (const ref of refs) {
    if (!ref?.attachmentId || !ref.keyHint || !ref.uri) continue;
    const existingPayload =
      memoryFallback.get(ref.attachmentId) ??
      (await runTx<CachedAttachmentRecord | undefined>('readonly', (store) => store.get(ref.attachmentId)))?.payload;
    if (!existingPayload) continue;
    const nextPayload: ChatAttachmentPayload = {
      ...existingPayload,
      geminiRefs: {
        ...(existingPayload.geminiRefs ?? {}),
        [ref.keyHint]: {
          uri: ref.uri,
          mimeType: ref.mimeType,
          expiresAt: ref.expiresAt
        }
      }
    };
    memoryFallback.set(ref.attachmentId, nextPayload);
    const record = await runTx<CachedAttachmentRecord | undefined>('readonly', (store) => store.get(ref.attachmentId));
    if (record) {
      await runTx('readwrite', (store) =>
        store.put({
          ...record,
          payload: nextPayload,
          lastUsedAt: Date.now()
        })
      );
    }
  }
}

export async function deleteChatCachedAttachments(chatId: string): Promise<void> {
  if (!chatId) return;
  const all = await runTx<CachedAttachmentRecord[]>('readonly', (store) => store.getAll());
  if (!Array.isArray(all)) return;
  for (const item of all) {
    if (item.chatId === chatId) {
      memoryFallback.delete(item.id);
      await runTx('readwrite', (store) => store.delete(item.id));
    }
  }
}
