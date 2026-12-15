// language: TypeScript (React), file: src/components/RichText.tsx, target: Web / Mobile Browser
import React from 'react';
import { type InlinePart, type InlineStyle, parseInlineMarkdownRuns } from '../utils/markdown.ts';

interface RichTextProps {
  text: string;
}

function inlineClasses(style: InlineStyle): string {
  const classes: string[] = [];
  if (style.bold) classes.push('font-semibold text-[#11100e] dark:text-[#faf8f4]');
  if (style.italic) classes.push('italic');
  if (style.strike) classes.push('line-through opacity-75');
  if (style.underline) classes.push('underline underline-offset-[3px]');
  if (style.small) classes.push('text-[0.84em] text-[#57534e] dark:text-[#a8a29a]');
  if (style.sub) classes.push('text-[0.76em] align-sub');
  if (style.sup) classes.push('text-[0.76em] align-super');
  return classes.join(' ');
}

function renderPart(part: InlinePart, key: string | number): React.ReactNode {
  if (part.kind === 'break') return <br key={key} />;
  if (part.kind === 'space') return <React.Fragment key={key}>{part.text}</React.Fragment>;
  const cls = inlineClasses(part.style);
  return cls ? (
    <span key={key} className={cls}>
      {part.token.text}
    </span>
  ) : (
    <React.Fragment key={key}>{part.token.text}</React.Fragment>
  );
}

/**
 * Renders rich inline Markdown (bold, italic, underline, strike, highlight, code, small/sub/sup, links).
 */
export const RichText: React.FC<RichTextProps> = ({ text }) => {
  const runs = parseInlineMarkdownRuns(text);
  if (runs.length === 0) return <>{text}</>;

  return (
    <>
      {runs.map((run, idx) => {
        if (run.kind === 'leaf') return renderPart(run.part, idx);
        if (run.kind === 'code_span') {
          return (
            <code
              key={idx}
              className="mx-[1px] rounded-[5px] border border-black/[0.08] bg-black/[0.045] px-1.5 py-[1px] font-mono text-[0.88em]"
            >
              {run.parts.map((p, pIdx) => renderPart(p, `${idx}-${pIdx}`))}
            </code>
          );
        }
        if (run.kind === 'highlight_span') {
          return (
            <mark
              key={idx}
              className="rounded-[4px] bg-amber-300/35 px-1 py-[0.5px] dark:bg-amber-400/20"
            >
              {run.parts.map((p, pIdx) => renderPart(p, `${idx}-${pIdx}`))}
            </mark>
          );
        }
        return (
          <a
            key={idx}
            href={run.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-amber-700 underline underline-offset-[3px] dark:text-amber-400"
          >
            {run.parts.map((p, pIdx) => renderPart(p, `${idx}-${pIdx}`))}
          </a>
        );
      })}
    </>
  );
};
