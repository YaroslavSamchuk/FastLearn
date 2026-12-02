// language: TypeScript (React), file: src/components/ChatStream.tsx, target: Web / Mobile Browser
import React, { useEffect, useRef, useState } from 'react';
import { Message, Language } from '../types.ts';
import { AssistantPlaceholder, WaitingPhase, WaitingState } from './AssistantPlaceholder.tsx';
import { BrandMark } from './BrandMark.tsx';
import { ChatMessage } from './ChatMessage.tsx';
import { ScrollToBottomButton } from './ScrollToBottomButton.tsx';
import { haptic } from '../utils/haptics.ts';
import { buildTruncatePreview } from '../utils/messageSections.ts';

interface ChatStreamProps {
  messages: Message[];
  language: Language;
  onPlayFull: (text: string, speed?: number) => void;
  playbackSpeed: number;
  playbackSpeeds?: readonly number[];
  onPlaybackSpeedChange: (speed: number) => void;
  onStopAudio: () => void;
  streamingContent?: string;
  isWaiting?: boolean;
  waitingPhase?: WaitingPhase;
  waitingStatus?: WaitingState;
  containerRef: React.RefObject<HTMLDivElement | null>;
  isPlaying?: boolean;
  playingText?: string;
  chatId?: string;
  onTruncateAfter?: (index: number) => void;
  onShowToast: (msg: string, type?: 'success' | 'info' | 'warning') => void;
}

export const ChatStream: React.FC<ChatStreamProps> = ({
  messages,
  language,
  onPlayFull,
  playbackSpeed,
  playbackSpeeds,
  onPlaybackSpeedChange,
  onStopAudio,
  streamingContent,
  isWaiting = false,
  waitingPhase = 'thinking',
  waitingStatus,
  containerRef,
  isPlaying = false,
  playingText,
  chatId,
  onTruncateAfter,
  onShowToast
}) => {
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const prevWaitingRef = useRef(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [pendingTruncate, setPendingTruncate] = useState<{
    index: number;
    preview: string;
  } | null>(null);
  const hasStreamingText = Boolean(streamingContent?.trim());
  const showWaitingPlaceholder = isWaiting && !hasStreamingText;
  const isBusy = hasStreamingText || showWaitingPlaceholder;

  useEffect(() => {
    setPendingTruncate(null);
    nearBottomRef.current = true;
    setShowScrollBottom(false);
    scrollEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
  }, [chatId, language]);

  useEffect(() => {
    if (!pendingTruncate) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setPendingTruncate(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [pendingTruncate]);

  useEffect(() => {
    const justStartedWaiting = showWaitingPlaceholder && !prevWaitingRef.current;
    prevWaitingRef.current = showWaitingPlaceholder;
    if (justStartedWaiting) {
      nearBottomRef.current = true;
      setShowScrollBottom(false);
    }
    if (!nearBottomRef.current) return;
    scrollEndRef.current?.scrollIntoView({
      behavior: hasStreamingText ? 'auto' : 'smooth',
      block: 'end'
    });
  }, [messages, streamingContent, hasStreamingText, showWaitingPlaceholder]);

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const target = event.currentTarget;
    const distanceToBottom = target.scrollHeight - target.scrollTop - target.clientHeight;
    nearBottomRef.current = distanceToBottom < 80;
    setShowScrollBottom(distanceToBottom > 240);
  };

  const scrollToBottom = () => {
    haptic.tap();
    nearBottomRef.current = true;
    setShowScrollBottom(false);
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overscroll-contain px-3 py-3 select-text sm:px-6 sm:py-6"
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col">
          {messages.length === 0 && !hasStreamingText && !showWaitingPlaceholder ? (
            <div className="my-auto flex flex-col items-center px-4 py-8 text-center">
              <BrandMark className="h-7 w-7 sm:h-8 sm:w-8" />
              <p className="mt-4 text-[15px] font-medium text-[#1c1917] dark:text-[#efede8] sm:text-[17px]">
                Почніть писати, і ШІ вас підтримає
              </p>
              <p className="mt-1 text-[12px] text-[#736d65] dark:text-[#8a847c] sm:text-[13px]">
                {language === 'da' ? 'Dansk · діалог і виправлення' : 'English · діалог і виправлення'}
              </p>
            </div>
          ) : (
            <div className="flex w-full flex-col gap-4 pb-2 sm:gap-6 sm:pb-4">
              {messages.map((message, index) => (
                <ChatMessage
                  key={message._id ?? `${message.createdAt}-${message.role}`}
                  message={message}
                  onPlayFull={onPlayFull}
                  playbackSpeed={playbackSpeed}
                  playbackSpeeds={playbackSpeeds}
                  onPlaybackSpeedChange={onPlaybackSpeedChange}
                  onStopAudio={onStopAudio}
                  isPlaying={isPlaying}
                  playingText={playingText}
                  onTruncateAfter={
                    onTruncateAfter && !isBusy && index < messages.length - 1
                      ? (previewSource) =>
                          setPendingTruncate({
                            index,
                            preview: buildTruncatePreview(previewSource, 5)
                          })
                      : undefined
                  }
                  onShowToast={onShowToast}
                />
              ))}

              {showWaitingPlaceholder && (
                <AssistantPlaceholder status={waitingStatus} phase={waitingPhase} />
              )}

              {hasStreamingText && (
                <ChatMessage
                  message={{
                    chatId: chatId ?? 'streaming',
                    userId: 'ai',
                    role: 'assistant',
                    content: streamingContent ?? '',
                    createdAt: new Date().toISOString()
                  }}
                  onPlayFull={onPlayFull}
                  playbackSpeed={playbackSpeed}
                  playbackSpeeds={playbackSpeeds}
                  onPlaybackSpeedChange={onPlaybackSpeedChange}
                  isPlaying={false}
                  isStreaming
                  onShowToast={onShowToast}
                />
              )}

              <div ref={scrollEndRef} className="h-1" />
            </div>
          )}
        </div>
      </div>

      <ScrollToBottomButton
        visible={showScrollBottom}
        onClick={scrollToBottom}
        hasNewMessages={hasStreamingText || showWaitingPlaceholder}
      />

      {pendingTruncate && onTruncateAfter && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 select-none"
          role="dialog"
          aria-modal="true"
          aria-label="Підтвердження видалення"
        >
          <div
            className="fixed inset-0 bg-black/50 dark:bg-black/75"
            onClick={() => {
              haptic.tap();
              setPendingTruncate(null);
            }}
            aria-hidden="true"
          />

          <div className="relative z-10 w-full max-w-[340px] animate-popover rounded-2xl border border-black/[0.08] bg-[#f6f5f1] p-4 text-[#1c1917] shadow-lg dark:border-white/[0.08] dark:bg-[#1c1a18] dark:text-[#efede8]">
            <p className="text-[14px] leading-relaxed">
              Ви дійсно хочете стерти всі повідомлення після{' '}
              <span className="font-medium">«{pendingTruncate.preview}»</span>?
            </p>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  haptic.tap();
                  setPendingTruncate(null);
                }}
                className="h-9 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] font-medium text-[#57534e] transition-colors duration-150 ease-unslop hover:text-[#1c1917] dark:border-white/[0.08] dark:bg-[#262421] dark:text-[#a8a29a] dark:hover:text-[#efede8]"
              >
                Скасувати
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetIndex = pendingTruncate.index;
                  setPendingTruncate(null);
                  onTruncateAfter(targetIndex);
                }}
                className="h-9 rounded-lg bg-[#dc2626] px-3 text-[13px] font-medium text-white transition-colors duration-150 ease-unslop hover:bg-[#b91c1c] dark:bg-[#e5484d] dark:hover:bg-[#dc2626]"
              >
                Стерти
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
