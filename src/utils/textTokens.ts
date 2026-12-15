// language: TypeScript, file: src/utils/textTokens.ts, target: Web / Mobile Browser

import { stripEchoedTimestampPrefix } from '../../server/historyCompactor.js';
import { tokenizeInlineMarkdown, type InlineStyle, type WordToken } from './markdown.ts';

export type { InlineStyle, WordToken };

export const MAX_SELECTION_WORDS = 20;

export function normalizeAssistantText(text: string): string {
  return stripEchoedTimestampPrefix(text).replace(/\s+([,.;:!?…])/gu, '$1');
}

/**
 * Clamps a word selection end index so the inclusive span never exceeds maxWords.
 */
export function clampSelectionRange(
  startIndex: number,
  endIndex: number,
  maxWords = MAX_SELECTION_WORDS
): { start: number; end: number } {
  const safeMax = Math.max(1, Math.floor(maxWords));
  const maxOffset = safeMax - 1;
  const clampedEnd =
    endIndex >= startIndex
      ? Math.min(endIndex, startIndex + maxOffset)
      : Math.max(endIndex, startIndex - maxOffset);
  return { start: startIndex, end: clampedEnd };
}

/**
 * Parses message text into a list of word tokens with attached punctuation,
 * preserving spacing, line breaks, and rich inline emphasis styles.
 */
export function tokenizeMessage(content: string): WordToken[] {
  return tokenizeInlineMarkdown(content);
}

/**
 * Cleans extracted token text for translation API (removes stray outer quotes/brackets if single word)
 */
export function cleanTextForTranslation(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';

  // If it's a single word with wrapping quotes or brackets, e.g. "(Mere" or '"Hej!"'
  if (!/\s/.test(trimmed)) {
    return trimmed.replace(/^[«"'({\[]+/, '').replace(/[»"')}\]]+$/, '') || trimmed;
  }

  return trimmed;
}
