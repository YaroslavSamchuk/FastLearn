// language: TypeScript (React), file: src/components/ChatMessage.tsx, target: Web / Mobile Browser
import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, FileText, MessageCircle } from 'lucide-react';
import { Message } from '../types.ts';
import { haptic } from '../utils/haptics.ts';
import { formatAttachmentSize } from '../utils/attachments.ts';
import { AssistantCoachingSection, parseAssistantMessage } from '../utils/messageSections.ts';
import { MessageActionsDock } from './MessageActionsDock.tsx';
import { SelectableText } from './SelectableText.tsx';

interface ChatMessageProps {
  message: Message;
  onPlayFull: (text: string, speed?: number) => void;
  playbackSpeed?: number;
  playbackSpeeds?: readonly number[];
  onPlaybackSpeedChange?: (speed: number) => void;
  onStopAudio?: () => void;
  isStreaming?: boolean;
  isPlaying?: boolean;
  playingText?: string;
  onTruncateAfter?: (previewText: string) => void;
  onShowToast: (msg: string, type?: 'success' | 'info' | 'warning') => void;
}

interface CoachingCardProps {
  title: string;
  section: AssistantCoachingSection;
  messageId: string;
  playbackSpeed: number;
  playbackSpeeds?: readonly number[];
  isPlaying: boolean;
  playingText?: string;
  onPlayFull: (text: string, speed?: number) => void;
  onStopAudio?: () => void;
  onPlaybackSpeedChange: (speed: number) => void;
  onShowToast: (msg: string, type?: 'success' | 'info' | 'warning') => void;
}

const CoachingCard: React.FC<CoachingCardProps> = ({
  title,
  section,
  messageId,
  playbackSpeed,
  playbackSpeeds,
  isPlaying,
  playingText,
  onPlayFull,
  onStopAudio,
  onPlaybackSpeedChange,
  onShowToast
}) => {
  const isCardPlaying = isPlaying && playingText === section.speechText;

  return (
    <div className="mb-2.5 w-full animate-popover rounded-xl border border-black/[0.08] bg-white/90 px-3.5 py-2.5 text-[#1c1917] dark:border-white/[0.08] dark:bg-[#1c1a18]/90 dark:text-[#efede8] sm:px-4 sm:py-3">
      <div className="mb-1 text-[11px] font-medium uppercase tracking-[0.04em] text-amber-700 dark:text-amber-400">
        {title}
      </div>

      <div className="text-[15px] leading-[1.55] sm:leading-[1.6]">
        <SelectableText text={section.text} messageId={messageId} />
      </div>

      {section.explanation && (
        <div className="mt-1.5 text-[13.5px] leading-[1.55] text-[#57534e] dark:text-[#a8a29a]">
          <SelectableText text={section.explanation} messageId={`${messageId}-why`} />
        </div>
      )}

      <div className="mt-1.5 flex items-center justify-between">
        <MessageActionsDock
          content={section.copyText}
          isUser={false}
          isPlaying={isCardPlaying}
          speed={playbackSpeed}
          speeds={playbackSpeeds}
          onPlay={(speed) => onPlayFull(section.speechText, speed)}
          onStop={onStopAudio}
          onSpeedChange={onPlaybackSpeedChange}
          onShowToast={onShowToast}
        />
      </div>
    </div>
  );
};

export const ChatMessage: React.FC<ChatMessageProps> = ({
  message,
  onPlayFull,
  playbackSpeed = 1,
  playbackSpeeds,
  onPlaybackSpeedChange = () => {},
  onStopAudio,
  isStreaming = false,
  isPlaying = false,
  playingText,
  onTruncateAfter,
  onShowToast
}) => {
  const isUser = message.role === 'user';
  const [showCorrection, setShowCorrection] = useState(false);
  const [showNatural, setShowNatural] = useState(false);

  const baseMessageId = message._id ?? `${message.createdAt}-${message.role}`;
  const parsed = useMemo(
    () => (isUser ? null : parseAssistantMessage(message.content)),
    [isUser, message.content]
  );

  const mainText = isUser ? message.content : (parsed?.reply ?? '');
  const mainSpeechText = isUser ? message.content : (mainText || message.content);
  const isCurrentPlaying = !isUser && isPlaying && playingText === mainSpeechText;

  const timeFormatted = message.createdAt
    ? new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';

  const pillClass = (active: boolean) =>
    `inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-[background-color,border-color,color,transform] duration-150 ease-unslop active:scale-[0.97] ${
      active
        ? 'border-amber-500/40 bg-amber-500/[0.1] text-[#1c1917] dark:border-amber-400/40 dark:bg-amber-500/[0.14] dark:text-[#efede8]'
        : 'border-black/[0.08] bg-white/80 text-[#57534e] hover:border-black/[0.16] hover:text-[#1c1917] dark:border-white/[0.08] dark:bg-[#1c1a18] dark:text-[#a8a29a] dark:hover:border-white/[0.16] dark:hover:text-[#efede8]'
    }`;

  return (
    <div className={`group flex w-full flex-col ${isUser ? 'items-end' : 'items-start'}`}>
      {!isUser && (parsed?.correction || parsed?.natural) && (
        <div className="mb-2 flex w-full flex-wrap items-center gap-1.5">
          {parsed.correction && (
            <button
              type="button"
              onClick={() => {
                haptic.tap();
                setShowCorrection((prev) => !prev);
              }}
              aria-expanded={showCorrection}
              className={pillClass(showCorrection)}
            >
              <Check className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
              <span>Виправлення</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ease-unslop ${
                  showCorrection ? 'rotate-180' : ''
                }`}
                strokeWidth={1.5}
              />
            </button>
          )}

          {parsed.natural && (
            <button
              type="button"
              onClick={() => {
                haptic.tap();
                setShowNatural((prev) => !prev);
              }}
              aria-expanded={showNatural}
              className={pillClass(showNatural)}
            >
              <MessageCircle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" strokeWidth={1.65} />
              <span>Розмовна</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ease-unslop ${
                  showNatural ? 'rotate-180' : ''
                }`}
                strokeWidth={1.5}
              />
            </button>
          )}
        </div>
      )}

      {!isUser && showCorrection && parsed?.correction && (
        <CoachingCard
          title="Виправлення"
          section={parsed.correction}
          messageId={`${baseMessageId}::correction`}
          playbackSpeed={playbackSpeed}
          playbackSpeeds={playbackSpeeds}
          isPlaying={isPlaying}
          playingText={playingText}
          onPlayFull={onPlayFull}
          onStopAudio={onStopAudio}
          onPlaybackSpeedChange={onPlaybackSpeedChange}
          onShowToast={onShowToast}
        />
      )}

      {!isUser && showNatural && parsed?.natural && (
        <CoachingCard
          title="Розмовна"
          section={parsed.natural}
          messageId={`${baseMessageId}::natural`}
          playbackSpeed={playbackSpeed}
          playbackSpeeds={playbackSpeeds}
          isPlaying={isPlaying}
          playingText={playingText}
          onPlayFull={onPlayFull}
          onStopAudio={onStopAudio}
          onPlaybackSpeedChange={onPlaybackSpeedChange}
          onShowToast={onShowToast}
        />
      )}

      {(isUser || mainText || isStreaming) && (
        <div
          className={
            isUser
              ? 'max-w-[88%] rounded-xl border border-black/[0.08] bg-white px-3.5 py-2.5 text-[#1c1917] dark:border-white/[0.08] dark:bg-[#1c1a18] dark:text-[#efede8] sm:max-w-[72%] sm:px-4 sm:py-3'
              : 'w-full py-0.5 text-[#1c1917] dark:text-[#efede8] sm:py-1'
          }
        >
          <div
            className={
              isUser
                ? 'text-[15px] leading-[1.55] sm:leading-[1.6]'
                : 'text-[15px] leading-[1.6] sm:leading-[1.7]'
            }
          >
            {isUser && message.attachments && message.attachments.length > 0 && (
              <div className={mainText ? 'mb-2 flex flex-wrap gap-1.5' : 'flex flex-wrap gap-1.5'}>
                {message.attachments.map((att) =>
                  att.previewDataUrl ? (
                    <img
                      key={att.id}
                      src={att.previewDataUrl}
                      alt={att.name}
                      title={`${att.name} (${formatAttachmentSize(att.size)})`}
                      className="h-24 max-w-[160px] rounded-lg border border-black/[0.1] object-cover dark:border-white/[0.1]"
                    />
                  ) : (
                    <div
                      key={att.id}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-black/[0.1] bg-[#f6f5f1] px-2 py-1 text-[12px] text-[#1c1917] dark:border-white/[0.1] dark:bg-[#161513] dark:text-[#efede8]"
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.65} />
                      <span className="max-w-[150px] truncate font-medium">{att.name}</span>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-[#736d65] dark:text-[#8a847c]">
                        {formatAttachmentSize(att.size)}
                      </span>
                    </div>
                  )
                )}
              </div>
            )}
            {mainText ? (
              <SelectableText
                text={mainText}
                messageId={baseMessageId}
                isStreaming={isStreaming}
                showCaret={isStreaming}
              />
            ) : (
              isStreaming && (
                <span
                  className="ml-1 inline-block h-[1em] w-[7px] translate-y-[2px] animate-caret bg-amber-500"
                  aria-hidden="true"
                />
              )
            )}
          </div>
        </div>
      )}

      {!isStreaming && (isUser || Boolean(mainText)) && (
        <div
          className={`mt-1.5 flex items-center gap-2 sm:mt-2 ${
            isUser
              ? 'justify-end opacity-80 transition-opacity duration-150 ease-unslop sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100'
              : 'w-full justify-between'
          }`}
        >
          <MessageActionsDock
            content={mainSpeechText}
            isUser={isUser}
            isPlaying={isCurrentPlaying}
            speed={playbackSpeed}
            speeds={playbackSpeeds}
            onPlay={(speed) => onPlayFull(mainSpeechText, speed)}
            onStop={onStopAudio}
            onSpeedChange={onPlaybackSpeedChange}
            onTruncateAfter={onTruncateAfter ? () => onTruncateAfter(mainSpeechText) : undefined}
            onShowToast={onShowToast}
          />

          {timeFormatted && (
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-[#736d65] dark:text-[#8a847c]">
              {timeFormatted}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
