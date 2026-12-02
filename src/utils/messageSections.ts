// language: TypeScript, file: src/utils/messageSections.ts, target: Web / Mobile Browser

import { stripEchoedTimestampPrefix } from '../../server/historyCompactor.js';

export interface AssistantCoachingSection {
  text: string;
  explanation?: string;
  copyText: string;
  speechText: string;
}

export interface ParsedAssistantMessage {
  correction: AssistantCoachingSection | null;
  natural: AssistantCoachingSection | null;
  reply: string;
}

const CORRECTION_LABELS = 'Rettet|Corrected|Виправлено';
const EXPLANATION_LABELS = 'Forklaring|Why|Note|Tip|Пояснення';
const NATURAL_LABELS = 'Mere naturligt|More natural|Розмовніше';
const DIVIDER_LINE = /^(?:\*{3,}|-{3,}|_{3,})$/;

function matchLabeledLine(line: string, labels: string): string | null {
  const cleaned = line.trim().replace(/^(?:[-*•]\s+)/, '');
  const wrappedColonMatch = cleaned.match(
    new RegExp(`^(?:\\*\\*|__|\\*)(?:${labels})\\s*:(?:\\*\\*|__|\\*)\\s*(.*)$`, 'iu')
  );
  if (wrappedColonMatch) {
    return wrappedColonMatch[1].trim();
  }

  const plainMatch = cleaned.match(
    new RegExp(`^(?:\\*\\*|__|\\*)?(?:${labels})(?:\\*\\*|__|\\*)?\\s*:\\s*(.*)$`, 'iu')
  );
  return plainMatch ? plainMatch[1].trim() : null;
}

function nextNonEmptyIndex(lines: string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') return i;
  }
  return -1;
}

function isCoachingLine(line: string, hasCorrection: boolean): boolean {
  if (matchLabeledLine(line, CORRECTION_LABELS) !== null) return true;
  if (matchLabeledLine(line, NATURAL_LABELS) !== null) return true;
  if (hasCorrection && matchLabeledLine(line, EXPLANATION_LABELS) !== null) return true;
  return false;
}

function parseCoachingBlock(lines: string[], startIndex: number): {
  correction: AssistantCoachingSection | null;
  natural: AssistantCoachingSection | null;
  endIndex: number;
} {
  const correctionLines: string[] = [];
  const explanationLines: string[] = [];
  const naturalLines: string[] = [];

  let mode: 'start' | 'correction' | 'explanation' | 'natural' = 'start';
  let index = startIndex;
  let endIndex = startIndex;

  while (index < lines.length) {
    const trimmed = lines[index].trim();

    if (!trimmed) {
      if (mode === 'start') {
        index += 1;
        continue;
      }
      const nextIdx = nextNonEmptyIndex(lines, index + 1);
      if (nextIdx < 0) {
        endIndex = lines.length;
        break;
      }
      if (isCoachingLine(lines[nextIdx], correctionLines.length > 0)) {
        index = nextIdx;
        continue;
      }
      endIndex = nextIdx;
      break;
    }

    const corrMatch = matchLabeledLine(trimmed, CORRECTION_LABELS);
    if (corrMatch !== null) {
      mode = 'correction';
      if (corrMatch) correctionLines.push(corrMatch);
      index += 1;
      endIndex = index;
      continue;
    }

    if (correctionLines.length > 0) {
      const explMatch = matchLabeledLine(trimmed, EXPLANATION_LABELS);
      if (explMatch !== null) {
        mode = 'explanation';
        if (explMatch) explanationLines.push(explMatch);
        index += 1;
        endIndex = index;
        continue;
      }
    }

    const natMatch = matchLabeledLine(trimmed, NATURAL_LABELS);
    if (natMatch !== null) {
      mode = 'natural';
      if (natMatch) naturalLines.push(natMatch);
      index += 1;
      endIndex = index;
      continue;
    }

    endIndex = index;
    break;
  }

  const correctionText = correctionLines.join('\n').trim();
  const explanationText = explanationLines.join('\n').trim();
  const naturalText = naturalLines.join('\n').trim();

  const correction: AssistantCoachingSection | null = correctionText
    ? {
        text: correctionText,
        ...(explanationText ? { explanation: explanationText } : {}),
        copyText: explanationText ? `${correctionText}\n${explanationText}` : correctionText,
        speechText: correctionText
      }
    : null;

  const natural: AssistantCoachingSection | null = naturalText
    ? {
        text: naturalText,
        copyText: naturalText,
        speechText: naturalText
      }
    : null;

  return { correction, natural, endIndex };
}

function stripTrailingDividers(lines: string[]): string {
  let end = lines.length;
  while (end > 0) {
    const trimmed = lines[end - 1].trim();
    if (!trimmed || DIVIDER_LINE.test(trimmed)) {
      end -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, end).join('\n').trim();
}

/**
 * Splits coaching headers (`Rettet:` / `Corrected:` + optional `Forklaring:` / `Why:`,
 * and `Mere naturligt:` / `More natural:`) from the main conversational reply, handling both
 * standard top-placed blocks and fallback trailing blocks after a divider (`***` / `---`).
 */
export function parseAssistantMessage(content: string): ParsedAssistantMessage {
  const cleaned = stripEchoedTimestampPrefix(content);
  if (!cleaned) {
    return { correction: null, natural: null, reply: '' };
  }

  const lines = cleaned.split(/\r?\n/);
  const leading = parseCoachingBlock(lines, 0);

  if (leading.correction || leading.natural) {
    const reply =
      leading.endIndex < lines.length ? lines.slice(leading.endIndex).join('\n').trim() : '';
    return {
      correction: leading.correction,
      natural: leading.natural,
      reply
    };
  }

  // Fallback: if a model appended coaching headers at the very end (optionally after *** / ---),
  // lift them only when every remaining non-empty line from that block to EOF is coaching.
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (
      matchLabeledLine(trimmed, CORRECTION_LABELS) === null &&
      matchLabeledLine(trimmed, NATURAL_LABELS) === null
    ) {
      continue;
    }

    const trailing = parseCoachingBlock(lines, i);
    const hasTrailingNonEmpty =
      trailing.endIndex < lines.length &&
      lines.slice(trailing.endIndex).some((line) => line.trim() !== '');

    if (!hasTrailingNonEmpty && (trailing.correction || trailing.natural)) {
      return {
        correction: trailing.correction,
        natural: trailing.natural,
        reply: stripTrailingDividers(lines.slice(0, i))
      };
    }
  }

  return { correction: null, natural: null, reply: cleaned };
}

/**
 * Returns the first `maxWords` words of a message for compact confirmation prompts.
 */
export function buildTruncatePreview(content: string, maxWords = 5): string {
  const words = content.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return '';
  if (words.length <= maxWords) return words.join(' ');
  return `${words.slice(0, maxWords).join(' ')}...`;
}
