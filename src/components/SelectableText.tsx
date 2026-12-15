// language: TypeScript (React), file: src/components/SelectableText.tsx, target: Web / Mobile Browser
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Info,
  Lightbulb,
  Sparkles
} from 'lucide-react';
import { useWordSelection } from '../context/SelectionContext.tsx';
import {
  type CalloutVariant,
  type InlinePart,
  type InlineRun,
  type InlineStyle,
  type MarkdownBlock,
  type WordToken,
  parseMarkdownDocument
} from '../utils/markdown.ts';

interface SelectableTextProps {
  text: string;
  messageId: string;
  isStreaming?: boolean;
  showCaret?: boolean;
}

const CALLOUT_STYLES: Record<
  CalloutVariant,
  { container: string; title: string; icon: React.ReactNode }
> = {
  note: {
    container:
      'border-sky-500/40 bg-sky-500/[0.06] dark:border-sky-400/35 dark:bg-sky-400/[0.07]',
    title: 'text-sky-700 dark:text-sky-300',
    icon: <Info className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
  },
  tip: {
    container:
      'border-emerald-500/45 bg-emerald-500/[0.06] dark:border-emerald-400/35 dark:bg-emerald-400/[0.07]',
    title: 'text-emerald-700 dark:text-emerald-300',
    icon: <Lightbulb className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
  },
  important: {
    container:
      'border-amber-500/50 bg-amber-500/[0.07] dark:border-amber-400/40 dark:bg-amber-400/[0.08]',
    title: 'text-amber-700 dark:text-amber-300',
    icon: <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
  },
  warning: {
    container:
      'border-orange-500/50 bg-orange-500/[0.07] dark:border-orange-400/40 dark:bg-orange-400/[0.08]',
    title: 'text-orange-700 dark:text-orange-300',
    icon: <AlertTriangle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
  }
};

function buildTokenStyleClasses(style: InlineStyle, isSelected: boolean): string {
  const classes: string[] = [];
  if (style.bold) {
    classes.push(isSelected ? 'font-semibold' : 'font-semibold text-[#11100e] dark:text-[#faf8f4]');
  }
  if (style.italic) classes.push('italic');
  if (style.strike) classes.push(isSelected ? 'line-through' : 'line-through opacity-75');
  if (style.underline) {
    classes.push(
      isSelected
        ? 'underline decoration-[#1c1917]/60 underline-offset-[3px]'
        : 'underline decoration-amber-600/70 dark:decoration-amber-400/70 underline-offset-[3px]'
    );
  }
  if (style.small) {
    classes.push(isSelected ? 'text-[0.84em]' : 'text-[0.84em] text-[#57534e] dark:text-[#a8a29a]');
  }
  if (style.sub) classes.push('text-[0.76em] align-sub');
  if (style.sup) classes.push('text-[0.76em] align-super');
  return classes.join(' ');
}

const CodeBlockCard: React.FC<{ language: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <div
      className="select-text overflow-hidden rounded-xl border border-black/[0.09] bg-[#f4f2ec] text-[#1c1917] dark:border-white/[0.09] dark:bg-[#121110] dark:text-[#efede8]"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between border-b border-black/[0.07] bg-black/[0.03] px-3 py-1.5 dark:border-white/[0.07] dark:bg-white/[0.03]">
        <span className="font-mono text-[11.5px] font-medium lowercase text-[#736d65] dark:text-[#8a847c]">
          {language || 'text'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          onPointerDown={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] text-[#57534e] transition-colors hover:bg-black/[0.06] hover:text-[#1c1917] dark:text-[#a8a29a] dark:hover:bg-white/[0.08] dark:hover:text-[#efede8]"
          aria-label="Копіювати код"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" strokeWidth={1.9} />
              <span>Скопійовано</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" strokeWidth={1.75} />
              <span>Копіювати</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto px-3.5 py-2.5 font-mono text-[12.5px] leading-[1.6]">
        <code>{code}</code>
      </pre>
    </div>
  );
};

export const SelectableText: React.FC<SelectableTextProps> = ({
  text,
  messageId,
  isStreaming = false,
  showCaret = false
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    tokenIndex: number;
    pointerId: number;
    tokenElement: HTMLElement;
    dragStarted: boolean;
    cancelledByScroll: boolean;
    timer?: number;
  } | null>(null);

  const { blocks, tokens } = useMemo(() => parseMarkdownDocument(text), [text]);

  const {
    activeMessageId,
    selectedRange,
    startWordDrag,
    selectSingleWord,
    updateWordDrag,
    isDragging
  } = useWordSelection();

  useEffect(() => {
    const handleTouchMove = (event: TouchEvent) => {
      if (touchStateRef.current?.dragStarted && event.cancelable) {
        event.preventDefault();
      }
    };

    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    return () => document.removeEventListener('touchmove', handleTouchMove);
  }, []);

  const isCurrentMessage = activeMessageId === messageId;
  const minSelected = selectedRange ? Math.min(selectedRange.start, selectedRange.end) : -1;
  const maxSelected = selectedRange ? Math.max(selectedRange.start, selectedRange.end) : -1;

  const handlePointerDown = (e: React.PointerEvent, tokenIndex: number) => {
    if (isStreaming) return;
    if (e.button !== 0) return;

    const container = containerRef.current;
    if (!container) return;

    if (e.pointerType === 'touch') {
      const tokenElement = e.currentTarget;
      if (!(tokenElement instanceof HTMLElement)) return;

      const touchState = {
        startX: e.clientX,
        startY: e.clientY,
        startTime: Date.now(),
        tokenIndex,
        pointerId: e.pointerId,
        tokenElement,
        dragStarted: false,
        cancelledByScroll: false,
        timer: undefined as number | undefined
      };

      if (touchStateRef.current?.timer) {
        window.clearTimeout(touchStateRef.current.timer);
      }

      touchState.timer = window.setTimeout(() => {
        if (touchStateRef.current !== touchState || touchState.cancelledByScroll) return;
        touchState.dragStarted = true;
        try {
          touchState.tokenElement.setPointerCapture(touchState.pointerId);
        } catch {
          // Ignore browsers rejecting capture when pointer already settled
        }
        startWordDrag(messageId, tokenIndex, tokens, container, true);
      }, 350);

      touchStateRef.current = touchState;
    } else {
      e.preventDefault();
      startWordDrag(messageId, tokenIndex, tokens, container, false);
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const touchState = touchStateRef.current;
    if (!touchState || touchState.cancelledByScroll) return;

    const dx = e.clientX - touchState.startX;
    const dy = e.clientY - touchState.startY;

    if (touchState.dragStarted) {
      const tokenElement = document
        .elementFromPoint(e.clientX, e.clientY)
        ?.closest<HTMLElement>(`[data-word-token][data-msg-id="${messageId}"]`);
      const index = Number(tokenElement?.getAttribute('data-token-idx'));
      if (tokenElement && Number.isFinite(index)) updateWordDrag(index);
      return;
    }

    // Let vertical or quick swipe movement scroll before long-press engages
    if (Math.abs(dy) > 8 || Math.abs(dx) > 12) {
      if (touchState.timer) window.clearTimeout(touchState.timer);
      touchState.cancelledByScroll = true;
      touchStateRef.current = null;
    }
  };

  const handlePointerUp = () => {
    const touchState = touchStateRef.current;
    if (!touchState) return;

    if (touchState.timer) window.clearTimeout(touchState.timer);
    const container = containerRef.current;

    // Any quick/medium tap before long-press drag starts selects the single word (no dead zone)
    if (!touchState.dragStarted && !touchState.cancelledByScroll && !isDragging && container) {
      selectSingleWord(messageId, touchState.tokenIndex, tokens, container);
    }

    touchStateRef.current = null;
  };

  const renderToken = (token: WordToken, style: InlineStyle) => {
    const isSelected =
      isCurrentMessage &&
      selectedRange !== null &&
      token.index >= minSelected &&
      token.index <= maxSelected;

    return (
      <span
        data-word-token
        data-token-idx={token.index}
        data-msg-id={messageId}
        onPointerDown={(e) => handlePointerDown(e, token.index)}
        className={`inline cursor-pointer rounded-[3px] py-[1px] ${
          isSelected
            ? 'bg-amber-300/90 !text-[#1c1917] dark:bg-amber-400 dark:!text-[#161513]'
            : '[@media(hover:hover)]:hover:bg-black/[0.06] dark:[@media(hover:hover)]:hover:bg-white/[0.09]'
        } ${buildTokenStyleClasses(style, isSelected)}`}
      >
        {token.text}
      </span>
    );
  };

  const renderInlinePart = (part: InlinePart, key: string | number) => {
    if (part.kind === 'token') {
      return <React.Fragment key={key}>{renderToken(part.token, part.style)}</React.Fragment>;
    }
    if (part.kind === 'space') {
      return <React.Fragment key={key}>{part.text}</React.Fragment>;
    }
    return <br key={key} />;
  };

  const renderInlineRuns = (runs: InlineRun[], trailingCaret = false) => (
    <>
      {runs.map((run, idx) => {
        if (run.kind === 'leaf') {
          return renderInlinePart(run.part, idx);
        }
        if (run.kind === 'code_span') {
          return (
            <span
              key={idx}
              className="mx-[1px] inline rounded-[5px] border border-black/[0.08] bg-black/[0.045] px-1.5 py-[1px] font-mono text-[0.88em] text-[#1c1917] dark:border-white/[0.09] dark:bg-white/[0.07] dark:text-[#f5f3ee]"
            >
              {run.parts.map((part, pIdx) => renderInlinePart(part, `${idx}-${pIdx}`))}
            </span>
          );
        }
        if (run.kind === 'highlight_span') {
          return (
            <mark
              key={idx}
              className="rounded-[4px] bg-amber-300/35 px-1 py-[0.5px] text-inherit dark:bg-amber-400/20"
            >
              {run.parts.map((part, pIdx) => renderInlinePart(part, `${idx}-${pIdx}`))}
            </mark>
          );
        }
        return (
          <a
            key={idx}
            href={run.href}
            target="_blank"
            rel="noopener noreferrer"
            onPointerDown={(e) => e.stopPropagation()}
            className="inline text-amber-700 underline decoration-amber-600/45 underline-offset-[3px] hover:text-amber-800 hover:decoration-amber-600 dark:text-amber-400 dark:decoration-amber-400/45 dark:hover:text-amber-300"
          >
            {run.parts.map((part, pIdx) => renderInlinePart(part, `${idx}-${pIdx}`))}
            <ExternalLink className="ml-0.5 inline h-[0.75em] w-[0.75em] align-baseline opacity-75" strokeWidth={1.75} />
          </a>
        );
      })}
      {trailingCaret && (
        <span
          className="ml-1 inline-block h-[1em] w-[7px] translate-y-[2px] animate-caret bg-amber-500"
          aria-hidden="true"
        />
      )}
    </>
  );

  const isInlineCaretTarget = (block: MarkdownBlock | undefined): boolean =>
    Boolean(
      block &&
        (block.kind === 'paragraph' || block.kind === 'heading' || block.kind === 'subtext')
    );

  const renderBlocks = (list: MarkdownBlock[], attachTrailingCaret = false): React.ReactNode => {
    const lastIndex = list.length - 1;
    return list.map((block, idx) => {
      const key = idx;
      const withCaret = attachTrailingCaret && idx === lastIndex;

      if (block.kind === 'heading') {
        const headingClass =
          block.level === 1
            ? 'pt-1 text-[20px] sm:text-[22px] font-bold leading-[1.3] tracking-[-0.02em] text-[#11100e] dark:text-[#f7f5f0]'
            : block.level === 2
              ? 'pt-1 text-[17.5px] sm:text-[18.5px] font-semibold leading-[1.35] tracking-[-0.015em] text-[#11100e] dark:text-[#f5f3ee]'
              : block.level === 3
                ? 'pt-0.5 text-[15.5px] sm:text-[16.5px] font-semibold leading-[1.4] text-[#1c1917] dark:text-[#efede8]'
                : 'pt-0.5 text-[13.5px] font-semibold uppercase tracking-[0.04em] leading-[1.45] text-[#57534e] dark:text-[#a8a29a]';

        const Tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : block.level === 3 ? 'h3' : 'h4';
        return (
          <Tag key={key} className={headingClass}>
            {renderInlineRuns(block.parts, withCaret)}
          </Tag>
        );
      }

      if (block.kind === 'subtext') {
        return (
          <p
            key={key}
            className="text-[12.5px] leading-[1.45] text-[#736d65] dark:text-[#8a847c]"
          >
            {renderInlineRuns(block.parts, withCaret)}
          </p>
        );
      }

      if (block.kind === 'hr') {
        return <hr key={key} className="my-2 border-0 border-t border-black/[0.09] dark:border-white/[0.09]" />;
      }

      if (block.kind === 'code_block') {
        return <CodeBlockCard key={key} language={block.language} code={block.code} />;
      }

      if (block.kind === 'blockquote') {
        return (
          <blockquote
            key={key}
            className="space-y-1.5 rounded-r-lg border-l-[3px] border-amber-500/60 bg-black/[0.025] px-3.5 py-2 text-[#44403c] dark:border-amber-400/50 dark:bg-white/[0.03] dark:text-[#d6d3cd]"
          >
            {renderBlocks(block.blocks, false)}
          </blockquote>
        );
      }

      if (block.kind === 'callout') {
        const theme = CALLOUT_STYLES[block.variant];
        return (
          <div
            key={key}
            className={`space-y-1.5 rounded-r-xl border-l-[3px] px-3.5 py-2.5 ${theme.container}`}
          >
            <div className={`flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.04em] ${theme.title}`}>
              {theme.icon}
              <span>{block.title}</span>
            </div>
            <div className="space-y-1.5 text-[#292524] dark:text-[#e7e5e4]">
              {renderBlocks(block.blocks, false)}
            </div>
          </div>
        );
      }

      if (block.kind === 'list') {
        const ListTag = block.ordered ? 'ol' : 'ul';
        const hasTasks = block.items.some((item) => item.checked !== null);
        return (
          <ListTag
            key={key}
            start={block.ordered ? block.start : undefined}
            className={`space-y-1 pl-5 ${
              hasTasks
                ? 'list-none pl-1'
                : block.ordered
                  ? 'list-decimal marker:font-medium marker:text-[#736d65] dark:marker:text-[#8a847c]'
                  : 'list-disc marker:text-amber-600/80 dark:marker:text-amber-400/80'
            }`}
          >
            {block.items.map((item, itemIdx) => (
              <li key={itemIdx} className="leading-[1.6] sm:leading-[1.65]">
                <div className="space-y-1">
                  {item.checked !== null ? (
                    <div className="flex items-start gap-2">
                      <span
                        className={`mt-[5px] inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[11px] ${
                          item.checked
                            ? 'border-amber-600 bg-amber-500 text-white dark:border-amber-400 dark:bg-amber-400 dark:text-[#161513]'
                            : 'border-black/20 bg-white/70 dark:border-white/25 dark:bg-white/[0.04]'
                        }`}
                        aria-hidden="true"
                      >
                        {item.checked && <Check className="h-3 w-3" strokeWidth={2.4} />}
                      </span>
                      <span className={item.checked ? 'text-[#736d65] line-through dark:text-[#8a847c]' : ''}>
                        {renderInlineRuns(item.parts)}
                      </span>
                    </div>
                  ) : (
                    <div>{renderInlineRuns(item.parts)}</div>
                  )}
                  {item.children.length > 0 && <div className="mt-1 space-y-1">{renderBlocks(item.children, false)}</div>}
                </div>
              </li>
            ))}
          </ListTag>
        );
      }

      if (block.kind === 'table') {
        const alignClass = (idxCol: number) => {
          const align = block.alignments[idxCol];
          if (align === 'center') return 'text-center';
          if (align === 'right') return 'text-right';
          return 'text-left';
        };
        return (
          <div
            key={key}
            className="overflow-x-auto rounded-xl border border-black/[0.09] dark:border-white/[0.09]"
          >
            <table className="w-full min-w-[280px] border-collapse text-[14px]">
              <thead className="bg-black/[0.035] dark:bg-white/[0.045]">
                <tr>
                  {block.headers.map((headerRuns, hIdx) => (
                    <th
                      key={hIdx}
                      className={`border-b border-black/[0.08] px-3 py-2 font-semibold text-[#11100e] dark:border-white/[0.08] dark:text-[#f5f3ee] ${alignClass(hIdx)}`}
                    >
                      {renderInlineRuns(headerRuns)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className="border-t border-black/[0.06] odd:bg-transparent even:bg-black/[0.015] dark:border-white/[0.06] dark:even:bg-white/[0.02]"
                  >
                    {row.map((cellRuns, cIdx) => (
                      <td key={cIdx} className={`px-3 py-2 align-top ${alignClass(cIdx)}`}>
                        {renderInlineRuns(cellRuns)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }

      return (
        <p key={key} className="whitespace-pre-wrap break-words leading-[1.6] sm:leading-[1.65]">
          {renderInlineRuns(block.parts, withCaret)}
        </p>
      );
    });
  };

  const singleParagraphBlock =
    blocks.length === 1 && blocks[0].kind === 'paragraph' ? blocks[0] : null;
  const lastBlock = blocks[blocks.length - 1];
  const trailingCaretHandledInside = showCaret && isInlineCaretTarget(lastBlock);

  return (
    <div
      ref={containerRef}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        if (touchStateRef.current?.timer) {
          window.clearTimeout(touchStateRef.current.timer);
        }
        touchStateRef.current = null;
      }}
      onContextMenu={(event) => {
        if (touchStateRef.current?.dragStarted) event.preventDefault();
      }}
      style={{ touchAction: isDragging && isCurrentMessage ? 'none' : 'pan-y' }}
      className={
        singleParagraphBlock
          ? 'inline whitespace-pre-wrap break-words select-none leading-relaxed'
          : 'w-full space-y-2.5 break-words select-none leading-relaxed'
      }
    >
      {singleParagraphBlock
        ? renderInlineRuns(singleParagraphBlock.parts, Boolean(showCaret))
        : (
          <>
            {renderBlocks(blocks, trailingCaretHandledInside)}
            {showCaret && !trailingCaretHandledInside && (
              <span
                className="ml-1 inline-block h-[1em] w-[7px] translate-y-[2px] animate-caret bg-amber-500"
                aria-hidden="true"
              />
            )}
          </>
        )}
    </div>
  );
};
