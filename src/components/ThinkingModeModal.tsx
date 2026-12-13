// language: TypeScript (React), file: src/components/ThinkingModeModal.tsx, target: Web / Mobile Browser
import React, { useEffect, useState } from 'react';
import { Brain, Check, Cpu, Sparkles, X, Zap } from 'lucide-react';
import { ThinkingMode } from '../types.ts';
import { haptic } from '../utils/haptics.ts';

export interface ThinkingModeOption {
  id: ThinkingMode;
  shortLabel: string;
  title: string;
  description: string;
  dotClass: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

export const THINKING_MODE_OPTIONS: ThinkingModeOption[] = [
  {
    id: 'auto',
    shortLabel: 'Авто',
    title: 'Автоматичне',
    description: 'Адаптивний баланс під активну модель: швидко на Gemma 4, помірно на Gemini.',
    dotClass: 'bg-amber-500',
    icon: Sparkles
  },
  {
    id: 'minimal',
    shortLabel: 'Швидко',
    title: 'Мінімальне (Швидко)',
    description: 'Майже без паузи на внутрішні роздуми — миттєві живі відповіді.',
    dotClass: 'bg-emerald-500',
    icon: Zap
  },
  {
    id: 'medium',
    shortLabel: 'Середнє',
    title: 'Середнє',
    description: 'Зважений розбір граматики, файлів і веб-пошуку (помірний ліміт роздумів).',
    dotClass: 'bg-sky-500',
    icon: Brain
  },
  {
    id: 'high',
    shortLabel: 'Глибоке',
    title: 'Глибоке (Максимум)',
    description: 'Максимальний бюджет роздумів для складних запитань, аналізу документів і логіки.',
    dotClass: 'bg-violet-500',
    icon: Cpu
  }
];

interface ThinkingModeModalProps {
  isOpen: boolean;
  value: ThinkingMode;
  onSelect: (mode: ThinkingMode) => void;
  onClose: () => void;
}

export const ThinkingModeModal: React.FC<ThinkingModeModalProps> = ({
  isOpen,
  value,
  onSelect,
  onClose
}) => {
  const [shouldRender, setShouldRender] = useState(isOpen);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setShouldRender(true);
      const frame = requestAnimationFrame(() => {
        requestAnimationFrame(() => setIsVisible(true));
      });
      return () => cancelAnimationFrame(frame);
    }

    setIsVisible(false);
    const timer = window.setTimeout(() => setShouldRender(false), 180);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!shouldRender) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <div
        className={`fixed inset-0 bg-black/45 transition-opacity duration-200 ease-unslop dark:bg-black/75 ${
          isVisible ? 'opacity-100' : 'opacity-0'
        }`}
        onClick={() => {
          haptic.tap();
          onClose();
        }}
        aria-hidden="true"
      />

      <div
        className={`relative z-10 flex w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-black/[0.08] bg-[#f6f5f1] text-[#1c1917] shadow-[0_8px_24px_rgba(0,0,0,0.08)] transition-[opacity,transform] duration-200 ease-unslop dark:border-white/[0.08] dark:bg-[#121110] dark:text-[#efede8] dark:shadow-none sm:max-w-sm sm:rounded-xl ${
          isVisible ? 'translate-y-0 opacity-100 sm:scale-100' : 'translate-y-4 opacity-0 sm:scale-[0.98]'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label="Режим мислення"
      >
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-black/15 dark:bg-white/15 sm:hidden" />

        <div className="flex h-12 shrink-0 items-center justify-between border-b border-black/[0.08] bg-white px-4 dark:border-white/[0.08] dark:bg-[#1c1a18] sm:h-13">
          <div className="flex items-center gap-2">
            <Brain className="h-4 w-4 text-amber-500" strokeWidth={1.75} />
            <h2 className="text-[14px] font-medium tracking-[-0.01em]">Режим мислення</h2>
          </div>
          <button
            type="button"
            onClick={() => {
              haptic.tap();
              onClose();
            }}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#736d65] transition-colors duration-150 ease-unslop hover:bg-[#eceae4] hover:text-[#1c1917] dark:text-[#8a847c] dark:hover:bg-[#262421] dark:hover:text-[#efede8]"
            aria-label="Закрити"
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>

        <div className="flex flex-col gap-2 p-3 pb-[calc(0.875rem+env(safe-area-inset-bottom,0px))] sm:p-3.5">
          {THINKING_MODE_OPTIONS.map((option) => {
            const Icon = option.icon;
            const selected = value === option.id;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => {
                  haptic.impact();
                  onSelect(option.id);
                  onClose();
                }}
                className={`flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,transform] duration-150 ease-unslop active:scale-[0.99] ${
                  selected
                    ? 'border-amber-500/60 bg-amber-500/[0.08] dark:border-amber-400/50 dark:bg-amber-500/[0.1]'
                    : 'border-black/[0.08] bg-white hover:border-black/20 hover:bg-[#eceae4]/70 dark:border-white/[0.08] dark:bg-[#1c1a18] dark:hover:border-white/20 dark:hover:bg-[#262421]/70'
                }`}
                aria-pressed={selected}
              >
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-black/[0.08] bg-[#f6f5f1] dark:border-white/[0.08] dark:bg-[#161513]">
                  <Icon className="h-3.5 w-3.5 text-[#1c1917] dark:text-[#efede8]" strokeWidth={1.75} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${option.dotClass}`} aria-hidden="true" />
                    <span className="text-[13px] font-medium text-[#1c1917] dark:text-[#efede8]">
                      {option.title}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11.5px] leading-snug text-[#57534e] dark:text-[#a8a29a]">
                    {option.description}
                  </p>
                </div>
                {selected && (
                  <Check className="mt-1 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={2} />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
