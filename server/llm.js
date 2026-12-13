import {
  ALL_TOOL_DECLARATIONS,
  BASE_PROMPTS,
  DEFAULT_GEMINI_MODELS,
  buildPrimingAcknowledgement,
  buildSystemPrompt,
  getFastModelCandidates,
  getFastThinkingConfig,
  getMaxOutputTokensForThinkingMode,
  getModelRoundTimeoutMs,
  getThinkingConfig,
  lockLatestUserMessage,
  normalizeThinkingMode,
  selectChatModelsForUsage
} from './modelConfig.js';
import {
  MAX_CHAT_HISTORY_MESSAGES,
  appendRecoveredSearchEvidenceToTurns,
  buildChatContextTurns,
  buildStableChatAnchorBlock,
  buildVolatileTurnContext,
  compactActiveContentsToolHistory,
  extractSearchDigest,
  sanitizeChatMemory,
  stripEchoedTimestampPrefix
} from './historyCompactor.js';
import {
  FILE_TOOL_NAMES,
  buildChatFileCatalogBlock,
  executeChatFileTool,
  sanitizeChatFileEntries
} from './fileVault.js';
import { fingerprintApiKey, hashAffinityKey, uploadGeminiFile } from './geminiFiles.js';
import { distillChatTurnMemory } from './memoryDistiller.js';
import {
  getOpenAIProviderTargets,
  runOpenAIChatCompletion,
  runOpenAITextCompletion
} from './openaiCompat.js';
import {
  SEARCH_TOOL_NAMES,
  createTurnSearchBudget,
  executeSearchBatch,
  parseSearchServers,
  prefetchMessageUrls
} from './searchRouter.js';
import dotenv from 'dotenv';
dotenv.config();

export { BASE_PROMPTS, buildSystemPrompt };
export const AI_TOOLS = ALL_TOOL_DECLARATIONS;

export function getSearchConfigFromEnv(env = process.env) {
  return {
    servers: parseSearchServers(env.SEARXNG_URLS),
    apiKey: typeof env.SEARXNG_API_KEY === 'string' ? env.SEARXNG_API_KEY.trim() : ''
  };
}

export function getConfiguredOpenAITargets(env = process.env) {
  return getOpenAIProviderTargets(env);
}

// ==========================================
// 1. SMART KEY ROTATION (NEXT KEY PER REQUEST + COOLDOWN)
// ==========================================
const rawKeyString = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
const parsedKeys = rawKeyString.split(',').map(k => k.trim()).filter(Boolean);

class KeyRotator {
  constructor(keys) {
    this.keyEntries = keys.map(k => ({
      key: k,
      cooldownUntil: 0,
      failures: 0
    }));
    this.requestCounter = 0;
  }

  get totalKeys() {
    return this.keyEntries.length;
  }

  // Returns keys for a new request:
  // Uses sticky session affinity when affinityKey (chatId) is provided so repeated turns hit warm KV cache.
  getKeysForRequest(affinityKey = '') {
    if (this.keyEntries.length === 0) return [];

    const startIndex = affinityKey
      ? hashAffinityKey(affinityKey) % this.keyEntries.length
      : this.requestCounter % this.keyEntries.length;
    if (!affinityKey) {
      this.requestCounter = (this.requestCounter + 1) % 1000000;
    }

    const ordered = [];
    for (let i = 0; i < this.keyEntries.length; i++) {
      const idx = (startIndex + i) % this.keyEntries.length;
      ordered.push(this.keyEntries[idx]);
    }

    const now = Date.now();
    // Prioritize keys not in cooldown, followed by cooling keys ordered by cooldown expiry
    const readyKeys = ordered.filter(e => e.cooldownUntil <= now);
    const coolingKeys = ordered.filter(e => e.cooldownUntil > now).sort((a, b) => a.cooldownUntil - b.cooldownUntil);

    const result = [...readyKeys, ...coolingKeys].map(e => e.key);
    console.log(`[KeyRotator] ${affinityKey ? `Sticky(${affinityKey.slice(0, 8)})` : `RR #${this.requestCounter}`} -> Key #${startIndex + 1} (${result[0]?.slice(0, 6)}...). Ready: ${readyKeys.length}/${this.keyEntries.length}`);
    return result;
  }

  reportSuccess(key) {
    const entry = this.keyEntries.find(e => e.key === key);
    if (entry) {
      entry.failures = 0;
      entry.cooldownUntil = 0;
    }
  }

  reportFailure(key, status = 500) {
    const entry = this.keyEntries.find(e => e.key === key);
    if (!entry) return;

    entry.failures += 1;
    // 429 = Rate limit (45s cooldown)
    // 403 = Auth/permission issue (120s cooldown)
    // 503 = Server overload (15s cooldown)
    let cooldownMs = 20000;
    if (status === 429) cooldownMs = 45000;
    else if (status === 403) cooldownMs = 120000;
    else if (status === 503) cooldownMs = 15000;

    entry.cooldownUntil = Date.now() + cooldownMs;
    console.warn(`[API Key Rotator] Key (${key.slice(0, 6)}...) cooling down for ${cooldownMs / 1000}s due to HTTP ${status}`);
  }
}

export const keyRotator = new KeyRotator(parsedKeys);

// ==========================================
// 2. STREAMING CHAT COMPLETION & ADAPTIVE TOOLS
// ==========================================
export async function streamChatCompletion({
  messages,
  language = 'da',
  timeZone = 'UTC',
  userMemories = null,
  chatMemory = null,
  overflowMessages = [],
  chatFiles = [],
  pastChats = [],
  activeChatId = '',
  thinkingMode = 'auto',
  usedInWindow = 0,
  enableTools = false,
  onToken,
  onDone,
  onError,
  onToolCall,
  onSearch,
  onSources,
  onStatus,
  onChatMemory,
  onFileRefs,
  onMeta
}) {
  const toolsEnabled = Boolean(enableTools && onToolCall);
  const latestUserMsg = messages[messages.length - 1];
  const prevTurnMsg = messages.length > 1 ? messages[messages.length - 2] : null;
  const queryContext = `${prevTurnMsg?.content || ''}\n${latestUserMsg?.content || ''}`;
  const cleanChatMemory = sanitizeChatMemory(chatMemory);
  const cleanChatFiles = sanitizeChatFileEntries(chatFiles);
  const stableChatAnchor = buildStableChatAnchorBlock(cleanChatMemory);
  const chatFilesBlock = buildChatFileCatalogBlock(cleanChatFiles, cleanChatMemory.notes);
  const systemPrompt = buildSystemPrompt(language, userMemories, toolsEnabled, stableChatAnchor, chatFilesBlock);
  const volatileContext = buildVolatileTurnContext(messages, cleanChatMemory, queryContext);
  const searchConfig = getSearchConfigFromEnv();
  const turnBudget = createTurnSearchBudget();

  const resolvedThinkingMode = normalizeThinkingMode(thinkingMode);
  const maxOutputTokens = getMaxOutputTokensForThinkingMode(resolvedThinkingMode);

  const contextTurns = buildChatContextTurns(messages, {
    language,
    timeZone,
    lockLatestMessage: (text, msgLang) =>
      lockLatestUserMessage(text, msgLang, resolvedThinkingMode),
    maxMessages: MAX_CHAT_HISTORY_MESSAGES,
    volatileContext,
    cacheImmutableHistory: true
  });

  // Initial priming + 15-message chronological window + latest message language lock
  const contents = [
    {
      role: 'user',
      parts: [{ text: `[System Instruction: ${systemPrompt}]` }]
    },
    {
      role: 'model',
      parts: [{ text: buildPrimingAcknowledgement(language) }]
    },
    ...contextTurns
  ];

  const hasBinaryAttachments = Array.isArray(messages) && messages.some(
    (msg) =>
      msg?.role === 'user' &&
      Array.isArray(msg.attachments) &&
      msg.attachments.some((att) => Boolean(att?.dataBase64))
  );
  const hasNonImageBinary = Array.isArray(messages) && messages.some(
    (msg) =>
      msg?.role === 'user' &&
      Array.isArray(msg.attachments) &&
      msg.attachments.some(
        (att) => Boolean(att?.dataBase64) && !String(att?.mimeType || '').startsWith('image/')
      )
  );

  // Ordered model candidates selected for this user's current 15-hour message tier.
  const configuredModels = (process.env.GEMINI_MODELS || DEFAULT_GEMINI_MODELS)
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const candidateModels = selectChatModelsForUsage(configuredModels, usedInWindow, {
    hasBinaryAttachments,
    hasNonImageBinary,
    thinkingMode: resolvedThinkingMode
  });

  // Get ordered keys using sticky chat affinity so prompt/context cache stays hot on the same key project.
  const requestKeys = keyRotator.getKeysForRequest(activeChatId);
  const openAiTargets = getOpenAIProviderTargets(process.env);

  let success = false;
  let lastError = null;
  const deadline = Date.now() + 90_000;
  const gatheredSearchResults = [];

  if (toolsEnabled) {
    const latestUserContent = messages[messages.length - 1]?.content ?? '';
    const prefetchedUrls = await prefetchMessageUrls(latestUserContent, turnBudget, {
      servers: searchConfig.servers,
      apiKey: searchConfig.apiKey,
      decisionApiKey: requestKeys[0] || '',
      coordinator: searchConfig.coordinator,
      onSearch,
      onStatus
    });
    if (prefetchedUrls.length > 0) {
      gatheredSearchResults.push(...prefetchedUrls);
    }
  }

  const buildGeminiAttemptContents = (baseTurns, apiKey) => {
    const keyHint = fingerprintApiKey(apiKey);
    if (!keyHint || cleanChatFiles.length === 0) return baseTurns;
    const refsByData = new Map();
    for (const f of cleanChatFiles) {
      const ref = f.geminiRefs?.[keyHint];
      if (ref?.uri && f.dataBase64) {
        refsByData.set(f.dataBase64, { mimeType: ref.mimeType || f.mimeType, fileUri: ref.uri });
      }
    }
    if (refsByData.size === 0) return baseTurns;
    return baseTurns.map((turn) => {
      if (!turn || turn.role !== 'user' || !Array.isArray(turn.parts)) return turn;
      let changed = false;
      const nextParts = turn.parts.map((part) => {
        const b64 = part?.inlineData?.data;
        const fileData = b64 ? refsByData.get(b64) : null;
        if (fileData) {
          changed = true;
          return { fileData };
        }
        return part;
      });
      return changed ? { ...turn, parts: nextParts } : turn;
    });
  };

  if (requestKeys.length > 0) {
    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      if (Date.now() > deadline) break;
      const model = candidateModels[mIdx];
      const isPrimary = (mIdx === 0);

      if (!isPrimary) {
        console.warn(`[Gemini Failover] Trying backup model: ${model}`);
      }
      const thinkingConfig = getThinkingConfig(model, resolvedThinkingMode);

    for (let kIdx = 0; kIdx < requestKeys.length; kIdx++) {
      if (Date.now() > deadline) break;
      const key = requestKeys[kIdx];
      const searchController = new AbortController();
      const searchTimeout = setTimeout(() => searchController.abort(), Math.max(5_000, deadline - Date.now()));

      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const baseWithRecovered = gatheredSearchResults.length > 0
          ? appendRecoveredSearchEvidenceToTurns(contents, gatheredSearchResults)
          : [...contents];
        let usedFileUriOptimization = true;
        let activeContents = buildGeminiAttemptContents(baseWithRecovered, key);
        let finalCleanText = '';
        let totalThoughtsTokens = 0;
        let totalCachedTokens = 0;
        const allSearchResults = [...gatheredSearchResults];
        const issuedFileRefs = [];

        for (let round = 0; round < 5; round++) {
          if (round === 0 && onStatus) {
            onStatus({ phase: 'thinking' });
          }
          const allowToolsThisRound = toolsEnabled && round < 4;
          const payload = {
            contents: activeContents,
            ...(toolsEnabled ? { tools: [{ functionDeclarations: AI_TOOLS }] } : {}),
            ...(toolsEnabled
              ? { toolConfig: { functionCallingConfig: { mode: allowToolsThisRound ? 'AUTO' : 'NONE' } } }
              : {}),
            generationConfig: {
              maxOutputTokens,
              temperature: 0.72,
              ...(thinkingConfig ? { thinkingConfig } : {})
            }
          };

              const roundController = new AbortController();
          const hasMoreModels = mIdx < candidateModels.length - 1;
          const roundTimeoutMs = Math.max(
            3_500,
            Math.min(
              getModelRoundTimeoutMs(model, round, hasMoreModels, hasBinaryAttachments, resolvedThinkingMode),
              deadline - Date.now()
            )
          );
          const roundTimer = setTimeout(() => roundController.abort(), roundTimeoutMs);
          let res;
          try {
            res = await fetch(url, {
              method: 'POST',
              signal: roundController.signal,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
          } finally {
            clearTimeout(roundTimer);
          }

          if (!res.ok && (res.status === 400 || res.status === 403 || res.status === 404) && round === 0 && usedFileUriOptimization && activeContents !== baseWithRecovered) {
            usedFileUriOptimization = false;
            activeContents = [...baseWithRecovered];
            round -= 1;
            continue;
          }

          if (!res.ok) {
            const isModelLevelSpike = res.status === 503 || res.status === 404 || res.status === 400;
            if (!isModelLevelSpike) {
              keyRotator.reportFailure(key, res.status);
            }
            const errJson = await res.json().catch(() => ({}));
            const err = new Error(`Gemini HTTP ${res.status}: ${errJson.error?.message || res.statusText}`);
            err.modelUnavailable = isModelLevelSpike;
            throw err;
          }

          keyRotator.reportSuccess(key);
          const data = await res.json();
          totalThoughtsTokens += Number(data?.usageMetadata?.thoughtsTokenCount) || 0;
          totalCachedTokens += Number(data?.usageMetadata?.cachedContentTokenCount) || 0;
          const parts = data.candidates?.[0]?.content?.parts || [];
          const functionCallParts = parts.filter((p) => p && typeof p === 'object' && p.functionCall);

          if (allowToolsThisRound && functionCallParts.length > 0) {
            const resultsByIndex = new Array(functionCallParts.length);
            const searchEntries = [];
            const fileEntries = [];
            const memoryEntries = [];
            const recalledMediaParts = [];

            for (let i = 0; i < functionCallParts.length; i += 1) {
              const { name, args } = functionCallParts[i].functionCall;
              if (SEARCH_TOOL_NAMES.has(name)) {
                searchEntries.push({ index: i, call: { name, args } });
              } else if (FILE_TOOL_NAMES.has(name)) {
                fileEntries.push({ index: i, name, args });
              } else {
                memoryEntries.push({ index: i, name, args });
              }
            }

            if (searchEntries.length > 0) {
              const tools = searchEntries.map((entry) => entry.call.name);
              const sources = Array.from(
                new Set(
                  searchEntries
                    .filter((entry) => entry.call.name === 'media_search')
                    .flatMap((entry) => String(entry.call.args?.sources || '').split(','))
                    .map((s) => s.trim().toLowerCase())
                    .filter((s) => s && s !== 'all')
                )
              );
              if (onSearch) onSearch({ tools });
              if (onStatus) onStatus({ phase: 'searching', tools, sources, count: tools.length });
              const batchResults = await executeSearchBatch(
                searchEntries.map((entry) => entry.call),
                turnBudget,
                {
                  servers: searchConfig.servers,
                  apiKey: searchConfig.apiKey,
                  decisionApiKey: key,
                  signal: searchController.signal
                }
              );
              for (let j = 0; j < searchEntries.length; j += 1) {
                resultsByIndex[searchEntries[j].index] = batchResults[j];
              }
              allSearchResults.push(...batchResults);
              gatheredSearchResults.push(...batchResults);
            }

            for (const entry of fileEntries) {
              try {
                const outcome = await executeChatFileTool({
                  name: entry.name,
                  args: entry.args,
                  chatFiles: cleanChatFiles,
                  pastChats,
                  chatMemoryNotes: cleanChatMemory.notes,
                  activeChatId,
                  language,
                  geminiApiKey: key,
                  geminiKeys: requestKeys,
                  env: process.env,
                  signal: searchController.signal
                });
                resultsByIndex[entry.index] = outcome.result;
                if (Array.isArray(outcome.recalledMediaParts)) {
                  recalledMediaParts.push(...outcome.recalledMediaParts);
                }
                if (outcome.newFileRef) {
                  issuedFileRefs.push(outcome.newFileRef);
                }
              } catch (toolErr) {
                console.warn('[File Vault Tool Error]', toolErr.message);
                resultsByIndex[entry.index] = {
                  ok: false,
                  error: toolErr instanceof Error ? toolErr.message : String(toolErr)
                };
              }
            }

            for (const entry of memoryEntries) {
              try {
                resultsByIndex[entry.index] = await onToolCall(entry.name, entry.args);
              } catch (toolErr) {
                console.warn('[Tool Execution Error]', toolErr.message);
                resultsByIndex[entry.index] = {
                  error: toolErr instanceof Error ? toolErr.message : String(toolErr)
                };
              }
            }

            if (onStatus) {
              if (searchEntries.length > 0) {
                onStatus({
                  phase: 'analyzing',
                  tools: searchEntries.map((entry) => entry.call.name),
                  count: searchEntries.length
                });
              } else if (fileEntries.length > 0) {
                onStatus({
                  phase: 'analyzing',
                  tools: fileEntries.map((entry) => entry.name),
                  count: fileEntries.length
                });
              } else if (memoryEntries.length > 0) {
                onStatus({ phase: 'memory' });
              }
            }

            const responseParts = functionCallParts.map((part, i) => ({
              functionResponse: {
                name: part.functionCall.name,
                response: { result: resultsByIndex[i] ?? { ok: true } }
              }
            }));

            activeContents = compactActiveContentsToolHistory([
              ...activeContents,
              { role: 'model', parts },
              { role: 'user', parts: [...responseParts, ...recalledMediaParts] }
            ]);
            continue;
          }

          const cleanTextParts = parts
            .filter((p) => p && typeof p === 'object' && !p.thought && typeof p.text === 'string')
            .map((p) => p.text.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim())
            .filter(Boolean);
          if (cleanTextParts.length > 0) {
            finalCleanText = stripEchoedTimestampPrefix(cleanTextParts.join('\n')).trim();
          }
          break;
        }

        clearTimeout(searchTimeout);

          if (finalCleanText) {
          const digest = extractSearchDigest(allSearchResults);
          if (digest.length > 0 && onSources) onSources(digest);
          if (onMeta) {
            onMeta({
              model,
              thinkingMode: resolvedThinkingMode,
              thinkingConfig,
              thoughtsTokens: totalThoughtsTokens,
              cachedTokens: totalCachedTokens,
              stickyKeyHint: fingerprintApiKey(key)
            });
          }
          await streamWords(finalCleanText, onToken);

          const keyHint = fingerprintApiKey(key);
          const uncachedLargeBinaries = cleanChatFiles
            .filter(
              (f) =>
                f.dataBase64 &&
                f.dataBase64.length > 350_000 &&
                !f.geminiRefs?.[keyHint]?.uri
            )
            .slice(-2);

          const [distilled, ...uploadedRefs] = await Promise.all([
            onChatMemory
              ? distillChatTurnMemory({
                  userContent: latestUserMsg?.content || '',
                  attachments: latestUserMsg?.attachments || [],
                  assistantReply: finalCleanText,
                  searchResults: allSearchResults,
                  overflowMessages,
                  existingMemory: cleanChatMemory,
                  geminiKeys: requestKeys,
                  geminiModels: candidateModels,
                  openAiTargets
                }).catch(() => null)
              : Promise.resolve(null),
            ...uncachedLargeBinaries.map(async (f) => {
              const ref = await uploadGeminiFile({
                apiKey: key,
                mimeType: f.mimeType,
                fileName: f.name,
                dataBase64: f.dataBase64
              });
              return ref
                ? {
                    attachmentId: f.id,
                    keyHint: ref.keyHint,
                    uri: ref.uri,
                    mimeType: ref.mimeType,
                    expiresAt: ref.expiresAt
                  }
                : null;
            })
          ]);

          if (distilled && onChatMemory) await onChatMemory(distilled);
          const validFileRefs = [...issuedFileRefs, ...uploadedRefs.filter(Boolean)];
          if (validFileRefs.length > 0 && onFileRefs) await onFileRefs(validFileRefs);

          success = true;
          if (onDone) await onDone();
          break;
        }

      } catch (err) {
        clearTimeout(searchTimeout);
        lastError = err;
        console.warn(`[Gemini API] Model ${model} (Key #${kIdx + 1}/${requestKeys.length}) failed:`, err.message);
        if (err?.modelUnavailable || err?.name === 'AbortError') break;
        // Brief settling delay before trying the next key
        await new Promise(r => setTimeout(r, 500));
      }
    }

      // If primary model succeeded on any key, break out! Backup model is NEVER called.
      if (success) break;
    }
  }

  if (!success && openAiTargets.length > 0 && Date.now() < deadline) {
    console.warn('[AI Failover] Trying OpenAI-compatible fallback providers...');
    const fallbackTurns = gatheredSearchResults.length > 0
      ? appendRecoveredSearchEvidenceToTurns(contextTurns, gatheredSearchResults)
      : contextTurns;
    const fallbackResult = await runOpenAIChatCompletion({
      targets: openAiTargets,
      systemPrompt,
      contextTurns: fallbackTurns,
      toolDeclarations: AI_TOOLS,
      enableTools: toolsEnabled,
      thinkingMode: resolvedThinkingMode,
      activeChatId,
      searchConfig,
      turnBudget,
      priorSearchResults: gatheredSearchResults,
      decisionApiKey: requestKeys[0] || '',
      deadline,
      onMemoryTool: onToolCall,
      onFileTool: (name, args) =>
        executeChatFileTool({
          name,
          args,
          chatFiles: cleanChatFiles,
          pastChats,
          chatMemoryNotes: cleanChatMemory.notes,
          activeChatId,
          language,
          geminiKeys: requestKeys,
          env: process.env
        }),
      onSearch,
      onSources,
      onStatus
    });
    if (fallbackResult.ok) {
      const cleanFallback = stripEchoedTimestampPrefix(fallbackResult.text).trim() || fallbackResult.text;
      if (onMeta) {
        onMeta({
          model: fallbackResult.model,
          thinkingMode: resolvedThinkingMode,
          cachedTokens: fallbackResult.cachedTokens || 0
        });
      }
      await streamWords(cleanFallback, onToken);
      if (onChatMemory) {
        const distilled = await distillChatTurnMemory({
          userContent: latestUserMsg?.content || '',
          attachments: latestUserMsg?.attachments || [],
          assistantReply: cleanFallback,
          searchResults: gatheredSearchResults,
          overflowMessages,
          existingMemory: cleanChatMemory,
          geminiKeys: requestKeys,
          geminiModels: candidateModels,
          openAiTargets
        }).catch(() => null);
        if (distilled) await onChatMemory(distilled);
      }
      success = true;
      if (onDone) await onDone();
    } else if (fallbackResult.error) {
      lastError = new Error(fallbackResult.error);
    }
  }

  if (!success) {
    if (onError) onError(lastError || new Error('All AI models/keys are currently limited. Please retry in a few moments.'));
  }
}

// Micro-delay word streamer for natural chat feeling
async function streamWords(text, onToken) {
  const words = text.match(/\S+\s*/g) ?? [text];
  for (let i = 0; i < words.length; i += 2) {
    const chunk = words.slice(i, i + 2).join('');
    onToken(chunk);
    await new Promise((r) => setTimeout(r, 6));
  }
}

// Generate concise, contextual chat title using Gemini or configured OpenAI-compatible providers
export async function generateChatTitle({ message, language = 'da' }) {
  const cleanMsg = typeof message === 'string' ? message.trim().slice(0, 300) : '';
  if (!cleanMsg) return language === 'da' ? 'Ny samtale' : 'New conversation';

  const prompt = language === 'da'
    ? `Giv en meget kort og præcis overskrift (2-5 ord, maks 35 tegn) til en samtale, der starter med: "${cleanMsg}". Svar KUN med selve overskriften uden citationstegn, punktum eller forklaringer.`
    : `Generate a very short, concise title (2-5 words, max 35 characters) for a conversation that starts with: "${cleanMsg}". Respond ONLY with the title itself, without quotes, periods, or explanations.`;

  const candidateModels = getFastModelCandidates(
    (process.env.GEMINI_MODELS || DEFAULT_GEMINI_MODELS)
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
    4
  );

  const requestKeys = keyRotator.getKeysForRequest();

  for (const model of candidateModels) {
    const thinkingConfig = getFastThinkingConfig(model);
    for (const key of requestKeys) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4_500);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              maxOutputTokens: 120,
              temperature: 0.3,
              ...(thinkingConfig ? { thinkingConfig } : {})
            }
          })
        });
        clearTimeout(timeout);
        if (!res.ok) {
          if (res.status === 503 || res.status === 404 || res.status === 400) break;
          continue;
        }
        const data = await res.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const rawText = parts
          .filter((p) => p && typeof p === 'object' && !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join(' ')
          .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
          .trim();
        if (rawText) {
          const title = rawText
            .replace(/["'\n\r#*_]/g, '')
            .trim()
            .slice(0, 45);
          if (title) return title;
        }
      } catch {
        // try next key/model
      }
    }
  }

  const openAiTargets = getOpenAIProviderTargets(process.env);
  if (openAiTargets.length > 0) {
    const openAiTitle = await runOpenAITextCompletion({
      targets: openAiTargets,
      prompt,
      maxTokens: 60,
      temperature: 0.3,
      timeoutMs: 4_500
    });
    if (openAiTitle.ok && openAiTitle.text) {
      const title = openAiTitle.text.replace(/["'\n\r#*_]/g, '').trim().slice(0, 45);
      if (title) return title;
    }
  }

  const fallback = cleanMsg.slice(0, 35).trim();
  return fallback.charAt(0).toUpperCase() + fallback.slice(1);
}
