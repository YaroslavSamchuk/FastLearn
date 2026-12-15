// language: TypeScript, file: src/utils/markdown.ts, target: Web / Mobile Browser

export interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  highlight?: boolean;
  code?: boolean;
  small?: boolean;
  sub?: boolean;
  sup?: boolean;
  linkHref?: string;
}

export interface WordToken {
  index: number;
  text: string;
  separator: string;
  isBold?: boolean;
  isItalic?: boolean;
  style?: InlineStyle;
}

export type InlinePart =
  | {
      kind: 'token';
      token: WordToken;
      style: InlineStyle;
    }
  | {
      kind: 'space';
      text: string;
    }
  | {
      kind: 'break';
    };

export type InlineRun =
  | {
      kind: 'leaf';
      part: InlinePart;
    }
  | {
      kind: 'code_span';
      parts: InlinePart[];
    }
  | {
      kind: 'highlight_span';
      parts: InlinePart[];
    }
  | {
      kind: 'link';
      href: string;
      parts: InlinePart[];
    };

export interface MarkdownListItem {
  checked: boolean | null;
  parts: InlineRun[];
  children: MarkdownBlock[];
}

export type CalloutVariant = 'note' | 'tip' | 'important' | 'warning';

export type MarkdownBlock =
  | {
      kind: 'heading';
      level: 1 | 2 | 3 | 4;
      parts: InlineRun[];
    }
  | {
      kind: 'subtext';
      parts: InlineRun[];
    }
  | {
      kind: 'paragraph';
      parts: InlineRun[];
    }
  | {
      kind: 'hr';
    }
  | {
      kind: 'code_block';
      language: string;
      code: string;
    }
  | {
      kind: 'blockquote';
      blocks: MarkdownBlock[];
    }
  | {
      kind: 'callout';
      variant: CalloutVariant;
      title: string;
      blocks: MarkdownBlock[];
    }
  | {
      kind: 'list';
      ordered: boolean;
      start: number;
      items: MarkdownListItem[];
    }
  | {
      kind: 'table';
      alignments: Array<'left' | 'center' | 'right'>;
      headers: InlineRun[][];
      rows: InlineRun[][][];
    };

export interface ParsedMarkdownDocument {
  blocks: MarkdownBlock[];
  tokens: WordToken[];
}

interface TokenCursor {
  tokens: WordToken[];
  flowPreviousToken: WordToken | null;
}

const CALLOUT_LABELS: Record<CalloutVariant, string> = {
  note: 'Примітка',
  tip: 'Порада',
  important: 'Важливо',
  warning: 'Увага'
};

function createCursor(): TokenCursor {
  return {
    tokens: [],
    flowPreviousToken: null
  };
}

function resetFlowSeparator(cursor: TokenCursor): void {
  cursor.flowPreviousToken = null;
}

export function isSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function appendTextWithWords(
  text: string,
  style: InlineStyle,
  out: InlinePart[],
  cursor: TokenCursor
): void {
  if (!text) return;

  const leadingSpace = text.match(/^\s+/)?.[0] ?? '';
  if (leadingSpace) {
    out.push({ kind: 'space', text: leadingSpace });
    if (cursor.flowPreviousToken) {
      cursor.flowPreviousToken.separator += leadingSpace;
    }
  }

  const wordPattern = /(\S+)(\s*)/g;
  let match: RegExpExecArray | null;
  while ((match = wordPattern.exec(text)) !== null) {
    const word = match[1];
    const trailing = match[2] || '';
    if (!word) continue;

    const token: WordToken = {
      index: cursor.tokens.length,
      text: word,
      separator: trailing,
      ...(style.bold ? { isBold: true } : {}),
      ...(style.italic ? { isItalic: true } : {}),
      ...(Object.keys(style).length > 0 ? { style: { ...style } } : {})
    };
    cursor.tokens.push(token);
    cursor.flowPreviousToken = token;
    out.push({ kind: 'token', token, style: { ...style } });
    if (trailing) {
      out.push({ kind: 'space', text: trailing });
    }
  }
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{L}\p{N}_]/u.test(ch));
}

function findClosingDelimiter(
  source: string,
  startFrom: number,
  delimiter: string,
  allowSingleWordBoundaryCheck = false
): number {
  let idx = startFrom;
  while (idx <= source.length - delimiter.length) {
    if (source[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (source[idx] === '`') {
      const closeTick = source.indexOf('`', idx + 1);
      if (closeTick !== -1) {
        idx = closeTick + 1;
        continue;
      }
    }
    if (source.startsWith(delimiter, idx)) {
      // Ensure content isn't empty or purely whitespace on the inside
      if (idx > startFrom) {
        const prevChar = source[idx - 1];
        const nextChar = source[idx + delimiter.length];
        if (!/\s/.test(prevChar)) {
          if (delimiter.length === 1 && delimiter === '*') {
            // Avoid matching ** when looking for closing *
            if (source[idx + 1] === '*') {
              idx += 2;
              continue;
            }
          }
          if (allowSingleWordBoundaryCheck && isWordChar(nextChar)) {
            idx += 1;
            continue;
          }
          return idx;
        }
      }
    }
    idx += 1;
  }
  return -1;
}

function findClosingInlineCode(source: string, tickStart: number, tickLen: number): number {
  let idx = tickStart + tickLen;
  while (idx < source.length) {
    if (source[idx] === '`') {
      let run = 0;
      while (source[idx + run] === '`') run += 1;
      if (run === tickLen) {
        return idx;
      }
      idx += run;
      continue;
    }
    idx += 1;
  }
  return -1;
}

function findMatchingInlineLink(source: string, openBracket: number): {
  labelRaw: string;
  href: string;
  endIndex: number;
} | null {
  let depth = 1;
  let idx = openBracket + 1;
  while (idx < source.length && depth > 0) {
    if (source[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (source[idx] === '[') depth += 1;
    else if (source[idx] === ']') depth -= 1;
    idx += 1;
  }
  if (depth !== 0) return null;

  const closeBracket = idx - 1;
  if (source[closeBracket + 1] !== '(') return null;

  let parenDepth = 1;
  let urlIdx = closeBracket + 2;
  while (urlIdx < source.length && parenDepth > 0) {
    if (source[urlIdx] === '\\') {
      urlIdx += 2;
      continue;
    }
    if (source[urlIdx] === '(') parenDepth += 1;
    else if (source[urlIdx] === ')') parenDepth -= 1;
    urlIdx += 1;
  }
  if (parenDepth !== 0) return null;

  const rawInnerUrl = source.slice(closeBracket + 2, urlIdx - 1).trim();
  const unwrapped =
    rawInnerUrl.startsWith('<') && rawInnerUrl.endsWith('>')
      ? rawInnerUrl.slice(1, -1)
      : rawInnerUrl.split(/\s+/)[0];
  const safeHref = isSafeHttpUrl(unwrapped);
  if (!safeHref) return null;

  return {
    labelRaw: source.slice(openBracket + 1, closeBracket),
    href: safeHref,
    endIndex: urlIdx
  };
}

const ALLOWED_INLINE_TAGS: Record<string, Partial<InlineStyle>> = {
  strong: { bold: true },
  b: { bold: true },
  em: { italic: true },
  i: { italic: true },
  del: { strike: true },
  s: { strike: true },
  u: { underline: true },
  mark: { highlight: true },
  small: { small: true },
  sub: { sub: true },
  sup: { sup: true },
  code: { code: true }
};

function parseInlineSegment(
  source: string,
  baseStyle: InlineStyle,
  cursor: TokenCursor,
  outRuns: InlineRun[]
): void {
  let i = 0;
  let plainBuffer = '';

  const flushPlain = () => {
    if (!plainBuffer) return;
    const parts: InlinePart[] = [];
    appendTextWithWords(plainBuffer, baseStyle, parts, cursor);
    for (const part of parts) {
      outRuns.push({ kind: 'leaf', part });
    }
    plainBuffer = '';
  };

  while (i < source.length) {
    const ch = source[i];

    // Hard line break inside text
    if (ch === '\n') {
      flushPlain();
      outRuns.push({ kind: 'leaf', part: { kind: 'break' } });
      if (cursor.flowPreviousToken) {
        cursor.flowPreviousToken.separator += '\n';
      }
      i += 1;
      continue;
    }

    // Backslash escape for punctuation
    if (ch === '\\' && i + 1 < source.length && /[\\`*_{}[\]()#+\-.!~=|<>]/.test(source[i + 1])) {
      plainBuffer += source[i + 1];
      i += 2;
      continue;
    }

    // Safe inline HTML tags (<small>, <sub>, <sup>, <u>, <mark>, <strong>, <em>, <del>, <s>, <br>)
    if (ch === '<') {
      const brMatch = source.slice(i).match(/^<br\s*\/?>/i);
      if (brMatch) {
        flushPlain();
        outRuns.push({ kind: 'leaf', part: { kind: 'break' } });
        if (cursor.flowPreviousToken) {
          cursor.flowPreviousToken.separator += '\n';
        }
        i += brMatch[0].length;
        continue;
      }

      const tagMatch = source.slice(i).match(/^<([a-z]{1,8})>/i);
      if (tagMatch) {
        const tagName = tagMatch[1].toLowerCase();
        const styleDelta = ALLOWED_INLINE_TAGS[tagName];
        if (styleDelta) {
          const closeTag = `</${tagName}>`;
          const closeIdx = source.toLowerCase().indexOf(closeTag, i + tagMatch[0].length);
          if (closeIdx !== -1) {
            flushPlain();
            const inner = source.slice(i + tagMatch[0].length, closeIdx);
            const nextStyle: InlineStyle = { ...baseStyle, ...styleDelta };
            if (tagName === 'code') {
              const codeParts: InlinePart[] = [];
              appendTextWithWords(inner, nextStyle, codeParts, cursor);
              if (codeParts.length > 0) {
                outRuns.push({ kind: 'code_span', parts: codeParts });
              }
            } else if (tagName === 'mark') {
              const markRuns: InlineRun[] = [];
              parseInlineSegment(inner, nextStyle, cursor, markRuns);
              const collected = flattenLeafParts(markRuns);
              if (collected.length > 0) {
                outRuns.push({ kind: 'highlight_span', parts: collected });
              }
            } else {
              parseInlineSegment(inner, nextStyle, cursor, outRuns);
            }
            i = closeIdx + closeTag.length;
            continue;
          }
        }
      }
    }

    // Inline code (`...` or ``...``)
    if (ch === '`') {
      let tickLen = 0;
      while (source[i + tickLen] === '`') tickLen += 1;
      const closeIdx = findClosingInlineCode(source, i, tickLen);
      if (closeIdx !== -1) {
        const inner = source.slice(i + tickLen, closeIdx);
        const trimmedCode = inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim()
          ? inner.slice(1, -1)
          : inner;
        if (trimmedCode) {
          flushPlain();
          const parts: InlinePart[] = [];
          appendTextWithWords(trimmedCode, { ...baseStyle, code: true }, parts, cursor);
          if (parts.length > 0) {
            outRuns.push({ kind: 'code_span', parts });
          }
          i = closeIdx + tickLen;
          continue;
        }
      }
    }

    // Links [text](https://...)
    if (ch === '[') {
      const link = findMatchingInlineLink(source, i);
      if (link) {
        flushPlain();
        const linkRuns: InlineRun[] = [];
        parseInlineSegment(
          link.labelRaw,
          { ...baseStyle, linkHref: link.href },
          cursor,
          linkRuns
        );
        const parts = flattenLeafParts(linkRuns);
        if (parts.length > 0) {
          outRuns.push({ kind: 'link', href: link.href, parts });
        }
        i = link.endIndex;
        continue;
      }
    }

    // Emphasis / Strike / Highlight / Underline delimiters
    if (ch === '*' || ch === '_' || ch === '~' || ch === '=' || ch === '+') {
      const matched = matchInlineDelimiter(source, i, baseStyle, cursor, outRuns, flushPlain);
      if (matched > 0) {
        i = matched;
        continue;
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
}

function flattenLeafParts(runs: InlineRun[]): InlinePart[] {
  const parts: InlinePart[] = [];
  for (const run of runs) {
    if (run.kind === 'leaf') parts.push(run.part);
    else parts.push(...run.parts);
  }
  return parts;
}

function matchInlineDelimiter(
  source: string,
  index: number,
  baseStyle: InlineStyle,
  cursor: TokenCursor,
  outRuns: InlineRun[],
  flushPlain: () => void
): number {
  const specs: Array<{
    delim: string;
    delta: Partial<InlineStyle>;
    wordBoundary?: boolean;
    wrapKind?: 'highlight_span';
  }> = [
    { delim: '***', delta: { bold: true, italic: true } },
    { delim: '___', delta: { bold: true, italic: true }, wordBoundary: true },
    { delim: '**', delta: { bold: true } },
    { delim: '__', delta: { bold: true }, wordBoundary: true },
    { delim: '~~', delta: { strike: true } },
    { delim: '==', delta: { highlight: true }, wrapKind: 'highlight_span' },
    { delim: '++', delta: { underline: true } },
    { delim: '*', delta: { italic: true } },
    { delim: '_', delta: { italic: true }, wordBoundary: true }
  ];

  for (const spec of specs) {
    if (!source.startsWith(spec.delim, index)) continue;
    const afterOpen = source[index + spec.delim.length];
    if (!afterOpen || /\s/.test(afterOpen)) continue;
    if (spec.wordBoundary && isWordChar(source[index - 1])) continue;
    if (spec.delim === '*' && source[index + 1] === '*') continue;
    if (spec.delim === '_' && source[index + 1] === '_') continue;

    const closeIdx = findClosingDelimiter(
      source,
      index + spec.delim.length,
      spec.delim,
      spec.wordBoundary
    );
    if (closeIdx === -1) continue;

    const inner = source.slice(index + spec.delim.length, closeIdx);
    flushPlain();
    const nextStyle: InlineStyle = { ...baseStyle, ...spec.delta };
    if (spec.wrapKind === 'highlight_span') {
      const innerRuns: InlineRun[] = [];
      parseInlineSegment(inner, nextStyle, cursor, innerRuns);
      const parts = flattenLeafParts(innerRuns);
      if (parts.length > 0) {
        outRuns.push({ kind: 'highlight_span', parts });
      }
    } else {
      parseInlineSegment(inner, nextStyle, cursor, outRuns);
    }
    return closeIdx + spec.delim.length;
  }

  return 0;
}

function parseInlineFlow(raw: string, cursor: TokenCursor): InlineRun[] {
  resetFlowSeparator(cursor);
  const runs: InlineRun[] = [];
  parseInlineSegment(raw, {}, cursor, runs);
  return runs;
}

const HEADING_RE = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/;
const SUBTEXT_RE = /^\s*-#\s+(.+)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d{1,3})[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?:\s*:?-{2,}:?\s*\|?)?\s*$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (trimmed[i] === '`') {
      const endTick = trimmed.indexOf('`', i + 1);
      if (endTick !== -1) {
        current += trimmed.slice(i, endTick + 1);
        i = endTick;
        continue;
      }
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(separatorLine: string): Array<'left' | 'center' | 'right'> {
  return splitTableRow(separatorLine).map((cell) => {
    const clean = cell.trim();
    const startsColon = clean.startsWith(':');
    const endsColon = clean.endsWith(':');
    if (startsColon && endsColon) return 'center';
    if (endsColon) return 'right';
    return 'left';
  });
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerLine = lines[index];
  const sepLine = lines[index + 1];
  if (!headerLine.includes('|') || !sepLine.includes('-')) return false;
  if (!TABLE_SEP_RE.test(sepLine)) return false;
  const headerCells = splitTableRow(headerLine);
  const sepCells = splitTableRow(sepLine);
  return headerCells.length > 0 && headerCells.length === sepCells.length;
}

function parseBlocksRange(
  lines: string[],
  startIndex: number,
  cursor: TokenCursor
): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines between blocks
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1];
      const fenceChar = fenceChars[0];
      const fenceLen = fenceChars.length;
      const lang = fenceMatch[2].trim().split(/\s+/)[0] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeMatch = lines[i].match(/^\s*(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        kind: 'code_block',
        language: lang,
        code: codeLines.join('\n')
      });
      continue;
    }

    // 2. Horizontal rule (--- / *** / ___)
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 3. Heading (# .. ####)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({
        kind: 'heading',
        level,
        parts: parseInlineFlow(headingMatch[2], cursor)
      });
      i += 1;
      continue;
    }

    // 4. Subtext / fine print (-# text)
    const subtextMatch = line.match(SUBTEXT_RE);
    if (subtextMatch) {
      blocks.push({
        kind: 'subtext',
        parts: parseInlineFlow(subtextMatch[1].trim(), cursor)
      });
      i += 1;
      continue;
    }

    // 5. Table
    if (isTableStart(lines, i)) {
      const rawHeaders = splitTableRow(lines[i]);
      const alignments = parseTableAlignments(lines[i + 1]);
      const headers = rawHeaders.map((cell) => parseInlineFlow(cell, cursor));
      const rows: InlineRun[][][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        if (FENCE_RE.test(lines[i]) || BLOCKQUOTE_RE.test(lines[i])) break;
        const rawCells = splitTableRow(lines[i]);
        const normalized: InlineRun[][] = [];
        for (let c = 0; c < headers.length; c += 1) {
          normalized.push(parseInlineFlow(rawCells[c] ?? '', cursor));
        }
        rows.push(normalized);
        i += 1;
      }
      blocks.push({
        kind: 'table',
        alignments,
        headers,
        rows
      });
      continue;
    }

    // 6. Blockquote & Callouts (> [!NOTE] / > ...)
    const quoteMatch = line.match(BLOCKQUOTE_RE);
    if (quoteMatch) {
      const innerLines: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(BLOCKQUOTE_RE);
        if (m) {
          innerLines.push(m[1]);
          i += 1;
        } else if (lines[i].trim() === '' && i + 1 < lines.length && BLOCKQUOTE_RE.test(lines[i + 1])) {
          innerLines.push('');
          i += 1;
        } else {
          break;
        }
      }

      const firstNonEmpty = innerLines[0]?.trim() ?? '';
      const calloutMatch = firstNonEmpty.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (calloutMatch) {
        const rawTag = calloutMatch[1].toUpperCase();
        const variant: CalloutVariant =
          rawTag === 'TIP'
            ? 'tip'
            : rawTag === 'IMPORTANT'
              ? 'important'
              : rawTag === 'WARNING' || rawTag === 'CAUTION'
                ? 'warning'
                : 'note';
        const inlineRest = calloutMatch[2]?.trim();
        const customTitle = CALLOUT_LABELS[variant];
        const bodyLines = inlineRest ? [inlineRest, ...innerLines.slice(1)] : innerLines.slice(1);
        blocks.push({
          kind: 'callout',
          variant,
          title: customTitle,
          blocks: parseBlocksRange(bodyLines, 0, cursor)
        });
      } else {
        blocks.push({
          kind: 'blockquote',
          blocks: parseBlocksRange(innerLines, 0, cursor)
        });
      }
      continue;
    }

    // 7. Unordered / Ordered List
    const listMatch = line.match(LIST_ITEM_RE);
    if (listMatch) {
      const { listBlock, nextIndex } = parseListBlock(lines, i, cursor);
      blocks.push(listBlock);
      i = nextIndex;
      continue;
    }

    // 8. Paragraph (collect until blank line or next block construct)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (
        paraLines.length > 0 &&
        (FENCE_RE.test(cur) ||
          HR_RE.test(cur) ||
          HEADING_RE.test(cur) ||
          SUBTEXT_RE.test(cur) ||
          BLOCKQUOTE_RE.test(cur) ||
          LIST_ITEM_RE.test(cur) ||
          isTableStart(lines, i))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }

    blocks.push({
      kind: 'paragraph',
      parts: parseInlineFlow(paraLines.join('\n'), cursor)
    });
  }

  return blocks;
}

function parseListBlock(
  lines: string[],
  startIndex: number,
  cursor: TokenCursor
): { listBlock: Extract<MarkdownBlock, { kind: 'list' }>; nextIndex: number } {
  const firstMatch = lines[startIndex].match(LIST_ITEM_RE)!;
  const baseIndent = firstMatch[1].length;
  const ordered = Boolean(firstMatch[3]);
  const start = ordered ? Math.max(1, Number(firstMatch[3]) || 1) : 1;
  const items: MarkdownListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Peek ahead to see if same list continues after single blank line
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek += 1;
      if (peek < lines.length && peek === i + 1) {
        const peekMatch = lines[peek].match(LIST_ITEM_RE);
        if (
          peekMatch &&
          peekMatch[1].length === baseIndent &&
          Boolean(peekMatch[3]) === ordered
        ) {
          i = peek;
          continue;
        }
      }
      break;
    }

    const match = line.match(LIST_ITEM_RE);
    if (!match) break;

    const indent = match[1].length;
    const isItemOrdered = Boolean(match[3]);
    if (indent < baseIndent || (indent === baseIndent && isItemOrdered !== ordered)) {
      break;
    }

    let rawContent = match[4];
    let checked: boolean | null = null;
    const checkboxMatch = rawContent.match(/^\[([ xX])\]\s+(.*)$/);
    if (checkboxMatch && !isItemOrdered) {
      checked = checkboxMatch[1].toLowerCase() === 'x';
      rawContent = checkboxMatch[2];
    }

    i += 1;
    const contLines: string[] = [rawContent];
    const nestedLines: string[] = [];

    while (i < lines.length) {
      const next = lines[i];
      if (!next.trim()) {
        // Check if nested block continues
        let peek = i + 1;
        while (peek < lines.length && !lines[peek].trim()) peek += 1;
        if (peek < lines.length && peek === i + 1) {
          const nextMatch = lines[peek].match(LIST_ITEM_RE);
          const leadingSpaces = lines[peek].match(/^\s*/)?.[0].length ?? 0;
          if ((nextMatch && nextMatch[1].length > baseIndent) || leadingSpaces >= baseIndent + 2) {
            nestedLines.push('');
            i += 1;
            continue;
          }
        }
        break;
      }

      const nextListMatch = next.match(LIST_ITEM_RE);
      if (nextListMatch) {
        if (nextListMatch[1].length > baseIndent) {
          nestedLines.push(next);
          i += 1;
          continue;
        }
        break;
      }

      const nextIndent = next.match(/^\s*/)?.[0].length ?? 0;
      if (
        nestedLines.length === 0 &&
        !FENCE_RE.test(next) &&
        !HEADING_RE.test(next) &&
        !BLOCKQUOTE_RE.test(next) &&
        !HR_RE.test(next) &&
        (nextIndent >= baseIndent + 2 || nextIndent === baseIndent)
      ) {
        contLines.push(next.trim());
        i += 1;
        continue;
      }

      if (nextIndent >= baseIndent + 2) {
        nestedLines.push(next.slice(Math.min(next.length, baseIndent + 2)));
        i += 1;
        continue;
      }

      break;
    }

    const parts = parseInlineFlow(contLines.join('\n'), cursor);
    const children = nestedLines.length > 0 ? parseBlocksRange(nestedLines, 0, cursor) : [];
    items.push({ checked, parts, children });
  }

  return {
    listBlock: { kind: 'list', ordered, start, items },
    nextIndex: i
  };
}

/**
 * Parses full Markdown content into structured blocks and sequentially indexed clickable WordTokens.
 */
export function parseMarkdownDocument(content: string): ParsedMarkdownDocument {
  if (!content) return { blocks: [], tokens: [] };
  const cursor = createCursor();
  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = parseBlocksRange(lines, 0, cursor);
  return {
    blocks,
    tokens: cursor.tokens
  };
}

/**
 * Tokenizes inline Markdown string into clickable WordTokens (preserving whitespace separators).
 */
export function tokenizeInlineMarkdown(content: string): WordToken[] {
  if (!content) return [];
  const cursor = createCursor();
  parseInlineFlow(content, cursor);
  return cursor.tokens;
}

/**
 * Renders plain text runs from a single line without block wrappers (used by RichText fallback).
 */
export function parseInlineMarkdownRuns(content: string): InlineRun[] {
  if (!content) return [];
  const cursor = createCursor();
  return parseInlineFlow(content, cursor);
}
