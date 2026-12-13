// language: TypeScript, file: src/utils/officeParser.ts, target: Web / Mobile Browser & Node.js

const TEXT_DECODER = new TextDecoder('utf-8');

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0'
};

export const OFFICE_DOCUMENT_EXTENSIONS = new Set(['docx', 'pptx', 'xlsx', 'odt', 'rtf']);

export function isSupportedOfficeDocument(fileName: string, mimeType: string): boolean {
  const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (
    normalizedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    normalizedMime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    normalizedMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    normalizedMime === 'application/vnd.oasis.opendocument.text' ||
    normalizedMime === 'application/rtf' ||
    normalizedMime === 'text/rtf'
  ) {
    return true;
  }
  const dot = fileName.lastIndexOf('.');
  const ext = dot === -1 ? '' : fileName.slice(dot + 1).toLowerCase();
  return OFFICE_DOCUMENT_EXTENSIONS.has(ext);
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_XML_ENTITIES) return NAMED_XML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const buffer = await new Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }
  throw new Error('DecompressionStream unavailable');
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function findEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts named XML/data entries from a ZIP buffer using Central Directory offsets
 * so streaming-written DOCX/PPTX/XLSX archives (with zeroed local sizes) unpack reliably.
 */
export async function unzipMatchingEntries(
  buffer: ArrayBuffer,
  predicate: (entryName: string) => boolean
): Promise<Map<string, Uint8Array>> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, Uint8Array>();

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset === -1) {
    throw new Error('Некоректний ZIP/Office-архів');
  }

  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  const centralDirEnd = Math.min(bytes.length, centralDirOffset + centralDirSize);

  const targets: ZipEntry[] = [];
  let cursor = centralDirOffset;
  while (cursor + 46 <= centralDirEnd) {
    const sig = view.getUint32(cursor, true);
    if (sig !== 0x02014b50) break;

    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = Math.min(bytes.length, nameStart + nameLen);
    const name = TEXT_DECODER.decode(bytes.subarray(nameStart, nameEnd));

    if (predicate(name)) {
      targets.push({ name, method, compressedSize, localHeaderOffset });
    }

    cursor = nameEnd + extraLen + commentLen;
  }

  for (const entry of targets) {
    const lh = entry.localHeaderOffset;
    if (lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) continue;
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = Math.min(bytes.length, dataStart + entry.compressedSize);
    if (dataStart > bytes.length || dataEnd < dataStart) continue;

    const slice = bytes.subarray(dataStart, dataEnd);
    if (entry.method === 0) {
      out.set(entry.name, slice);
    } else if (entry.method === 8) {
      const inflated = await inflateRawBytes(slice);
      out.set(entry.name, inflated);
    }
  }

  return out;
}

function normalizeParagraphLines(rawText: string): string {
  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractDocxXmlText(xml: string): string {
  const tokenRe =
    /<\/?w:tbl\b[^>]*>|<\/?w:tr\b[^>]*>|<\/?w:tc\b[^>]*>|<w:p\b[^>]*>|<\/w:p>|<w:br\b[^>]*\/?>|<w:cr\b[^>]*\/?>|<w:tab\b[^>]*\/?>|<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|<w:delText(?:\s+[^>]*)?>[\s\S]*?<\/w:delText>/gi;

  const chunks: string[] = [];
  let inTable = false;
  let cellParts: string[] = [];
  let rowCells: string[] = [];
  let inCell = false;

  const pushText = (txt: string) => {
    if (inCell) cellParts.push(txt);
    else chunks.push(txt);
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(xml)) !== null) {
    const token = match[0];
    const lowerToken = token.toLowerCase();
    if (/^<w:t(?:\s|>)/i.test(token)) {
      pushText(decodeXmlEntities(match[1] ?? ''));
    } else if (lowerToken.startsWith('<w:deltext')) {
      // Ignore deleted tracked changes so accepted document text stays accurate.
    } else if (lowerToken.startsWith('<w:tab')) {
      pushText('\t');
    } else if (lowerToken.startsWith('<w:br') || lowerToken.startsWith('<w:cr')) {
      pushText('\n');
    } else if (/^<w:tbl(?:\s|>)/i.test(token)) {
      inTable = true;
      chunks.push('\n');
    } else if (lowerToken === '</w:tbl>') {
      inTable = false;
      chunks.push('\n');
    } else if (/^<w:tr(?:\s|>)/i.test(token)) {
      rowCells = [];
    } else if (lowerToken === '</w:tr>') {
      if (rowCells.length > 0) {
        chunks.push(`${rowCells.join(' | ')}\n`);
      }
      rowCells = [];
    } else if (/^<w:tc(?:\s|>)/i.test(token)) {
      inCell = true;
      cellParts = [];
    } else if (lowerToken === '</w:tc>') {
      inCell = false;
      const cellText = cellParts.join('').replace(/\s+/g, ' ').trim();
      rowCells.push(cellText);
      cellParts = [];
    } else if (lowerToken === '</w:p>') {
      if (inTable && inCell) {
        if (cellParts.length > 0 && !cellParts[cellParts.length - 1]?.endsWith(' ')) {
          cellParts.push(' ');
        }
      } else {
        chunks.push('\n');
      }
    }
  }

  return normalizeParagraphLines(chunks.join(''));
}

export function extractPptxXmlText(xml: string): string {
  const tokenRe = /<\/a:p>|<a:br\b[^>]*\/?>|<a:t(?:\s+[^>]*)?>([\s\S]*?)<\/a:t>/gi;
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(xml)) !== null) {
    const token = match[0];
    const lowerToken = token.toLowerCase();
    if (/^<a:t(?:\s|>)/i.test(token)) {
      out.push(decodeXmlEntities(match[1] ?? ''));
    } else if (lowerToken === '</a:p>' || lowerToken.startsWith('<a:br')) {
      out.push('\n');
    }
  }
  return normalizeParagraphLines(out.join(''));
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  const tRe = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const body = siMatch[1] ?? '';
    const parts: string[] = [];
    let tMatch: RegExpExecArray | null;
    tRe.lastIndex = 0;
    while ((tMatch = tRe.exec(body)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ''));
    }
    out.push(parts.join(''));
  }
  return out;
}

export function extractXlsxSheetText(xml: string, sharedStrings: string[]): string {
  const rows: string[] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowBody = rowMatch[1] ?? '';
    const cells: string[] = [];
    let cellMatch: RegExpExecArray | null;
    cellRe.lastIndex = 0;
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cellMatch[1] ?? '';
      const cellBody = cellMatch[2] ?? '';
      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';
      if (cellType === 'inlineStr') {
        const inlineMatch = cellBody.match(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/i);
        val = inlineMatch ? decodeXmlEntities(inlineMatch[1] ?? '') : '';
      } else {
        const vMatch = cellBody.match(/<v>([\s\S]*?)<\/v>/i);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawVal, 10);
          val = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : rawVal;
        } else {
          val = rawVal;
        }
      }
      if (val.trim()) cells.push(val.replace(/\s+/g, ' ').trim());
    }
    if (cells.length > 0) rows.push(cells.join(' | '));
  }
  return rows.join('\n').trim();
}

export function extractOdtXmlText(xml: string): string {
  const withBreaks = xml
    .replace(/<text:tab\b[^>]*\/?>/gi, '\t')
    .replace(/<text:line-break\b[^>]*\/?>/gi, '\n')
    .replace(/<\/text:(?:p|h)>/gi, '\n')
    .replace(/<\/table:table-row>/gi, '\n')
    .replace(/<\/table:table-cell>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return normalizeParagraphLines(decodeXmlEntities(withBreaks));
}

export function extractRtfText(rawRtf: string): string {
  let out = '';
  let depth = 0;
  let skipDepth = Infinity;
  const ignoredGroups = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'header',
    'footer'
  ]);

  let i = 0;
  while (i < rawRtf.length) {
    const ch = rawRtf[i];
    if (ch === '{') {
      depth += 1;
      i += 1;
      const ahead = rawRtf.slice(i, i + 24);
      const groupMatch = ahead.match(/^\\\*?\\([a-z]+)/i) || ahead.match(/^\\([a-z]+)/i);
      if (groupMatch && ignoredGroups.has(groupMatch[1].toLowerCase()) && skipDepth === Infinity) {
        skipDepth = depth;
      }
      continue;
    }
    if (ch === '}') {
      if (depth === skipDepth) skipDepth = Infinity;
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth >= skipDepth) {
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = rawRtf[i + 1];
      if (!next) break;
      if (next === '\\' || next === '{' || next === '}') {
        out += next;
        i += 2;
        continue;
      }
      if (next === "'") {
        const hex = rawRtf.slice(i + 2, i + 4);
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code)) out += String.fromCharCode(code);
        i += 4;
        continue;
      }
      const ctrlMatch = rawRtf.slice(i + 1).match(/^([a-z]+)(-?\d+)?[ ]?/i);
      if (ctrlMatch) {
        const word = ctrlMatch[1].toLowerCase();
        const arg = ctrlMatch[2];
        i += 1 + ctrlMatch[0].length;
        if (word === 'par' || word === 'line') out += '\n';
        else if (word === 'tab') out += '\t';
        else if (word === 'u' && arg !== undefined) {
          const code = Number.parseInt(arg, 10);
          out += String.fromCodePoint(code < 0 ? code + 65536 : code);
          if (rawRtf[i] === '?') i += 1;
        }
        continue;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  return normalizeParagraphLines(out);
}

function numericSortByPath(a: string, b: string): number {
  const numA = Number(a.match(/(\d+)\.xml$/i)?.[1] ?? 0);
  const numB = Number(b.match(/(\d+)\.xml$/i)?.[1] ?? 0);
  return numA - numB || a.localeCompare(b);
}

export async function extractOfficeDocumentTextFromBuffer(
  fileName: string,
  mimeType: string,
  buffer: ArrayBuffer
): Promise<string> {
  const ext = fileExtension(fileName);
  const normMime = String(mimeType || '').toLowerCase();

  if (ext === 'rtf' || normMime.includes('rtf')) {
    return extractRtfText(TEXT_DECODER.decode(new Uint8Array(buffer)));
  }

  if (ext === 'docx' || normMime.includes('wordprocessingml')) {
    const entries = await unzipMatchingEntries(buffer, (name) =>
      /^word\/(document|header\d+|footer\d+|footnotes|endnotes)\.xml$/i.test(name)
    );
    const parts: string[] = [];
    const docBytes = entries.get('word/document.xml');
    if (docBytes) {
      const bodyText = extractDocxXmlText(TEXT_DECODER.decode(docBytes));
      if (bodyText) parts.push(bodyText);
    }
    for (const key of Array.from(entries.keys()).sort()) {
      if (key.toLowerCase() === 'word/document.xml') continue;
      const bytes = entries.get(key);
      if (!bytes) continue;
      const extraText = extractDocxXmlText(TEXT_DECODER.decode(bytes));
      if (extraText) parts.push(extraText);
    }
    return normalizeParagraphLines(parts.join('\n\n'));
  }

  if (ext === 'pptx' || normMime.includes('presentationml')) {
    const entries = await unzipMatchingEntries(buffer, (name) =>
      /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/i.test(name)
    );
    const slideKeys = Array.from(entries.keys())
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort(numericSortByPath);

    const sections: string[] = [];
    for (const slideKey of slideKeys) {
      const slideNum = slideKey.match(/slide(\d+)\.xml$/i)?.[1] ?? '';
      const slideBytes = entries.get(slideKey);
      const slideText = slideBytes ? extractPptxXmlText(TEXT_DECODER.decode(slideBytes)) : '';
      const notesBytes = entries.get(`ppt/notesSlides/notesSlide${slideNum}.xml`);
      const notesText = notesBytes ? extractPptxXmlText(TEXT_DECODER.decode(notesBytes)) : '';
      if (slideText || notesText) {
        sections.push(
          `[Slide ${slideNum}]\n${[slideText, notesText ? `Notes: ${notesText}` : ''].filter(Boolean).join('\n')}`
        );
      }
    }
    return normalizeParagraphLines(sections.join('\n\n'));
  }

  if (ext === 'xlsx' || normMime.includes('spreadsheetml')) {
    const entries = await unzipMatchingEntries(buffer, (name) =>
      /^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/i.test(name)
    );
    const sharedBytes = entries.get('xl/sharedStrings.xml');
    const sharedStrings = sharedBytes ? parseSharedStrings(TEXT_DECODER.decode(sharedBytes)) : [];
    const sheetKeys = Array.from(entries.keys())
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort(numericSortByPath);

    const sections: string[] = [];
    for (const sheetKey of sheetKeys) {
      const num = sheetKey.match(/sheet(\d+)\.xml$/i)?.[1] ?? '';
      const sheetBytes = entries.get(sheetKey);
      if (!sheetBytes) continue;
      const sheetText = extractXlsxSheetText(TEXT_DECODER.decode(sheetBytes), sharedStrings);
      if (sheetText) sections.push(`[Sheet ${num}]\n${sheetText}`);
    }
    return normalizeParagraphLines(sections.join('\n\n'));
  }

  if (ext === 'odt' || normMime.includes('opendocument.text')) {
    const entries = await unzipMatchingEntries(buffer, (name) => name.toLowerCase() === 'content.xml');
    const contentBytes = entries.get('content.xml');
    return contentBytes ? extractOdtXmlText(TEXT_DECODER.decode(contentBytes)) : '';
  }

  throw new Error('Непідтримуваний формат документа');
}
