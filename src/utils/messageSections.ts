// language: TypeScript, file: src/utils/messageSections.ts, target: Web / Mobile Browser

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

/**
 * Splits leading coaching headers (`Rettet:` / `Corrected:` + optional `Forklaring:` / `Why:`,
 * and `Mere naturligt:` / `More natural:`) from the main conversational reply so the UI can
 * render them as collapsible cards above the message without cluttering the conversation.
 */
export function parseAssistantMessage(content: string): ParsedAssistantMessage {
  if (!content) {
    return { correction: null, natural: null, reply: '' };
  }

  const lines = content.split(/\r?\n/);
  const correctionLines: string[] = [];
  const explanationLines: string[] = [];
  const naturalLines: string[] = [];

  let mode: 'start' | 'correction' | 'explanation' | 'natural' = 'start';
  let replyStartIndex = -1;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (!trimmed) {
      if (mode === 'start') {
        index += 1;
        continue;
      }
      const nextIdx = nextNonEmptyIndex(lines, index + 1);
      if (nextIdx < 0) break;
      if (isCoachingLine(lines[nextIdx], correctionLines.length > 0)) {
        index = nextIdx;
        continue;
      }
      replyStartIndex = nextIdx;
      break;
    }

    const corrMatch = matchLabeledLine(trimmed, CORRECTION_LABELS);
    if (corrMatch !== null) {
      mode = 'correction';
      if (corrMatch) correctionLines.push(corrMatch);
      index += 1;
      continue;
    }

    if (correctionLines.length > 0) {
      const explMatch = matchLabeledLine(trimmed, EXPLANATION_LABELS);
      if (explMatch !== null) {
        mode = 'explanation';
        if (explMatch) explanationLines.push(explMatch);
        index += 1;
        continue;
      }
    }

    const natMatch = matchLabeledLine(trimmed, NATURAL_LABELS);
    if (natMatch !== null) {
      mode = 'natural';
      if (natMatch) naturalLines.push(natMatch);
      index += 1;
      continue;
    }

    replyStartIndex = index;
    break;
  }

  const correctionText = correctionLines.join('\n').trim();
  const explanationText = explanationLines.join('\n').trim();
  const naturalText = naturalLines.join('\n').trim();
  const reply = replyStartIndex >= 0 ? lines.slice(replyStartIndex).join('\n').trim() : '';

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

  if (!correction && !natural && !reply) {
    return { correction: null, natural: null, reply: content };
  }

  return { correction, natural, reply };
}
