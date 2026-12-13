// language: TypeScript (React), file: src/components/ChatInput.tsx, target: Web / Mobile Browser
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, ChevronDown, Plus, Square, Upload, X } from 'lucide-react';
import { Language, ThinkingMode } from '../types.ts';
import { haptic } from '../utils/haptics.ts';
import { MAX_ATTACHMENTS, formatAttachmentSize } from '../utils/attachments.ts';
import { DAILY_LIMIT, formatResetAt } from '../lib/data.ts';
import { THINKING_MODE_OPTIONS, ThinkingModeModal } from './ThinkingModeModal.tsx';

interface ChatInputProps {
  onSend: (text: string, files: File[]) => void;
  onAbort?: () => void;
  disabled?: boolean;
  language: Language;
  thinkingMode?: ThinkingMode;
  onChangeThinkingMode?: (mode: ThinkingMode) => void;
  remainingMessages?: number;
  dailyLimit?: number;
  resetAt?: string;
  isLoggedIn?: boolean;
  onLogin?: () => void;
  onShowToast?: (msg: string, type?: 'success' | 'info' | 'warning') => void;
}

function getFileKey(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function hasTransferFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (Array.from(dataTransfer.types ?? []).includes('Files')) return true;
  return (dataTransfer.files?.length ?? 0) > 0;
}

function normalizePastedFile(file: File, index: number): File {
  const rawName = (file.name || '').trim();
  if (rawName && rawName !== 'image.png' && rawName !== 'blob') {
    return file;
  }
  const ext = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
  const now = new Date();
  const stamp = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');
  const prefix = file.type.startsWith('image/') ? 'screenshot' : 'pasted';
  const suffix = index > 0 ? `_${index + 1}` : '';
  return new File([file], `${prefix}_${stamp}${suffix}.${ext}`, {
    type: file.type || 'application/octet-stream',
    lastModified: Date.now() + index
  });
}

export const ChatInput: React.FC<ChatInputProps> = ({
  onSend,
  onAbort,
  disabled,
  language,
  thinkingMode = 'auto',
  onChangeThinkingMode,
  remainingMessages = DAILY_LIMIT,
  dailyLimit = DAILY_LIMIT,
  resetAt,
  isLoggedIn = false,
  onLogin,
  onShowToast
}) => {
  const [text, setText] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [isThinkingModalOpen, setIsThinkingModalOpen] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const activeThinkingOption =
    THINKING_MODE_OPTIONS.find((option) => option.id === thinkingMode) ?? THINKING_MODE_OPTIONS[0];

  const isSending = Boolean(disabled);
  const isLimitReached = remainingMessages <= 0;
  const isInputBlocked = isSending || isLimitReached;

  const appendFiles = useCallback(
    (picked: File[]) => {
      if (picked.length === 0 || isInputBlocked) return;
      haptic.tap();
      setAttachedFiles((previous) => {
        const seen = new Set(previous.map(getFileKey));
        const next = [...previous];
        let hitCap = false;
        for (const file of picked) {
          if (next.length >= MAX_ATTACHMENTS) {
            hitCap = true;
            break;
          }
          const key = getFileKey(file);
          if (!seen.has(key)) {
            seen.add(key);
            next.push(file);
          }
        }
        if (hitCap) {
          onShowToast?.(`Максимум ${MAX_ATTACHMENTS} файли за одне повідомлення`, 'info');
        }
        return next;
      });
    },
    [isInputBlocked, onShowToast]
  );

  const handlePickFiles = () => {
    if (isInputBlocked) return;
    haptic.tap();
    fileInputRef.current?.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = '';
    appendFiles(picked);
  };

  useEffect(() => {
    if (!isLoggedIn) {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      return;
    }

    const resetDrag = () => {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    };

    const handleDragEnter = (event: DragEvent) => {
      if (isInputBlocked || !hasTransferFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    };

    const handleDragOver = (event: DragEvent) => {
      if (isInputBlocked || !hasTransferFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDragLeave = (event: DragEvent) => {
      if (!hasTransferFiles(event.dataTransfer)) return;
      event.preventDefault();
      const leftWindow =
        event.relatedTarget === null &&
        (event.clientX <= 0 ||
          event.clientY <= 0 ||
          event.clientX >= window.innerWidth ||
          event.clientY >= window.innerHeight);
      if (leftWindow) {
        resetDrag();
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFiles(false);
      }
    };

    const handleDrop = (event: DragEvent) => {
      if (!hasTransferFiles(event.dataTransfer)) return;
      event.preventDefault();
      resetDrag();
      if (isInputBlocked) return;

      const items = Array.from(event.dataTransfer?.items ?? []);
      const droppedFiles: File[] = [];
      let skippedDirectory = false;

      if (items.length > 0) {
        for (const item of items) {
          if (item.kind !== 'file') continue;
          const entry =
            typeof (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry === 'function'
              ? (item as DataTransferItem & { webkitGetAsEntry: () => { isDirectory?: boolean } | null }).webkitGetAsEntry()
              : null;
          if (entry?.isDirectory) {
            skippedDirectory = true;
            continue;
          }
          const file = item.getAsFile();
          if (file) droppedFiles.push(file);
        }
      } else {
        droppedFiles.push(...Array.from(event.dataTransfer?.files ?? []));
      }

      if (skippedDirectory && droppedFiles.length === 0) {
        onShowToast?.('Перетягуйте файли, а не папки', 'warning');
        return;
      }

      if (droppedFiles.length > 0) {
        appendFiles(droppedFiles);
        textareaRef.current?.focus();
      }
    };

    const handlePaste = (event: ClipboardEvent) => {
      if (isInputBlocked) return;
      const target = event.target as HTMLElement | null;
      if (target && target !== textareaRef.current) {
        const insideOtherInput = target.closest('input, textarea, [contenteditable="true"], [role="dialog"]');
        if (insideOtherInput) return;
      }

      const clipboard = event.clipboardData;
      if (!clipboard) return;

      const pastedFiles: File[] = [];
      const seenKeys = new Set<string>();
      for (const item of Array.from(clipboard.items ?? [])) {
        if (item.kind !== 'file') continue;
        const raw = item.getAsFile();
        if (!raw) continue;
        const normalized = normalizePastedFile(raw, pastedFiles.length);
        const key = getFileKey(normalized);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          pastedFiles.push(normalized);
        }
      }

      if (pastedFiles.length === 0 && clipboard.files && clipboard.files.length > 0) {
        Array.from(clipboard.files).forEach((raw, idx) => {
          const normalized = normalizePastedFile(raw, idx);
          const key = getFileKey(normalized);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            pastedFiles.push(normalized);
          }
        });
      }

      if (pastedFiles.length === 0) return;
      const hasPlainText = Boolean(clipboard.getData('text/plain'));
      if (!hasPlainText) {
        event.preventDefault();
      }
      appendFiles(pastedFiles);
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('paste', handlePaste);
    window.addEventListener('blur', resetDrag);

    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
      window.removeEventListener('paste', handlePaste);
      window.removeEventListener('blur', resetDrag);
    };
  }, [appendFiles, isInputBlocked, isLoggedIn, onShowToast]);

  const handleRemoveFile = (target: File) => {
    haptic.tap();
    const targetKey = getFileKey(target);
    setAttachedFiles((previous) => previous.filter((file) => getFileKey(file) !== targetKey));
  };

  const previewUrls = useMemo(
    () =>
      attachedFiles.map((file) =>
        file.type.startsWith('image/') ? URL.createObjectURL(file) : null
      ),
    [attachedFiles]
  );

  useEffect(() => {
    return () => {
      for (const url of previewUrls) {
        if (url) URL.revokeObjectURL(url);
      }
    };
  }, [previewUrls]);

  const canSend = (text.trim().length > 0 || attachedFiles.length > 0) && !isInputBlocked;

  const handleSubmit = (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!canSend) return;

    const filesToSend = attachedFiles;
    haptic.send();
    onSend(text.trim(), filesToSend);
    setText('');
    setAttachedFiles([]);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSubmit();
    }
  };

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (!text) {
      node.style.height = '';
      return;
    }
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 128)}px`;
  }, [text]);

  const placeholder = isLimitReached
    ? `Ліміт · ${resetAt ? formatResetAt(resetAt) : 'скоро'}`
    : language === 'da'
      ? 'Пишіть данською'
      : 'Пишіть англійською';

  if (!isLoggedIn) {
    return (
      <div className="shrink-0 border-t border-black/[0.08] bg-[#f6f5f1] px-3 pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom,0px))] dark:border-white/[0.08] dark:bg-[#121110] sm:px-6 sm:pt-4 sm:pb-safe">
        <div className="mx-auto max-w-3xl">
          <button
            type="button"
            onClick={() => {
              haptic.impact();
              onLogin?.();
            }}
            className="flex h-10 w-full items-center justify-center gap-2.5 rounded-lg bg-[#1c1917] px-5 text-[14px] font-medium text-[#f6f5f1] transition-[background-color,transform] duration-150 ease-unslop hover:bg-[#342e2a] active:scale-[0.98] dark:bg-[#efede8] dark:text-[#161513] dark:hover:bg-white sm:h-11"
          >
            <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
              />
            </svg>
            Увійти через Google
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="shrink-0 border-t border-black/[0.08] bg-[#f6f5f1] px-3 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] dark:border-white/[0.08] dark:bg-[#121110] sm:px-6 sm:pt-4 sm:pb-safe">
      <form onSubmit={handleSubmit} className="mx-auto max-w-3xl">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={handleFileChange}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
        />

        <div className="mb-1.5 flex items-center sm:mb-2">
          <button
            type="button"
            onClick={() => {
              haptic.tap();
              setIsThinkingModalOpen(true);
            }}
            className="inline-flex h-7 w-[36%] min-w-[112px] max-w-[156px] items-center justify-between gap-1.5 rounded-lg border border-black/[0.1] bg-white px-2.5 text-[11.5px] font-medium text-[#1c1917] transition-[background-color,border-color,color,transform] duration-150 ease-unslop hover:border-black/25 hover:bg-[#eceae4] active:scale-[0.98] dark:border-white/[0.1] dark:bg-[#1c1a18] dark:text-[#efede8] dark:hover:border-white/25 dark:hover:bg-[#262421] sm:h-7 sm:w-auto sm:min-w-0 sm:max-w-none sm:justify-start"
            aria-haspopup="dialog"
            aria-expanded={isThinkingModalOpen}
            aria-label={`Режим мислення: ${activeThinkingOption.title}`}
            title={`Режим мислення: ${activeThinkingOption.title}`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${activeThinkingOption.dotClass}`}
                aria-hidden="true"
              />
              <span className="truncate">{activeThinkingOption.shortLabel}</span>
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-[#736d65] dark:text-[#8a847c]" strokeWidth={1.75} />
          </button>
        </div>

        <div
          className={`flex flex-col rounded-xl border bg-white p-1.5 transition-colors duration-150 ease-unslop dark:bg-[#1c1a18] sm:p-2 ${
            attachedFiles.length > 0 ? 'gap-1.5 sm:gap-2' : ''
          } ${
            isDraggingFiles
              ? 'border-amber-500 ring-2 ring-amber-500/20'
              : isLimitReached
                ? 'border-[#dc2626]/45 dark:border-[#e5484d]/45'
                : 'border-black/[0.1] focus-within:border-black/30 dark:border-white/[0.1] dark:focus-within:border-white/30'
          }`}
        >
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 border-b border-black/[0.06] pb-1.5 dark:border-white/[0.06]">
              {attachedFiles.map((file, index) => (
                <div
                  key={getFileKey(file)}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-black/[0.1] bg-[#f6f5f1] py-1 pl-1.5 pr-1 text-[12px] text-[#1c1917] dark:border-white/[0.1] dark:bg-[#161513] dark:text-[#efede8]"
                >
                  {previewUrls[index] && (
                    <img
                      src={previewUrls[index]}
                      alt=""
                      className="h-5 w-5 shrink-0 rounded object-cover"
                    />
                  )}
                  <span className="max-w-[140px] truncate pl-0.5 font-medium sm:max-w-[200px]">
                    {file.name}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-[#736d65] dark:text-[#8a847c]">
                    {formatAttachmentSize(file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemoveFile(file)}
                    disabled={isSending}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[#736d65] transition-colors duration-150 ease-unslop hover:bg-black/[0.08] hover:text-[#1c1917] disabled:opacity-40 dark:text-[#8a847c] dark:hover:bg-white/[0.1] dark:hover:text-[#efede8]"
                    aria-label={`Прибрати ${file.name}`}
                    title="Прибрати файл"
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-end gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={handlePickFiles}
              disabled={isInputBlocked}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-[background-color,border-color,color,transform] duration-150 ease-unslop ${
                isInputBlocked
                  ? 'cursor-not-allowed border-black/[0.06] bg-black/[0.03] text-[#736d65]/60 dark:border-white/[0.06] dark:bg-white/[0.03] dark:text-[#8a847c]/60'
                  : 'border-black/[0.1] bg-[#f6f5f1] text-[#1c1917] hover:border-black/25 hover:bg-[#eceae4] active:scale-[0.97] dark:border-white/[0.1] dark:bg-[#161513] dark:text-[#efede8] dark:hover:border-white/25 dark:hover:bg-[#262421]'
              }`}
              title={isLimitReached ? 'Ліміт вичерпано' : 'Вибрати файл'}
              aria-label="Додати файл"
            >
              <Plus className="h-4 w-4" strokeWidth={1.75} />
            </button>

            <textarea
              ref={textareaRef}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={placeholder}
              rows={1}
              disabled={isLimitReached}
              readOnly={isSending}
              enterKeyHint="send"
              autoComplete="off"
              aria-label="Повідомлення"
              className="max-h-28 min-h-[38px] flex-1 resize-none border-0 bg-transparent px-1.5 py-2 text-[16px] leading-snug text-[#1c1917] placeholder-[#736d65] focus:outline-none disabled:opacity-50 dark:text-[#efede8] dark:placeholder-[#8a847c] sm:max-h-32 sm:min-h-[36px] sm:px-2 sm:py-1.5 sm:text-[14px]"
            />

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <span
                className={`font-mono text-[12px] tabular-nums ${
                  isLimitReached
                    ? 'text-[#dc2626] dark:text-[#e5484d]'
                    : remainingMessages <= 5
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-[#736d65] dark:text-[#8a847c]'
                }`}
                title={`Залишилось ${remainingMessages} з ${dailyLimit} повідомлень`}
              >
                {remainingMessages}/{dailyLimit}
              </span>

              {isSending && onAbort ? (
                <button
                  type="button"
                  onClick={() => {
                    haptic.tap();
                    onAbort();
                  }}
                  className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#eceae4] text-[#1c1917] transition-[background-color,transform] duration-150 ease-unslop hover:bg-black/[0.12] active:scale-[0.97] dark:bg-[#262421] dark:text-[#efede8] dark:hover:bg-white/[0.14]"
                  title="Зупинити відповідь"
                  aria-label="Зупинити відповідь"
                >
                  <Square className="h-3.5 w-3.5 fill-current" strokeWidth={1.5} />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!canSend}
                  className={`flex h-9 w-9 items-center justify-center rounded-lg transition-[background-color,color,transform] duration-150 ease-unslop ${
                    canSend
                      ? 'bg-amber-500 text-[#1c1917] hover:bg-amber-400 active:scale-[0.97]'
                      : 'cursor-not-allowed bg-black/[0.06] text-[#736d65] dark:bg-white/[0.06] dark:text-[#8a847c]'
                  }`}
                  title={isLimitReached ? 'Ліміт вичерпано' : 'Надіслати'}
                  aria-label="Надіслати повідомлення"
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={1.5} />
                </button>
              )}
            </div>
          </div>
        </div>
      </form>

      <ThinkingModeModal
        isOpen={isThinkingModalOpen}
        value={thinkingMode}
        onSelect={(mode) => onChangeThinkingMode?.(mode)}
        onClose={() => setIsThinkingModalOpen(false)}
      />

      {isDraggingFiles && (
        <div
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[#f6f5f1]/85 p-4 backdrop-blur-[2px] dark:bg-[#121110]/85"
          aria-live="polite"
        >
          <div className="flex w-full max-w-sm flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-amber-500/80 bg-white px-6 py-8 text-center shadow-[0_8px_24px_rgba(0,0,0,0.08)] dark:bg-[#1c1a18] dark:shadow-none">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <Upload className="h-5 w-5" strokeWidth={1.75} />
            </span>
            <p className="text-[15px] font-medium text-[#1c1917] dark:text-[#efede8]">
              Відпустіть файл, щоб прикріпити
            </p>
            <p className="text-[12px] text-[#736d65] dark:text-[#8a847c]">
              До {MAX_ATTACHMENTS} файлів · фото, PDF, DOCX, PPTX, XLSX, код, текст, аудіо
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
