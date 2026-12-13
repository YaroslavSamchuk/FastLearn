// language: TypeScript (React), file: src/App.tsx, target: Web / Mobile Browser
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Chat,
  ChatAttachmentMeta,
  ChatAttachmentPayload,
  ChatContextMemory,
  ChatFileVaultPayload,
  ChatTurn,
  IssuedFileRefEvent,
  Language,
  MemoryToolEvent,
  Message,
  PlaybackSpeedsTuple,
  Quota,
  ThinkingMode,
  User,
  UserMemories
} from './types.ts';
import { Header } from './components/Header.tsx';
import {
  MAX_BINARY_ATTACHMENT_TURNS,
  MAX_CHAT_HISTORY_MESSAGES,
  compactMessagesSources,
  computeCacheAlignedWindowStart,
  mergeChatMemory
} from '../server/historyCompactor.js';
import { MAX_CHAT_VAULT_FILES } from '../server/fileVault.js';
import { normalizeThinkingMode } from '../server/modelConfig.js';
import { ChatStream } from './components/ChatStream.tsx';
import {
  createInitialWaitingState,
  reduceWaitingState,
  type WaitingState
} from './lib/waitingStatus.ts';
import { ChatInput } from './components/ChatInput.tsx';
import { SelectionPopover } from './components/SelectionPopover.tsx';
import { Toast } from './components/Toast.tsx';
import { BrandMark } from './components/BrandMark.tsx';
import { PwaInstallBanner } from './components/PwaInstallBanner.tsx';

const BurgerDrawer = lazy(() =>
  import('./components/BurgerDrawer.tsx').then((module) => ({ default: module.BurgerDrawer }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal.tsx').then((module) => ({ default: module.SettingsModal }))
);
import { SelectionProvider, useWordSelection } from './context/SelectionContext.tsx';
import { useAudio } from './hooks/useAudio.ts';
import { usePwaInstall } from './hooks/usePwaInstall.ts';
import { useToast } from './hooks/useToast.ts';
import { haptic } from './utils/haptics.ts';
import { payloadFromMetaFallback, prepareAttachmentsForSend } from './utils/attachments.ts';
import { parseAssistantMessage } from './utils/messageSections.ts';
import {
  ApiError,
  checkHealth,
  fetchSpeechAudio,
  generateChatTitle,
  getSessionUser,
  getWorkspace,
  isCacheableSpeechAudio,
  logoutSession,
  saveWorkspace,
  streamChat
} from './lib/api.ts';
import { goToGoogleLogin } from './lib/auth.ts';
import {
  createAssistantMessage,
  createChat,
  createDefaultData,
  createUserMessage,
  formatResetAt,
  normalizeQuota
} from './lib/data.ts';
import { log } from './lib/logger.ts';
import { readString, storageKeys, writeString } from './lib/storage.ts';
import {
  deleteChatCachedAttachments,
  loadCachedAttachment,
  saveAttachmentGeminiRefs,
  saveCachedAttachment
} from './lib/attachmentCache.ts';
import { loadSpeechAudio } from './lib/speechAudioCache.ts';
import { SPEECH_PLAYBACK_SPEEDS, toSpeechText } from './lib/speech.ts';
import {
  getCachedSpeech,
  saveCachedSpeech,
  warmTranslationHistory
} from './lib/translationHistory.ts';
import {
  DEFAULT_PLAYBACK_SPEEDS,
  normalizePlaybackSpeeds,
  normalizeVoices
} from '../server/ttsConfig.js';

const VOICE_PREVIEW_TEXT: Record<Language, string> = {
  da: 'Hej, hvordan går det i dag?',
  en: 'Hello, how is your day going?'
};

const GOOGLE_CLIENT_ID =
  (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ||
  '1070469323860-5tkdtehar2jl2ktjlfh6h9bd4k3ou6gp.apps.googleusercontent.com';

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function preloadAssistantAudio(
  text: string,
  userId: string,
  language: Language,
  voice: string,
  speeds: readonly number[] = SPEECH_PLAYBACK_SPEEDS
): void {
  const spokenText = toSpeechText(text, language);
  if (!spokenText) return;

  const uniqueSpeeds = Array.from(new Set(speeds.length > 0 ? speeds : SPEECH_PLAYBACK_SPEEDS));

  const preloadSpeed = async (speed: number) => {
    const cachedAudio = await getCachedSpeech(userId, language, text, speed, voice).catch((error: unknown) => {
      log.warn('audio', 'Could not check the assistant audio cache', {
        language,
        speed,
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    });
    if (cachedAudio) return;
    const audio = await loadSpeechAudio(
      language,
      spokenText,
      speed,
      () => fetchSpeechAudio(spokenText, language, speed, undefined, voice || undefined),
      voice
    );
    if (isCacheableSpeechAudio(audio)) {
      await saveCachedSpeech(userId, language, text, speed, audio, voice, { kind: 'message' });
    }
  };

  const [primarySpeed, ...secondarySpeeds] = uniqueSpeeds;
  void preloadSpeed(primarySpeed)
    .then(() => Promise.all(secondarySpeeds.map(preloadSpeed)))
    .then(() => {
      log.info('audio', 'Assistant message audio preloaded', {
        language,
        chars: spokenText.length
      });
    })
    .catch((error: unknown) => {
      log.warn('audio', 'Could not preload assistant message audio', {
        language,
        chars: spokenText.length,
        error: error instanceof Error ? error.message : String(error)
      });
    });
}

function isUserAbort(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

const AppContent: React.FC = () => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    return readString(storageKeys.theme) === 'light' ? 'light' : 'dark';
  });
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [data, setData] = useState(() => createDefaultData());
  const [currentLanguage, setCurrentLanguage] = useState<Language>(() => user?.currentLanguage ?? 'da');
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>(() =>
    normalizeThinkingMode(readString(storageKeys.thinkingMode))
  );
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const playbackSpeedRef = useRef(playbackSpeed);
  playbackSpeedRef.current = playbackSpeed;

  const [streamingContent, setStreamingContent] = useState('');
  const [streamingChatId, setStreamingChatId] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [waitingStatus, setWaitingStatus] = useState<WaitingState>(() => createInitialWaitingState());
  const [playingPhrase, setPlayingPhrase] = useState<string | undefined>();
  const [playingPhraseWithPauses, setPlayingPhraseWithPauses] = useState(false);

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const chatStreamRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const bootLoggedRef = useRef(false);
  const healthCheckedRef = useRef(false);
  const skipNextWorkspaceSaveRef = useRef(false);
  const renamedChatIdsRef = useRef<Set<string>>(new Set());
  const sessionAttachmentsRef = useRef<Map<string, ChatAttachmentPayload[]>>(new Map());

  const { toasts, showToast, dismissToast } = useToast();
  const {
    canPromptInstall,
    showIosHint,
    showInstallBanner,
    promptInstall,
    dismissBanner
  } = usePwaInstall();

  const handleInstallApp = useCallback(async () => {
    const outcome = await promptInstall();
    if (outcome === 'accepted') {
      showToast('FastLearn встановлено на пристрій', 'success');
    }
  }, [promptInstall, showToast]);

  const currentVoice = data.voices[currentLanguage];
  const currentSpeeds = data.playbackSpeeds[currentLanguage] ?? DEFAULT_PLAYBACK_SPEEDS[currentLanguage];
  const handleAudioError = useCallback(
    (message: string) => {
      showToast(message, 'warning');
    },
    [showToast]
  );
  const { play, stop, isPlaying, currentSpeed } = useAudio(
    currentLanguage,
    user?.id ?? '',
    currentVoice,
    handleAudioError
  );
  const { selection, clearSelection } = useWordSelection();

  useEffect(() => {
    const syncViewportHeight = () => {
      const height = window.visualViewport?.height ?? window.innerHeight;
      document.documentElement.style.setProperty('--app-height', `${Math.round(height)}px`);
    };

    syncViewportHeight();
    window.addEventListener('resize', syncViewportHeight);
    window.visualViewport?.addEventListener('resize', syncViewportHeight);

    return () => {
      window.removeEventListener('resize', syncViewportHeight);
      window.visualViewport?.removeEventListener('resize', syncViewportHeight);
    };
  }, []);

  useEffect(() => {
    if (!currentSpeeds.includes(playbackSpeed)) {
      setPlaybackSpeed(currentSpeeds[0] ?? 1);
    }
  }, [currentLanguage, currentSpeeds, playbackSpeed]);

  const currentChats = useMemo(
    () =>
      data.chats
        .filter((chat) => chat.language === currentLanguage)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [data.chats, currentLanguage]
  );

  const activeChatId = useMemo(() => {
    const stored = data.activeChatId[currentLanguage];
    if (stored && currentChats.some((chat) => chat._id === stored)) return stored;
    return currentChats[0]?._id ?? null;
  }, [data.activeChatId, currentLanguage, currentChats]);

  const activeChat = currentChats.find((chat) => chat._id === activeChatId) ?? null;
  const messages = activeChatId ? data.messages[activeChatId] ?? [] : [];

  useEffect(() => {
    installTheme(theme);
    writeString(storageKeys.theme, theme);
  }, [theme]);

  useEffect(() => {
    if (!user) return;
    if (skipNextWorkspaceSaveRef.current) {
      skipNextWorkspaceSaveRef.current = false;
      return;
    }

    const timeout = window.setTimeout(() => {
      void saveWorkspace({
        theme,
        currentLanguage,
        thinkingMode,
        voices: data.voices,
        playbackSpeeds: data.playbackSpeeds,
        chats: data.chats,
        messages: data.messages,
        memories: data.memories,
        quota: data.quota,
        activeChatId: data.activeChatId
      }).catch((error) => {
        log.error('workspace', 'Could not save workspace to MongoDB', { error: errorText(error) });
      });
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [user, theme, currentLanguage, thinkingMode, data]);

  useEffect(() => {
    if (!user?.id) return;

    setData((previous) => {
      if (!previous.ownerId) return { ...previous, ownerId: user.id };
      if (previous.ownerId === user.id) return previous;

      log.warn('data', 'A different account signed in; starting a separate local workspace', {
        previousOwner: previous.ownerId,
        nextOwner: user.id
      });
      return createDefaultData(user.id);
    });
  }, [user?.id]);

  useEffect(() => {
    setUser((previous) => {
      if (!previous || previous.currentLanguage === currentLanguage) return previous;
      return { ...previous, currentLanguage };
    });
  }, [currentLanguage]);

  useEffect(() => {
    const resetIfNeeded = () => {
      setData((previous) => {
        const quota = normalizeQuota(previous.quota);
        if (quota.resetAt === previous.quota.resetAt && quota.remaining === previous.quota.remaining) {
          return previous;
        }
        log.info('quota', 'Quota window reset', {
          remaining: quota.remaining,
          resetAt: quota.resetAt
        });
        return { ...previous, quota };
      });
    };

    resetIfNeeded();
    const interval = window.setInterval(resetIfNeeded, 60_000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    let active = true;

    getSessionUser()
      .then(async (sessionUser) => {
        if (!active) return;
        if (!sessionUser) {
          setUser(null);
          setAuthChecked(true);
          return;
        }

        const workspace = await getWorkspace();
        if (!active) return;

        const chats = Array.isArray(workspace.chats) ? workspace.chats as Chat[] : [];
        const messages = workspace.messages && typeof workspace.messages === 'object'
          ? workspace.messages as Record<string, Message[]>
          : {};
        const memories = workspace.memories && typeof workspace.memories === 'object'
          ? workspace.memories as UserMemories
          : createDefaultData(sessionUser.id).memories;
        const quota = workspace.quota && typeof workspace.quota === 'object'
          ? normalizeQuota(workspace.quota as Partial<Quota>)
          : normalizeQuota();
        const activeChatIdValue = workspace.activeChatId && typeof workspace.activeChatId === 'object'
          ? workspace.activeChatId as Record<Language, string | null>
          : { da: null, en: null };

        skipNextWorkspaceSaveRef.current = true;
        setTheme(workspace.theme === 'light' ? 'light' : 'dark');
        if (workspace.thinkingMode) {
          const syncedMode = normalizeThinkingMode(workspace.thinkingMode);
          setThinkingMode(syncedMode);
          writeString(storageKeys.thinkingMode, syncedMode);
        }
        setData({
          ownerId: sessionUser.id,
          chats,
          messages,
          words: [],
          memories,
          quota,
          activeChatId: activeChatIdValue,
          voices: normalizeVoices(workspace.voices),
          playbackSpeeds: normalizePlaybackSpeeds(workspace.playbackSpeeds)
        });
        setCurrentLanguage(workspace.currentLanguage === 'en' ? 'en' : 'da');
        setUser({
          ...sessionUser,
          currentLanguage: workspace.currentLanguage === 'en' ? 'en' : 'da'
        });
        setAuthChecked(true);
        showToast(`Вітаємо, ${sessionUser.name.split(' ')[0]}`, 'success');
        log.info('auth', 'Mongo workspace loaded', { userId: sessionUser.id });
      })
      .catch((error) => {
        if (!active) return;
        log.error('auth', 'Session check failed', { error: errorText(error) });
        setAuthChecked(true);
        showToast(`Не вдалося завантажити профіль: ${errorText(error)}`, 'warning');
      });

    return () => {
      active = false;
    };
  }, [showToast]);

  useEffect(() => {
    if (healthCheckedRef.current) return;
    healthCheckedRef.current = true;

    checkHealth()
      .then((health) => {
        log.info('api', 'Backend is online', health);
        if (!Array.isArray(health.thinkingModes)) {
          log.warn('api', 'Cloudflare Worker needs redeploy (worker/index.ts build is behind frontend)', {
            edge: health.provider,
            version: health.version ?? 'legacy'
          });
        }
      })
      .catch((error) => {
        log.warn('api', 'Backend health check failed', { error: errorText(error) });
      });
  }, []);

  useEffect(() => {
    warmTranslationHistory();
    if (bootLoggedRef.current) return;
    bootLoggedRef.current = true;

    log.info('app', 'FastLearn booted', {
      mode: import.meta.env.DEV ? 'development' : 'production',
      language: currentLanguage,
      signedIn: Boolean(user),
      chats: data.chats.length
    });
    // Boot log intentionally runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (currentChats.length > 0) return;
    const chat = createChat(currentLanguage, user?.id ?? 'local');
    setData((previous) => {
      if (previous.chats.some((item) => item.language === currentLanguage)) return previous;
      return {
        ...previous,
        chats: [chat, ...previous.chats],
        messages: { ...previous.messages, [chat._id]: [] },
        activeChatId: { ...previous.activeChatId, [currentLanguage]: chat._id }
      };
    });
    log.info('data', 'Created a chat for the active language', { language: currentLanguage });
  }, [currentLanguage, currentChats.length, user?.id]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setIsDrawerOpen(false);
      setIsSettingsOpen(false);
      clearSelection();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [clearSelection]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleToggleTheme = () => {
    haptic.tap();
    setTheme((previous) => (previous === 'dark' ? 'light' : 'dark'));
    log.info('theme', 'Theme changed', { theme: theme === 'dark' ? 'light' : 'dark' });
  };

  const handleGoogleLogin = () => {
    haptic.impact();
    try {
      goToGoogleLogin(GOOGLE_CLIENT_ID);
    } catch (error) {
      log.error('auth', 'Could not start Google sign-in', { error: errorText(error) });
      showToast(errorText(error), 'warning');
    }
  };

  const handleOpenDrawer = () => {
    clearSelection();
    setIsSettingsOpen(false);
    setIsDrawerOpen(true);
  };

  const handleOpenSettings = () => {
    clearSelection();
    setIsDrawerOpen(false);
    setIsSettingsOpen(true);
  };

  const handleLogout = async () => {
    abortRef.current?.abort();
    stop();
    setPlayingPhrase(undefined);
    setStreamingContent('');
    setStreamingChatId(null);
    setIsDrawerOpen(false);
    setIsSettingsOpen(false);
    clearSelection();
    try {
      await logoutSession();
      setUser(null);
      setData(createDefaultData());
      showToast('Ви вийшли з акаунта', 'info');
      log.info('auth', 'Signed out');
    } catch (error) {
      showToast(errorText(error), 'warning');
      log.error('auth', 'Logout failed', { error: errorText(error) });
    }
  };

  const handlePlayAudio = useCallback(
    (
      text: string,
      speed = playbackSpeedRef.current,
      cacheForHistory = false,
      addPhrasePauses = false,
      cacheTextOverride?: string,
      overrideLanguage?: Language
    ) => {
      if (!text.trim()) return;
      const targetLanguage = overrideLanguage ?? currentLanguage;
      const targetVoice = overrideLanguage ? data.voices[overrideLanguage] : undefined;
      setPlayingPhrase(text);
      setPlayingPhraseWithPauses(addPhrasePauses);
      void play(
        text,
        speed,
        cacheForHistory,
        addPhrasePauses,
        targetVoice,
        cacheTextOverride,
        targetLanguage,
        cacheTextOverride ? 'selection' : 'message'
      );
    },
    [play, currentLanguage, data.voices]
  );

  const handleStopAudio = useCallback(() => {
    stop();
    setPlayingPhrase(undefined);
    setPlayingPhraseWithPauses(false);
  }, [stop]);

  const handlePlaybackSpeedChange = useCallback(
    (speed: number) => {
      setPlaybackSpeed(speed);
      if (isPlaying && playingPhrase) {
        void play(playingPhrase, speed, playingPhraseWithPauses, playingPhraseWithPauses);
      }
    },
    [isPlaying, play, playingPhrase, playingPhraseWithPauses]
  );

  const selectionAutoplayRef = useRef({
    handlePlayAudio,
    currentLanguage,
    currentSpeeds
  });
  selectionAutoplayRef.current = {
    handlePlayAudio,
    currentLanguage,
    currentSpeeds
  };
  const selectionTextRef = useRef<string | undefined>(undefined);
  selectionTextRef.current = selection?.text;

  useEffect(() => {
    if (!selection?.id || !selectionTextRef.current) return;
    const { handlePlayAudio: playAudio, currentLanguage: lang, currentSpeeds: speeds } =
      selectionAutoplayRef.current;
    playAudio(selectionTextRef.current, speeds[0] ?? 1, true, lang === 'da', selectionTextRef.current);
  }, [selection?.id]);

  const handleSelectLanguage = (language: Language) => {
    if (language === currentLanguage) return;
    haptic.tap();
    clearSelection();
    stop();
    setPlayingPhrase(undefined);
    setCurrentLanguage(language);
    showToast(language === 'da' ? 'Мова практики: данська' : 'Мова практики: англійська', 'info');
    log.info('language', 'Practice language changed', { language });
  };

  const handleUpdateVoice = (language: Language, voice: string) => {
    if (data.voices[language] === voice) return;
    stop();
    setPlayingPhrase(undefined);
    setData((previous) => ({
      ...previous,
      voices: { ...previous.voices, [language]: voice }
    }));
    log.info('audio', 'Practice voice changed', { language, voice });
  };

  const handleUpdatePlaybackSpeeds = (language: Language, speeds: PlaybackSpeedsTuple) => {
    setData((previous) => ({
      ...previous,
      playbackSpeeds: { ...previous.playbackSpeeds, [language]: speeds }
    }));
    log.info('audio', 'Practice playback speeds changed', { language, speeds });
  };

  const handlePreviewVoice = (language: Language, voice: string) => {
    const sample = VOICE_PREVIEW_TEXT[language];
    if (isPlaying && playingPhrase === sample) {
      handleStopAudio();
      return;
    }
    setPlayingPhrase(sample);
    setPlayingPhraseWithPauses(false);
    void play(sample, 1, false, false, voice);
  };

  const handleSelectChat = (chatId: string) => {
    clearSelection();
    stop();
    setPlayingPhrase(undefined);
    setData((previous) => ({
      ...previous,
      activeChatId: { ...previous.activeChatId, [currentLanguage]: chatId }
    }));
    log.debug('chat', 'Chat opened', { chatId });
  };

  const handleCreateNewChat = () => {
    setIsDrawerOpen(false);
    const activeMessages = activeChatId ? data.messages[activeChatId] ?? [] : [];
    if (activeChatId && activeMessages.length === 0) {
      log.debug('chat', 'New chat skipped: the active chat is already empty', { chatId: activeChatId });
      return;
    }

    const existingEmpty = currentChats.find((c) => (data.messages[c._id]?.length ?? 0) === 0);
    if (existingEmpty) {
      clearSelection();
      stop();
      setData((previous) => ({
        ...previous,
        activeChatId: { ...previous.activeChatId, [currentLanguage]: existingEmpty._id }
      }));
      return;
    }

    const chat = createChat(currentLanguage, user?.id ?? 'local');
    clearSelection();
    stop();
    setData((previous) => ({
      ...previous,
      chats: [chat, ...previous.chats],
      messages: { ...previous.messages, [chat._id]: [] },
      activeChatId: { ...previous.activeChatId, [currentLanguage]: chat._id }
    }));
    showToast('Створено новий діалог', 'success');
    log.info('chat', 'Chat created', { chatId: chat._id, language: currentLanguage });
  };

  const handleRenameChat = useCallback(
    (newTitle: string) => {
      if (!activeChatId) return;
      const trimmed = newTitle.trim().slice(0, 60);
      if (!trimmed) return;
      renamedChatIdsRef.current.add(activeChatId);
      setData((previous) => ({
        ...previous,
        chats: previous.chats.map((chat) =>
          chat._id === activeChatId ? { ...chat, title: trimmed } : chat
        )
      }));
      showToast('Назву діалогу змінено', 'success');
      haptic.tap();
      log.info('chat', 'Chat renamed by user', { chatId: activeChatId, title: trimmed });
    },
    [activeChatId, showToast]
  );

  const handleDeleteChat = (chatId: string) => {
    const chat = data.chats.find((item) => item._id === chatId);
    if (!chat) {
      log.warn('chat', 'Tried to delete a missing chat', { chatId });
      return;
    }

    if (streamingChatId === chatId) {
      abortRef.current?.abort();
      log.info('chat', 'Cancelled streaming for a chat that is being deleted', { chatId });
    }

    const remaining = data.chats.filter(
      (item) => item._id !== chatId && item.language === chat.language
    );
    const replacement = remaining.length === 0 ? createChat(chat.language, user?.id ?? 'local') : null;
    const nextActiveId =
      data.activeChatId[chat.language] === chatId
        ? remaining[0]?._id ?? replacement?._id ?? null
        : data.activeChatId[chat.language];

    setData((previous) => {
      const chats = previous.chats.filter((item) => item._id !== chatId);
      if (replacement) chats.unshift(replacement);
      const nextMessages = { ...previous.messages };
      delete nextMessages[chatId];
      if (replacement) nextMessages[replacement._id] = [];
      return {
        ...previous,
        chats,
        messages: nextMessages,
        activeChatId: { ...previous.activeChatId, [chat.language]: nextActiveId }
      };
    });

    void deleteChatCachedAttachments(chatId);
    showToast('Діалог видалено', 'info');
    log.info('chat', 'Chat deleted', { chatId, replacement: replacement?._id ?? null });
  };

  const handleDeleteChatMemoryNote = useCallback(
    (chatId: string, noteId: string) => {
      setData((previous) => ({
        ...previous,
        chats: previous.chats.map((chat) => {
          if (chat._id !== chatId || !chat.memory) return chat;
          return {
            ...chat,
            memory: {
              ...chat.memory,
              notes: chat.memory.notes.filter((note) => note.id !== noteId)
            }
          };
        })
      }));
      haptic.tap();
      showToast('Запис пам’яті діалогу видалено', 'info');
    },
    [showToast]
  );

  const ensureChatId = (): string | null => {
    if (activeChatId) return activeChatId;
    const chat = createChat(currentLanguage, user?.id ?? 'local');
    setData((previous) => ({
      ...previous,
      chats: [chat, ...previous.chats],
      messages: { ...previous.messages, [chat._id]: [] },
      activeChatId: { ...previous.activeChatId, [currentLanguage]: chat._id }
    }));
    log.info('chat', 'Created a chat on demand', { chatId: chat._id });
    return chat._id;
  };

  const handleThinkingModeChange = useCallback(
    (nextMode: ThinkingMode) => {
      const normalized = normalizeThinkingMode(nextMode);
      setThinkingMode(normalized);
      writeString(storageKeys.thinkingMode, normalized);
      log.info('settings', 'Thinking mode updated', { thinkingMode: normalized });
    },
    []
  );

  const handleAbortSending = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleTruncateAfterMessage = useCallback(
    (index: number) => {
      if (!activeChatId || index < 0 || isSending || sendingRef.current) return;
      clearSelection();
      stop();
      setPlayingPhrase(undefined);
      setData((previous) => {
        const list = previous.messages[activeChatId] ?? [];
        if (index >= list.length - 1) return previous;
        const trimmed = compactMessagesSources(list.slice(0, index + 1));
        return {
          ...previous,
          messages: {
            ...previous.messages,
            [activeChatId]: trimmed
          },
          chats: previous.chats.map((chat) =>
            chat._id === activeChatId
              ? {
                  ...chat,
                  updatedAt: new Date().toISOString(),
                  ...(chat.memory?.compactedThroughCount !== undefined
                    ? {
                        memory: {
                          ...chat.memory,
                          compactedThroughCount: Math.min(chat.memory.compactedThroughCount, index + 1)
                        }
                      }
                    : {})
                }
              : chat
          )
        };
      });
      haptic.warning();
      showToast('Повідомлення нижче видалено', 'info');
      log.info('chat', 'Truncated messages after selected turn', { chatId: activeChatId, keepCount: index + 1 });
    },
    [activeChatId, clearSelection, isSending, showToast, stop]
  );

  const handleSendMessage = async (rawText: string, files: File[] = []) => {
    const text = rawText.trim();
    if ((!text && files.length === 0) || isSending || sendingRef.current) return;
    if (!user) {
      handleGoogleLogin();
      return;
    }

    const quota = normalizeQuota(data.quota);
    if (quota.remaining <= 0) {
      haptic.warning();
      showToast(`Ліміт вичерпано. Оновлення через ${formatResetAt(quota.resetAt)}`, 'warning');
      return;
    }

    const chatId = ensureChatId();
    if (!chatId) {
      showToast('Не вдалося створити діалог', 'warning');
      return;
    }

    clearSelection();
    stop();
    setPlayingPhrase(undefined);
    sendingRef.current = true;
    setIsSending(true);
    setWaitingStatus(createInitialWaitingState());
    setStreamingContent('');
    setStreamingChatId(chatId);

    const prepared =
      files.length > 0
        ? await prepareAttachmentsForSend(files)
        : { items: [], rejected: [] };
    if (prepared.rejected.length > 0) {
      showToast(`Пропущено: ${prepared.rejected.join(', ')}`, 'warning');
    }
    if (!text && prepared.items.length === 0) {
      setIsSending(false);
      sendingRef.current = false;
      return;
    }

    const attachmentMeta = prepared.items.map((item) => item.meta);
    const attachmentPayloads = prepared.items.map((item) => item.payload);
    const userMessage = createUserMessage(chatId, text, user.id, attachmentMeta);
    if (userMessage._id && attachmentPayloads.length > 0) {
      sessionAttachmentsRef.current.set(userMessage._id, attachmentPayloads);
    }
    if (prepared.items.length > 0) {
      void Promise.all(
        prepared.items.map((item) => saveCachedAttachment(item.meta.id, chatId, item.payload))
      );
    }

    const hydrateMetaList = async (
      metaList: ChatAttachmentMeta[],
      cachedList: ChatAttachmentPayload[] | undefined,
      binaryAllowed: boolean
    ): Promise<ChatAttachmentPayload[]> => {
      const resolved: ChatAttachmentPayload[] = [];
      for (let idx = 0; idx < metaList.length; idx += 1) {
        const meta = metaList[idx];
        const candidate =
          (await loadCachedAttachment(meta.id)) ??
          cachedList?.[idx] ??
          payloadFromMetaFallback(meta);
        if (!candidate) continue;
        if (candidate.textContent || binaryAllowed) {
          resolved.push(candidate);
        }
      }
      return resolved;
    };

    const existingChatMessages = data.messages[chatId] ?? [];
    const activeChatMemory = data.chats.find((chat) => chat._id === chatId)?.memory;
    const compactedThrough = activeChatMemory?.compactedThroughCount ?? 0;
    const allMessages = [...existingChatMessages, userMessage];
    const windowStartIndex = computeCacheAlignedWindowStart(
      allMessages.length,
      compactedThrough,
      MAX_CHAT_HISTORY_MESSAGES
    );
    const rawWindow = allMessages.slice(windowStartIndex);

    let binaryTurnsRemaining = MAX_BINARY_ATTACHMENT_TURNS;
    const allowBinaryAt = new Array(rawWindow.length).fill(false);
    for (let i = rawWindow.length - 1; i >= 0; i -= 1) {
      const msg = rawWindow[i];
      if (msg?.role === 'user' && msg.attachments && msg.attachments.length > 0 && binaryTurnsRemaining > 0) {
        allowBinaryAt[i] = true;
        binaryTurnsRemaining -= 1;
      }
    }

    // Build chronological lossless Chat File Vault across ALL turns in this chat (turns 1..N)
    // and score older archived files semantically & ordinally so even without naming a file
    // after 40+ turns it is recalled verbatim.
    const noteSummaryByTitle = new Map<string, string>();
    for (const note of activeChatMemory?.notes ?? []) {
      if (note.kind === 'file' && note.title && note.summary) {
        noteSummaryByTitle.set(note.title.toLowerCase(), note.summary);
      }
    }

    const olderAttachmentRecords: Array<{
      meta: ChatAttachmentMeta;
      msgIndex: number;
      attIndex: number;
      cached?: ChatAttachmentPayload;
    }> = [];
    for (let i = 0; i < allMessages.length; i += 1) {
      const msg = allMessages[i];
      if (msg?.role !== 'user' || !msg.attachments?.length) continue;
      const msgCached = msg._id ? sessionAttachmentsRef.current.get(msg._id) : undefined;
      for (let aIdx = 0; aIdx < msg.attachments.length; aIdx += 1) {
        olderAttachmentRecords.push({
          meta: msg.attachments[aIdx],
          msgIndex: i,
          attIndex: aIdx,
          cached: msgCached?.[aIdx]
        });
      }
    }

    const rehydratedOlderPayloads: ChatAttachmentPayload[] = [];
    if (windowStartIndex > 0 && text) {
      const lowerText = text.toLowerCase();
      const queryTokens = Array.from(
        new Set(
          lowerText
            .split(/[^a-z0-9æøåа-яіїєґ._-]+/iu)
            .map((t) => t.trim())
            .filter((t) => t.length >= 4)
        )
      );
      const asksAboutOlderFile =
        /\b(файл|документ|скрін|скрин|зображен|картинк|фото|pdf|таблиц|чек|догов|попередн|перши|першо|други|трет|file|document|screenshot|image|photo|attachment|attached|chart|table|earlier|first)\b/iu.test(
          lowerText
        );
      const wantsFirst = /\b(first|initial|earliest|перш[ийаеі]|початков)\b/iu.test(lowerText);
      const wantsSecond = /\b(second|други[йае])\b/iu.test(lowerText);

      const olderOutsideWindow = olderAttachmentRecords.filter((rec) => rec.msgIndex < windowStartIndex);
      const seenNames = new Set(attachmentPayloads.map((att) => att.name.toLowerCase()));
      const scoredOlder = olderOutsideWindow.map((rec, orderIdx) => {
        const lowerName = rec.meta.name.toLowerCase();
        const stem = lowerName.replace(/\.[^.]+$/, '');
        let score = 0;
        if (lowerText.includes(lowerName) || (stem.length >= 4 && lowerText.includes(stem))) {
          score += 100;
        }
        const fileNote = (noteSummaryByTitle.get(lowerName) ?? rec.meta.textExcerpt ?? '').toLowerCase();
        for (const tok of queryTokens) {
          if (fileNote.includes(tok)) score += 18;
        }
        if (asksAboutOlderFile) {
          if (wantsFirst && orderIdx === 0) score += 60;
          else if (wantsSecond && orderIdx === 1) score += 60;
          else if (score === 0 && olderOutsideWindow.length <= 3) score += 12;
        }
        return { rec, score, orderIdx };
      });

      scoredOlder.sort((a, b) => b.score - a.score || b.orderIdx - a.orderIdx);
      for (const candidate of scoredOlder) {
        if (rehydratedOlderPayloads.length >= 2) break;
        if (candidate.score <= 0) continue;
        const lowerName = candidate.rec.meta.name.toLowerCase();
        if (seenNames.has(lowerName)) continue;
        const restored =
          (await loadCachedAttachment(candidate.rec.meta.id)) ??
          candidate.rec.cached ??
          payloadFromMetaFallback(candidate.rec.meta);
        if (restored) {
          seenNames.add(lowerName);
          rehydratedOlderPayloads.push(restored);
        }
      }
    }

    const recentVaultEntries = olderAttachmentRecords.slice(-MAX_CHAT_VAULT_FILES);
    const chatFiles: ChatFileVaultPayload[] = [];
    let extraBinaryBudgetChars = 3_600_000;
    for (const rec of recentVaultEntries) {
      const payload =
        (await loadCachedAttachment(rec.meta.id)) ??
        rec.cached ??
        payloadFromMetaFallback(rec.meta);
      const inActiveWindow = rec.msgIndex >= windowStartIndex;
      const inBinaryInlineWindow =
        inActiveWindow && allowBinaryAt[rec.msgIndex - windowStartIndex];
      const noteSummary =
        noteSummaryByTitle.get(rec.meta.name.toLowerCase()) ?? rec.meta.textExcerpt;

      let includeBase64: string | undefined;
      if (!payload?.textContent && payload?.dataBase64) {
        if (inBinaryInlineWindow || payload.dataBase64.length <= 450_000) {
          if (inBinaryInlineWindow || payload.dataBase64.length <= extraBinaryBudgetChars) {
            includeBase64 = payload.dataBase64;
            if (!inBinaryInlineWindow) extraBinaryBudgetChars -= payload.dataBase64.length;
          }
        } else if (rehydratedOlderPayloads.some((p) => p.name === rec.meta.name)) {
          includeBase64 = payload.dataBase64;
        }
      }

      chatFiles.push({
        id: rec.meta.id,
        name: rec.meta.name,
        mimeType: payload?.mimeType ?? rec.meta.mimeType,
        size: payload?.size ?? rec.meta.size,
        createdAt: allMessages[rec.msgIndex]?.createdAt,
        ...(noteSummary ? { summary: noteSummary } : {}),
        inActiveWindow,
        ...(payload?.textContent ? { textContent: payload.textContent } : {}),
        ...(includeBase64 ? { dataBase64: includeBase64 } : {}),
        ...(payload?.geminiRefs ? { geminiRefs: payload.geminiRefs } : {})
      });
    }

    const historyTurns = await Promise.all(
      rawWindow.map(async (message, idx) => {
        let turnAttachments: ChatAttachmentPayload[] | undefined;
        if (message.role === 'user' && message.attachments && message.attachments.length > 0) {
          const cached = message._id ? sessionAttachmentsRef.current.get(message._id) : undefined;
          const hydrated = await hydrateMetaList(message.attachments, cached, allowBinaryAt[idx]);
          if (hydrated.length > 0) turnAttachments = hydrated;
        }
        if (idx === rawWindow.length - 1 && rehydratedOlderPayloads.length > 0) {
          turnAttachments = [...(turnAttachments ?? []), ...rehydratedOlderPayloads].slice(0, 4);
        }
        return {
          role: message.role,
          content: message.content,
          createdAt: message.createdAt,
          ...(message.role === 'assistant' && message.sources && message.sources.length > 0
            ? { sources: message.sources }
            : {}),
          ...(turnAttachments && turnAttachments.length > 0 ? { attachments: turnAttachments } : {})
        };
      })
    );

    const history: ChatTurn[] = compactMessagesSources(historyTurns);
    const overflowMessages =
      windowStartIndex - compactedThrough >= 2
        ? allMessages.slice(compactedThrough, windowStartIndex).slice(-24).map((msg) => ({
            role: msg.role,
            content: msg.content,
            ...(msg.attachments && msg.attachments.length > 0 ? { attachments: msg.attachments } : {})
          }))
        : [];
    const isFirstMessage = (data.messages[chatId]?.length ?? 0) === 0;
    const now = new Date().toISOString();
    const titleSeed = text || attachmentMeta.map((att) => att.name).join(', ');
    const optimisticTitle = titleSeed.slice(0, 36).trim();

    setData((previous) => ({
      ...previous,
      chats: previous.chats.map((chat) =>
        chat._id === chatId
          ? {
              ...chat,
              title: isFirstMessage ? optimisticTitle : chat.title,
              updatedAt: now
            }
          : chat
      ),
      messages: {
        ...previous.messages,
        [chatId]: [...(previous.messages[chatId] ?? []), userMessage]
      },
      quota: { ...quota, remaining: Math.max(0, quota.remaining - 1) },
      activeChatId: { ...previous.activeChatId, [currentLanguage]: chatId }
    }));

    if (isFirstMessage) {
      generateChatTitle(titleSeed, currentLanguage)
        .then((aiTitle) => {
          if (!aiTitle || renamedChatIdsRef.current.has(chatId)) return;
          setData((previous) => ({
            ...previous,
            chats: previous.chats.map((chat) =>
              chat._id === chatId && chat.title === optimisticTitle
                ? { ...chat, title: aiTitle }
                : chat
            )
          }));
          log.info('chat', 'AI generated chat title applied', { chatId, title: aiTitle });
        })
        .catch((err) => {
          log.warn('chat', 'Failed to generate title', { error: String(err) });
        });
    }

    log.info('chat', 'User message sent', {
      chatId,
      chars: text.length,
      turns: history.length,
      remaining: Math.max(0, quota.remaining - 1)
    });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await streamChat({
        messages: history,
        language: currentLanguage,
        memories: data.memories,
        chatMemory: activeChatMemory,
        overflowMessages,
        chatFiles,
        activeChatId: chatId,
        thinkingMode,
        signal: controller.signal,
        onText: setStreamingContent,
        onStatus: (status) => {
          setWaitingStatus((previous) => reduceWaitingState(previous, status));
        },
        onSearch: (tools) => {
          log.info('search', 'AI invoked web/media search tools', { tools });
        },
        onFileRefs: (refs: IssuedFileRefEvent[]) => {
          void saveAttachmentGeminiRefs(refs);
          log.info('memory', 'Cached Gemini File URIs for chat vault', {
            chatId,
            count: refs.length
          });
        },
        onChatMemory: (incomingMemory: ChatContextMemory) => {
          setData((previous) => ({
            ...previous,
            chats: previous.chats.map((chat) =>
              chat._id === chatId
                ? {
                    ...chat,
                    memory: mergeChatMemory(chat.memory, {
                      ...incomingMemory,
                      ...(overflowMessages.length > 0
                        ? { compactedThroughCount: windowStartIndex }
                        : {})
                    })
                  }
                : chat
            )
          }));
          log.info('memory', 'Chat artifact & long-term memory updated', {
            chatId,
            notes: incomingMemory.notes.length,
            hasSummary: Boolean(incomingMemory.rollingSummary)
          });
        },
        onMemory: (event: MemoryToolEvent) => {
          setWaitingStatus((previous) =>
            previous.phase === 'thinking'
              ? reduceWaitingState(previous, { phase: 'memory' })
              : previous
          );
          setData((previous) => {
            const currentFacts = previous.memories[event.scope];
            let nextFacts: string[];
            if (event.action === 'save') {
              if (currentFacts.includes(event.fact)) return previous;
              nextFacts = [...currentFacts, event.fact];
            } else if (event.action === 'update') {
              const index = event.previousFact ? currentFacts.indexOf(event.previousFact) : -1;
              if (index < 0) return previous;
              nextFacts = currentFacts.map((fact, factIndex) =>
                factIndex === index ? event.fact : fact
              );
            } else {
              nextFacts = currentFacts.filter((fact) => fact !== event.fact);
              if (nextFacts.length === currentFacts.length) return previous;
            }

            return {
              ...previous,
              memories: {
                ...previous.memories,
                [event.scope]: nextFacts
              }
            };
          });
          log.info('memory', 'AI updated user memory', {
            action: event.action,
            scope: event.scope,
            chars: event.fact.length
          });
        }
      });

      const assistantMessage = createAssistantMessage(chatId, result.text, result.sources);
      const { reply: cleanReply } = parseAssistantMessage(result.text);
      preloadAssistantAudio(
        cleanReply || result.text,
        user.id,
        currentLanguage,
        currentVoice,
        currentSpeeds
      );
      setData((previous) => ({
        ...previous,
        messages: {
          ...previous.messages,
          [chatId]: compactMessagesSources([...(previous.messages[chatId] ?? []), assistantMessage])
        },
        chats: previous.chats.map((chat) =>
          chat._id === chatId ? { ...chat, updatedAt: new Date().toISOString() } : chat
        )
      }));

      log.info('chat', 'Assistant message saved', {
        chatId,
        chars: result.text.length,
        model: result.model
      });
    } catch (error) {
      if (isUserAbort(error)) {
        log.warn('chat', 'Message request cancelled', { chatId });
      } else {
        haptic.warning();
        log.error('chat', 'Message request failed', { chatId, error: errorText(error) });
        showToast(`Не вдалося отримати відповідь: ${errorText(error)}`, 'warning');
      }

      setData((previous) => ({
        ...previous,
        quota: {
          ...previous.quota,
          remaining: Math.min(previous.quota.limit, previous.quota.remaining + 1)
        }
      }));
    } finally {
      setStreamingContent('');
      setStreamingChatId(null);
      setIsSending(false);
      setWaitingStatus(createInitialWaitingState());
      sendingRef.current = false;
      abortRef.current = null;
    }
  };

  const handleMemoryUpdate = (
    scope: keyof UserMemories,
    action: 'add' | 'delete',
    value: string | number
  ) => {
    if (action === 'add') {
      if (typeof value !== 'string') return;
      const fact = value.trim().slice(0, 200);
      if (!fact) return;
      if (data.memories[scope].includes(fact)) {
        showToast('Цей факт уже збережено', 'info');
        return;
      }
      setData((previous) => ({
        ...previous,
        memories: { ...previous.memories, [scope]: [...previous.memories[scope], fact] }
      }));
      showToast('Факт збережено', 'success');
      log.info('memory', 'Memory fact added', { scope, chars: fact.length });
      return;
    }

    if (typeof value !== 'number' || !data.memories[scope][value]) return;
    setData((previous) => ({
      ...previous,
      memories: {
        ...previous.memories,
        [scope]: previous.memories[scope].filter((_, index) => index !== value)
      }
    }));
    showToast('Факт видалено', 'info');
    log.info('memory', 'Memory fact deleted', { scope, index: value });
  };

  const visibleMessages: Message[] = user ? messages : [];
  const visibleChats: Chat[] = user
    ? currentChats.filter((chat) => (data.messages[chat._id]?.length ?? 0) > 0)
    : [];
  const visibleMemories: UserMemories = user
    ? data.memories
    : { global: [], da: [], en: [] };
  const visibleQuota: Quota = data.quota;

  if (!authChecked) {
    return (
      <div className="flex h-[var(--app-height,100dvh)] items-center justify-center bg-[#f6f5f1] text-[#736d65] dark:bg-[#161513] dark:text-[#8a847c]">
        <div className="flex items-center gap-2">
          <BrandMark animated className="h-4 w-4" />
          <p className="text-[14px] font-medium">FastLearn</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="pt-safe pb-safe flex h-[var(--app-height,100dvh)] flex-col bg-[#f6f5f1] text-[#1c1917] dark:bg-[#161513] dark:text-[#efede8]">
        <Toast toasts={toasts} onDismiss={dismissToast} />
        {showInstallBanner && (
          <PwaInstallBanner
            canPromptInstall={canPromptInstall}
            showIosHint={showIosHint}
            onInstall={() => {
              void handleInstallApp();
            }}
            onDismiss={dismissBanner}
          />
        )}
        <main className="flex flex-1 items-center justify-center px-5 py-4 sm:px-6">
          <section className="w-full max-w-sm" aria-labelledby="login-title">
            <div className="border-l-2 border-amber-500 pl-3.5 sm:pl-4">
              <div className="flex items-center gap-2">
                <BrandMark className="h-4 w-4" />
                <p className="text-[13px] font-semibold tracking-[-0.01em] text-amber-700 dark:text-amber-400">
                  FastLearn
                </p>
              </div>
              <h1 id="login-title" className="mt-2.5 text-[24px] font-medium leading-snug tracking-[-0.02em] sm:mt-3 sm:text-[28px] sm:leading-tight">
                Увійдіть, щоб продовжити практику
              </h1>
              <p className="mt-2.5 text-[14px] leading-relaxed text-[#57534e] dark:text-[#a8a29a] sm:mt-3 sm:leading-6">
                Діалоги, налаштування та пам’ять зберігаються у вашому акаунті
              </p>
            </div>
            <button
              type="button"
              onClick={handleGoogleLogin}
              className="mt-6 flex h-10 w-full items-center justify-center gap-3 rounded-lg border border-black/[0.1] bg-white px-4 text-[14px] font-medium text-[#1c1917] transition-[background-color,transform] duration-150 ease-unslop hover:bg-[#eceae4] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/40 dark:border-white/[0.1] dark:bg-[#1c1a18] dark:text-[#efede8] dark:hover:bg-[#262421] sm:mt-8 sm:h-11 sm:px-5"
            >
              <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" />
                <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" />
              </svg>
              Продовжити через Google
            </button>
            <p className="mt-3 text-center text-[12px] text-[#736d65] dark:text-[#8a847c]">
              Можна вибрати будь-який Google-акаунт
            </p>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="relative flex h-[var(--app-height,100dvh)] w-full flex-col overflow-hidden bg-[#f6f5f1] text-[#1c1917] dark:bg-[#161513] dark:text-[#efede8]">
      <Toast toasts={toasts} onDismiss={dismissToast} />

      <Header
        chatTitle={activeChat?.title ?? ''}
        language={currentLanguage}
        onOpenDrawer={handleOpenDrawer}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onRenameChat={handleRenameChat}
      />

      {showInstallBanner && (
        <PwaInstallBanner
          canPromptInstall={canPromptInstall}
          showIosHint={showIosHint}
          onInstall={() => {
            void handleInstallApp();
          }}
          onDismiss={dismissBanner}
        />
      )}

      <Suspense fallback={null}>
        <BurgerDrawer
          isOpen={isDrawerOpen}
          onClose={() => setIsDrawerOpen(false)}
          user={user}
          isLoggedIn={Boolean(user)}
          onLogin={handleGoogleLogin}
          onLogout={handleLogout}
          currentLanguage={currentLanguage}
          onSelectLanguage={handleSelectLanguage}
          chats={visibleChats}
          activeChatId={activeChatId}
          onSelectChat={handleSelectChat}
          onCreateNewChat={handleCreateNewChat}
          onDeleteChat={handleDeleteChat}
          onOpenSettings={handleOpenSettings}
          quota={visibleQuota}
          activeChatMemory={activeChat?.memory}
          onDeleteChatMemoryNote={handleDeleteChatMemoryNote}
          canInstallApp={canPromptInstall}
          showIosInstallHint={showIosHint}
          onInstallApp={() => {
            void handleInstallApp();
          }}
        />

        <SettingsModal
          isOpen={isSettingsOpen}
          onClose={() => {
            if (playingPhrase === VOICE_PREVIEW_TEXT.da || playingPhrase === VOICE_PREVIEW_TEXT.en) {
              handleStopAudio();
            }
            setIsSettingsOpen(false);
          }}
          user={user}
          isLoggedIn={Boolean(user)}
          onLogin={handleGoogleLogin}
          currentLanguage={currentLanguage}
          onUpdateLanguage={handleSelectLanguage}
          voices={data.voices}
          onUpdateVoice={handleUpdateVoice}
          playbackSpeeds={data.playbackSpeeds}
          onUpdatePlaybackSpeeds={handleUpdatePlaybackSpeeds}
          onPreviewVoice={handlePreviewVoice}
          isPreviewPlaying={
            isPlaying &&
            (playingPhrase === VOICE_PREVIEW_TEXT.da || playingPhrase === VOICE_PREVIEW_TEXT.en)
          }
          onPlayHistoryAudio={(phrase, lang, speed) =>
            handlePlayAudio(phrase, speed, true, lang === 'da', phrase, lang)
          }
          onStopAudio={handleStopAudio}
          isPlaying={isPlaying}
          playingText={playingPhrase}
          playingSpeed={currentSpeed}
          onLogout={handleLogout}
          memories={visibleMemories}
          onMemoryUpdate={handleMemoryUpdate}
        />
      </Suspense>

      <ChatStream
        containerRef={chatStreamRef}
        messages={visibleMessages}
        language={currentLanguage}
        onPlayFull={handlePlayAudio}
        playbackSpeed={playbackSpeed}
        playbackSpeeds={currentSpeeds}
        onPlaybackSpeedChange={handlePlaybackSpeedChange}
        onStopAudio={handleStopAudio}
        streamingContent={activeChatId === streamingChatId ? streamingContent : ''}
        isWaiting={isSending && activeChatId === streamingChatId && !streamingContent.trim()}
        waitingStatus={waitingStatus}
        isPlaying={isPlaying}
        playingText={playingPhrase}
        chatId={activeChatId ?? undefined}
        onTruncateAfter={isSending ? undefined : handleTruncateAfterMessage}
        onShowToast={showToast}
      />

      {selection && (
        <SelectionPopover
          selection={selection}
          language={currentLanguage}
          voice={currentVoice}
          speeds={currentSpeeds}
          userId={user?.id ?? ''}
          onClose={clearSelection}
          onPlayAudio={(speed) =>
            handlePlayAudio(selection.text, speed, true, currentLanguage === 'da', selection.text)
          }
          onStopAudio={handleStopAudio}
          isPlaying={isPlaying}
          playingText={playingPhrase}
          currentSpeed={currentSpeed}
          onShowToast={showToast}
        />
      )}

      <ChatInput
        onSend={handleSendMessage}
        onAbort={handleAbortSending}
        disabled={isSending}
        language={currentLanguage}
        thinkingMode={thinkingMode}
        onChangeThinkingMode={handleThinkingModeChange}
        remainingMessages={visibleQuota.remaining}
        dailyLimit={visibleQuota.limit}
        resetAt={visibleQuota.resetAt}
        isLoggedIn={Boolean(user)}
        onLogin={handleGoogleLogin}
        onShowToast={showToast}
      />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <SelectionProvider>
      <AppContent />
    </SelectionProvider>
  );
};

function installTheme(theme: 'dark' | 'light') {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme !== 'dark');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#161513' : '#f6f5f1');
}

export default App;
