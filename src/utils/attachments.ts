// language: TypeScript, file: src/utils/attachments.ts, target: Web / Mobile Browser
import type { ChatAttachmentMeta, ChatAttachmentPayload } from '../types.ts';
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  isSupportedBinaryAttachmentMime
} from '../../server/historyCompactor.js';
import { MAX_VERBATIM_FILE_TEXT_CHARS } from '../../server/fileVault.js';
import {
  extractOfficeDocumentTextFromBuffer,
  isSupportedOfficeDocument
} from './officeParser.ts';

export const MAX_ATTACHMENTS = MAX_ATTACHMENTS_PER_MESSAGE;
const MAX_RAW_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_RAW_DOCUMENT_BYTES = 16 * 1024 * 1024;
const MAX_RAW_BINARY_BYTES = 8 * 1024 * 1024;
const MAX_RAW_TEXT_BYTES = 2 * 1024 * 1024;
const DIRECT_IMAGE_MAX_BYTES = 2_500_000;
const MAX_IMAGE_EDGE_PX = 3072;
const THUMB_EDGE_PX = 360;

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'json',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'html',
  'htm',
  'css',
  'xml',
  'yml',
  'yaml',
  'srt',
  'vtt',
  'log',
  'sql',
  'sh',
  'env',
  'ini',
  'toml',
  'tex',
  'bib',
  'rst',
  'adoc',
  'org',
  'c',
  'cpp',
  'h',
  'hpp',
  'java',
  'cs',
  'go',
  'rs',
  'php',
  'rb',
  'kt',
  'swift',
  'r',
  'conf',
  'cfg',
  'properties',
  'svg',
  'ics',
  'eml'
]);

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  xml: 'application/xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf'
};

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

function inferMimeType(file: File): string {
  const raw = (file.type || '').split(';')[0].trim().toLowerCase();
  if (raw && raw !== 'application/octet-stream') return raw;
  const ext = fileExtension(file.name);
  return EXT_TO_MIME[ext] || (TEXT_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream');
}

function isTextFile(file: File, mimeType: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  if (
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/typescript' ||
    mimeType === 'application/x-yaml'
  ) {
    return true;
  }
  return TEXT_EXTENSIONS.has(fileExtension(file.name));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function readFileBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Не вдалося декодувати зображення'));
    };
    img.src = url;
  });
}

function renderCanvasJpeg(
  img: HTMLImageElement,
  maxEdgePx: number,
  quality: number
): Promise<{ dataUrl: string; base64: string }> {
  const width = img.naturalWidth || img.width || 1;
  const height = img.naturalHeight || img.height || 1;
  const scale = Math.min(1, maxEdgePx / Math.max(width, height));
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas context unavailable');
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const comma = dataUrl.indexOf(',');
  return Promise.resolve({
    dataUrl,
    base64: comma === -1 ? '' : dataUrl.slice(comma + 1)
  });
}

export interface PreparedAttachment {
  meta: ChatAttachmentMeta;
  payload: ChatAttachmentPayload;
}

export async function prepareAttachmentsForSend(
  files: File[]
): Promise<{ items: PreparedAttachment[]; rejected: string[] }> {
  const items: PreparedAttachment[] = [];
  const rejected: string[] = [];

  for (const file of files.slice(0, MAX_ATTACHMENTS)) {
    const mimeType = inferMimeType(file);
    const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    try {
      if (mimeType.startsWith('image/')) {
        if (file.size > MAX_RAW_IMAGE_BYTES) {
          rejected.push(`${file.name} (> 16 МБ)`);
          continue;
        }
        const img = await loadImageElement(file);
        const maxEdge = Math.max(img.naturalWidth || 0, img.naturalHeight || 0);
        const thumb = await renderCanvasJpeg(img, THUMB_EDGE_PX, 0.72);

        const canKeepOriginal =
          file.size <= DIRECT_IMAGE_MAX_BYTES &&
          maxEdge <= MAX_IMAGE_EDGE_PX &&
          /^image\/(jpeg|png|webp|gif)$/.test(mimeType);

        let finalMime = mimeType;
        let finalBase64 = '';
        if (canKeepOriginal) {
          finalBase64 = await readFileBase64(file);
        } else {
          let encoded = await renderCanvasJpeg(img, MAX_IMAGE_EDGE_PX, 0.85);
          if (encoded.base64.length > 1_400_000) {
            encoded = await renderCanvasJpeg(img, 1280, 0.75);
          }
          finalMime = 'image/jpeg';
          finalBase64 = encoded.base64;
        }

        items.push({
          meta: {
            id,
            name: file.name,
            mimeType: finalMime,
            size: file.size,
            previewDataUrl: thumb.dataUrl
          },
          payload: {
            name: file.name,
            mimeType: finalMime,
            size: file.size,
            dataBase64: finalBase64
          }
        });
        continue;
      }

      if (isTextFile(file, mimeType)) {
        if (file.size > MAX_RAW_TEXT_BYTES) {
          rejected.push(`${file.name} (> 2 МБ тексту)`);
          continue;
        }
        const rawText = await file.text();
        if (!rawText.trim()) {
          rejected.push(`${file.name} (порожній)`);
          continue;
        }
        const storedText =
          rawText.length > MAX_VERBATIM_FILE_TEXT_CHARS
            ? rawText.slice(0, MAX_VERBATIM_FILE_TEXT_CHARS)
            : rawText;
        items.push({
          meta: {
            id,
            name: file.name,
            mimeType,
            size: file.size,
            textExcerpt: storedText.trim().slice(0, 200)
          },
          payload: {
            name: file.name,
            mimeType,
            size: file.size,
            textContent: storedText
          }
        });
        continue;
      }

      if (isSupportedOfficeDocument(file.name, mimeType)) {
        if (file.size > MAX_RAW_DOCUMENT_BYTES) {
          rejected.push(`${file.name} (> 16 МБ)`);
          continue;
        }
        const buffer = await file.arrayBuffer();
        const extractedText = await extractOfficeDocumentTextFromBuffer(file.name, mimeType, buffer);
        if (!extractedText.trim()) {
          rejected.push(`${file.name} (порожній або без тексту)`);
          continue;
        }
        const storedText =
          extractedText.length > MAX_VERBATIM_FILE_TEXT_CHARS
            ? extractedText.slice(0, MAX_VERBATIM_FILE_TEXT_CHARS)
            : extractedText;
        items.push({
          meta: {
            id,
            name: file.name,
            mimeType,
            size: file.size,
            textExcerpt: storedText.trim().slice(0, 200)
          },
          payload: {
            name: file.name,
            mimeType,
            size: file.size,
            textContent: storedText
          }
        });
        continue;
      }

      if (isSupportedBinaryAttachmentMime(mimeType)) {
        if (file.size > MAX_RAW_BINARY_BYTES) {
          rejected.push(`${file.name} (> 8 МБ)`);
          continue;
        }
        const dataBase64 = await readFileBase64(file);
        items.push({
          meta: {
            id,
            name: file.name,
            mimeType,
            size: file.size
          },
          payload: {
            name: file.name,
            mimeType,
            size: file.size,
            dataBase64
          }
        });
        continue;
      }

      rejected.push(`${file.name} (формат не підтримується)`);
    } catch {
      rejected.push(`${file.name} (помилка читання)`);
    }
  }

  return { items, rejected };
}

export function payloadFromMetaFallback(meta: ChatAttachmentMeta): ChatAttachmentPayload | null {
  if (meta.previewDataUrl && meta.previewDataUrl.startsWith('data:image/')) {
    const match = meta.previewDataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (match) {
      return {
        name: meta.name,
        mimeType: match[1].toLowerCase(),
        size: meta.size,
        dataBase64: match[2]
      };
    }
  }
  if (meta.textExcerpt) {
    return {
      name: meta.name,
      mimeType: meta.mimeType,
      size: meta.size,
      textContent: meta.textExcerpt
    };
  }
  return null;
}
