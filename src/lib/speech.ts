// language: TypeScript, file: src/lib/speech.ts, target: Web
import { normalizeSpeedValue } from '../../server/ttsConfig.js';

const CODE_FENCE = /```[\s\S]*?```/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\([^)]+\)/g;
const BARE_URL = /https?:\/\/\S+/gi;
const CALLOUT_PREFIX = /(^|\n)\s*>\s*(?:\[![A-Z]+\]\s*)?/gi;
const SUBTEXT_OR_LIST_PREFIX = /(^|\n)\s*(?:-#\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|#{1,6}\s+)/g;
const TABLE_SEPARATOR_LINE = /(^|\n)\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?:\s*:?-{2,}:?\s*\|?)?\s*(?=\n|$)/g;
const HR_LINE = /(^|\n)\s*(?:-{3,}|\*{3,}|_{3,})\s*(?=\n|$)/g;
const INLINE_HTML_TAGS = /<\/?(?:small|sub|sup|u|mark|del|s|strong|b|em|i|code|br)\s*\/?>/gi;
const HIGHLIGHT_OR_UNDERLINE = /==([^=\n]+)==|\+\+([^+\n]+)\+\+/g;
const TABLE_PIPES = /\|+/g;
const MARKUP = /[*_`#~]+/g;
const PICTOGRAPHS = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;
const ENGLISH_UI_LABELS = /(^|\n)\s*(?:Corrected|More natural|Виправлено|Розмовніше)\s*:\s*/giu;
const CYRILLIC_CHAR = /[\u0400-\u04FF]/;
const PAREN_CYRILLIC = /\s*\([^()\n]*[\u0400-\u04FF][^()\n]*\)/g;

export const SPEECH_PLAYBACK_SPEEDS = [1, 0.7, 0.5] as const;
export const PHRASE_PLAYBACK_SPEEDS = SPEECH_PLAYBACK_SPEEDS;

/**
 * Strips formatting that would otherwise be read aloud as characters:
 * asterisks, backticks, code fences, tables, callouts, subtext, emoji, raw URLs,
 * Ukrainian helper glosses, and non-target correction labels.
 */
export function toSpeechText(input: string, language?: 'da' | 'en'): string {
  const cleanedStructure = input
    .replace(CODE_FENCE, ' ')
    .replace(TABLE_SEPARATOR_LINE, '$1')
    .replace(HR_LINE, '$1')
    .replace(CALLOUT_PREFIX, '$1')
    .replace(SUBTEXT_OR_LIST_PREFIX, '$1')
    .replace(INLINE_HTML_TAGS, ' ');

  const withoutUiLabels =
    language === 'en' ? cleanedStructure.replace(ENGLISH_UI_LABELS, '$1') : cleanedStructure;
  const withoutCyrillicGlosses = withoutUiLabels.replace(PAREN_CYRILLIC, '');
  const lines = withoutCyrillicGlosses.split(/\r?\n/);
  const targetLines = lines.filter((line) => line.trim() && !CYRILLIC_CHAR.test(line));
  const speechBody = targetLines.length > 0 ? targetLines.join('\n') : withoutCyrillicGlosses;

  return speechBody
    .replace(MARKDOWN_LINK, '$1')
    .replace(BARE_URL, ' ')
    .replace(HIGHLIGHT_OR_UNDERLINE, '$1$2')
    .replace(TABLE_PIPES, ' ')
    .replace(MARKUP, '')
    .replace(PICTOGRAPHS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function addDanishPhrasePauses(input: string): string {
  const phrase = input.trim().replace(/^[,.;:!?…\s]+|[,.;:!?…\s]+$/g, '');
  return phrase ? `, ${phrase} ,` : '';
}

export function clampPlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  return SPEECH_PLAYBACK_SPEEDS.reduce(
    (closest, candidate) =>
      Math.abs(candidate - speed) + 1e-9 < Math.abs(closest - speed) ? candidate : closest,
    1
  );
}

export function getAutoPreloadSpeechSpeeds(
  speeds: readonly number[] = SPEECH_PLAYBACK_SPEEDS
): number[] {
  const unique = Array.from(new Set(speeds.length > 0 ? speeds : SPEECH_PLAYBACK_SPEEDS));
  return unique.length > 0 ? [unique[0]] : [];
}

export function normalizeCustomPlaybackSpeed(speed: number): number {
  return normalizeSpeedValue(speed, 1);
}
