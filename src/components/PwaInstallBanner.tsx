// language: TypeScript (React), file: src/components/PwaInstallBanner.tsx, target: Web / Mobile Browser
import React from 'react';
import { Download, Share, X } from 'lucide-react';
import { haptic } from '../utils/haptics.ts';
import { BrandMark } from './BrandMark.tsx';

interface PwaInstallBannerProps {
  canPromptInstall: boolean;
  showIosHint: boolean;
  onInstall: () => void;
  onDismiss: () => void;
}

export const PwaInstallBanner: React.FC<PwaInstallBannerProps> = ({
  canPromptInstall,
  showIosHint,
  onInstall,
  onDismiss
}) => {
  if (!canPromptInstall && !showIosHint) return null;

  return (
    <div
      role="region"
      aria-label="Встановлення застосунку"
      className="shrink-0 border-b border-black/[0.08] bg-[#eceae4]/85 px-3 py-2 text-[#1c1917] dark:border-white/[0.08] dark:bg-[#1c1a18] dark:text-[#efede8] sm:px-6"
    >
      <div className="mx-auto flex max-w-3xl items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <BrandMark className="h-3.5 w-3.5 shrink-0" />
          {canPromptInstall ? (
            <p className="truncate text-[12.5px] font-medium">
              Додати FastLearn на головний екран
            </p>
          ) : (
            <p className="flex min-w-0 items-center gap-1.5 truncate text-[12px] text-[#57534e] dark:text-[#a8a29a]">
              <Share className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
              <span className="truncate">
                У Safari: Поділитися → На екран «Додому»
              </span>
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canPromptInstall && (
            <button
              type="button"
              onClick={() => {
                haptic.impact();
                onInstall();
              }}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-amber-500 px-2.5 text-[12px] font-medium text-[#1c1917] transition-[background-color,transform] duration-150 ease-unslop hover:bg-amber-400 active:scale-[0.97]"
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>Встановити</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              haptic.tap();
              onDismiss();
            }}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#736d65] transition-colors duration-150 ease-unslop hover:bg-black/[0.06] hover:text-[#1c1917] dark:text-[#8a847c] dark:hover:bg-white/[0.08] dark:hover:text-[#efede8]"
            title="Приховати"
            aria-label="Приховати пропозицію встановлення"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </div>
  );
};
