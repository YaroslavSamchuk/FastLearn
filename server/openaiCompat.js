// language: JavaScript, file: server/openaiCompat.js, target: Node.js & Cloudflare Workers

import {
  buildRecoveredSearchContext,
  compactEarlierRoundToolResult,
  extractSearchDigest
} from './historyCompactor.js';
import { FILE_TOOL_NAMES } from './fileVault.js';
import { selectStickyKeyOrder } from './geminiFiles.js';
import { MAX_CHAT_THINKING_TOKENS, normalizeThinkingMode } from './modelConfig.js';
import { SEARCH_TOOL_NAMES, executeSearchBatch } from './searchRouter.js';

export const DEFAULT_GROQ_MODELS = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant'
];

export const DEFAULT_CEREBRAS_MODELS = [
  'qwen-3.8-27b',
  'gpt-oss-120b',
  'llama-3.1-8b'
];

export const DEFAULT_OPENROUTER_MODELS = [
  'nvidia/nemotron-3.5-lightning:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'baidu/ernie-5.5-flash-preview:free'
];

export const DEFAULT_NVIDIA_MODELS = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'deepseek-ai/deepseek-v4.1-flash',
  'nvidia/nemotron-3-ultra-550b-a55b'
];

export const DEFAULT_MISTRAL_MODELS = [
  'mistral-small-latest',
  'mistral-medium-latest'
];

export const DEFAULT_CLOUDFLARE_AI_MODELS = [
  '@cf/qwen/qwen3.8-27b',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/qwen/qwen3-30b-a3b-fp8',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/openai/gpt-oss-120b'
];

export function getOpenAIReasoningParams(providerId, model, mode = 'chat', thinkingMode = 'auto') {
  const normalizedProvider = String(providerId || '').toLowerCase();
  const normalizedModel = String(model || '').toLowerCase();
  const level = normalizeThinkingMode(thinkingMode);

  if (normalizedProvider === 'openrouter') {
    if (mode === 'fast' || level === 'minimal') {
      return { reasoning: { max_tokens: 0, exclude: true } };
    }
    return {
      reasoning: {
        max_tokens: level === 'high' ? 8192 : MAX_CHAT_THINKING_TOKENS,
        exclude: true
      }
    };
  }

  if (
    (normalizedProvider === 'groq' || normalizedProvider === 'cerebras') &&
    (normalizedModel.includes('gpt-oss') || normalizedModel.includes('qwen3'))
  ) {
    if (mode === 'fast' || level === 'minimal') return { reasoning_effort: 'low' };
    return { reasoning_effort: level === 'high' ? 'high' : 'medium' };
  }

  return {};
}

function parseCommaList(value) {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function rotateList(items) {
  if (items.length < 2) return items.slice();
  const start = Math.floor(Math.random() * items.length);
  return [...items.slice(start), ...items.slice(0, start)];
}

export function getOpenAIProviderTargets(env = {}) {
  const source = env || {};
  const specs = [
    {
      id: 'groq',
      label: 'Groq',
      keys: parseCommaList(source.GROQ_API_KEYS || source.GROQ_API_KEY),
      models: parseCommaList(source.GROQ_MODELS),
      defaultModels: DEFAULT_GROQ_MODELS,
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      extraHeaders: {}
    },
    {
      id: 'cerebras',
      label: 'Cerebras',
      keys: parseCommaList(source.CEREBRAS_API_KEYS || source.CEREBRAS_API_KEY),
      models: parseCommaList(source.CEREBRAS_MODELS),
      defaultModels: DEFAULT_CEREBRAS_MODELS,
      endpoint: 'https://api.cerebras.ai/v1/chat/completions',
      extraHeaders: {}
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      keys: parseCommaList(source.OPENROUTER_API_KEYS || source.OPENROUTER_API_KEY),
      models: parseCommaList(source.OPENROUTER_MODELS),
      defaultModels: DEFAULT_OPENROUTER_MODELS,
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      extraHeaders: {
        'HTTP-Referer': typeof source.APP_ORIGIN === 'string' && source.APP_ORIGIN.trim()
          ? source.APP_ORIGIN.trim()
          : 'https://fastlearn.pages.dev',
        'X-Title': 'FastLearn'
      }
    },
    {
      id: 'nvidia',
      label: 'NVIDIA NIM',
      keys: parseCommaList(source.NVIDIA_API_KEYS || source.NVIDIA_API_KEY),
      models: parseCommaList(source.NVIDIA_MODELS),
      defaultModels: DEFAULT_NVIDIA_MODELS,
      endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
      extraHeaders: {}
    },
    {
      id: 'mistral',
      label: 'Mistral',
      keys: parseCommaList(source.MISTRAL_API_KEYS || source.MISTRAL_API_KEY),
      models: parseCommaList(source.MISTRAL_MODELS),
      defaultModels: DEFAULT_MISTRAL_MODELS,
      endpoint: 'https://api.mistral.ai/v1/chat/completions',
      extraHeaders: {}
    }
  ];

  const cfAccountId = typeof source.CLOUDFLARE_ACCOUNT_ID === 'string' ? source.CLOUDFLARE_ACCOUNT_ID.trim() : '';
  const cfKeys = parseCommaList(source.CLOUDFLARE_API_KEYS || source.CLOUDFLARE_API_KEY);
  if (cfAccountId && cfKeys.length > 0) {
    specs.push({
      id: 'cloudflare',
      label: 'Cloudflare Workers AI',
      keys: cfKeys,
      models: parseCommaList(source.CLOUDFLARE_AI_MODELS),
      defaultModels: DEFAULT_CLOUDFLARE_AI_MODELS,
      endpoint: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/ai/v1/chat/completions`,
      extraHeaders: {}
    });
  }

  const customUrl = typeof source.OPENAI_COMPAT_BASE_URL === 'string'
    ? source.OPENAI_COMPAT_BASE_URL.trim().replace(/\/+$/, '')
    : '';
  const customKeys = parseCommaList(source.OPENAI_COMPAT_API_KEYS || source.OPENAI_COMPAT_API_KEY);
  const customModels = parseCommaList(source.OPENAI_COMPAT_MODELS);
  if (customUrl && customKeys.length > 0 && customModels.length > 0) {
    specs.push({
      id: 'custom',
      label: 'OpenAI-Compatible',
      keys: customKeys,
      models: customModels,
      defaultModels: customModels,
      endpoint: customUrl.endsWith('/chat/completions') ? customUrl : `${customUrl}/chat/completions`,
      extraHeaders: {}
    });
  }

  return specs
    .filter((spec) => spec.keys.length > 0)
    .map((spec) => ({
      id: spec.id,
      label: spec.label,
      endpoint: spec.endpoint,
      keys: spec.keys,
      models: spec.models.length > 0 ? spec.models : [...spec.defaultModels],
      extraHeaders: spec.extraHeaders
    }));
}

function convertSchemaNode(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => convertSchemaNode(item));

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toLowerCase();
    } else if (key === 'properties' && value && typeof value === 'object') {
      const convertedProps = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        convertedProps[propName] = convertSchemaNode(propSchema);
      }
      out.properties = convertedProps;
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = convertSchemaNode(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function convertGeminiToolsToOpenAI(declarations) {
  if (!Array.isArray(declarations)) return [];
  return declarations
    .filter((tool) => tool && typeof tool.name === 'string')
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: convertSchemaNode(tool.parameters || { type: 'object', properties: {} })
      }
    }));
}

export function buildOpenAIMessages(systemPrompt, contextTurns) {
  const messages = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  for (const turn of Array.isArray(contextTurns) ? contextTurns : []) {
    if (!turn || typeof turn !== 'object') continue;
    const role = turn.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(turn.parts) ? turn.parts : [];
    const textParts = [];
    const imageParts = [];

    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text.trim()) {
        textParts.push(part.text.trim());
      } else if (
        role === 'user' &&
        part.inlineData &&
        typeof part.inlineData === 'object' &&
        typeof part.inlineData.data === 'string' &&
        part.inlineData.data
      ) {
        const mimeType = typeof part.inlineData.mimeType === 'string' ? part.inlineData.mimeType : '';
        if (mimeType.startsWith('image/')) {
          imageParts.push({
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${part.inlineData.data}` }
          });
        } else if (mimeType) {
          textParts.push(`[Attached binary file: ${mimeType}]`);
        }
      }
    }

    const joinedText = textParts.join('\n').trim();
    if (role === 'user' && imageParts.length > 0) {
      messages.push({
        role,
        content: [
          ...(joinedText ? [{ type: 'text', text: joinedText }] : []),
          ...imageParts
        ]
      });
    } else if (joinedText) {
      messages.push({ role, content: joinedText });
    }
  }
  return messages;
}

export function stripThinkingTags(rawText) {
  if (typeof rawText !== 'string') return '';
  return rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .trim();
}

function safeParseToolArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Upstream timeout')), timeoutMs);
  const forwardAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    forwardAbort();
  } else {
    parentSignal?.addEventListener('abort', forwardAbort, { once: true });
  }

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', forwardAbort);
  }
}

async function readOpenAIErrorMessage(response) {
  try {
    const text = (await response.text()).trim();
    if (!text) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text);
      return parsed?.error?.message || parsed?.message || text.slice(0, 220);
    } catch {
      return text.slice(0, 220);
    }
  } catch {
    return `HTTP ${response.status}`;
  }
}

function compactEarlierOpenAIToolMessages(messages, keepLatestGroups = 2) {
  let keptToolGroups = 0;
  let inToolGroup = false;
  const compacted = messages.slice();

  for (let i = compacted.length - 1; i >= 0; i -= 1) {
    const msg = compacted[i];
    if (msg?.role === 'tool') {
      if (!inToolGroup) {
        inToolGroup = true;
        keptToolGroups += 1;
      }
      if (keptToolGroups <= keepLatestGroups) {
        continue;
      }
      try {
        const parsed = JSON.parse(msg.content);
        const resultObj = parsed?.result ?? parsed;
        const compactObj = compactEarlierRoundToolResult(resultObj);
        compacted[i] = {
          ...msg,
          content: JSON.stringify(parsed?.result ? { result: compactObj } : compactObj)
        };
      } catch {
        // leave non-JSON tool payload untouched
      }
      continue;
    }

    inToolGroup = false;
  }

  return compacted;
}

export async function runOpenAIChatCompletion({
  targets,
  systemPrompt,
  contextTurns,
  toolDeclarations = [],
  enableTools = true,
  thinkingMode = 'auto',
  activeChatId = '',
  searchConfig = {},
  turnBudget,
  priorSearchResults = [],
  decisionApiKey = '',
  deadline = Date.now() + 75_000,
  signal,
  fetchImpl = fetch,
  onMemoryTool,
  onFileTool,
  onSearch,
  onSources,
  onStatus,
  onLog
}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, error: 'No OpenAI-compatible providers configured' };
  }

  const toolsEnabled = Boolean(enableTools && Array.isArray(toolDeclarations) && toolDeclarations.length > 0);
  const openAITools = toolsEnabled ? convertGeminiToolsToOpenAI(toolDeclarations) : [];
  const baseMessages = buildOpenAIMessages(systemPrompt, contextTurns);
  let lastError = 'No OpenAI-compatible model responded';
  const priorList = Array.isArray(priorSearchResults) ? priorSearchResults : [];
  const gatheredSearchResults = [...priorList];

  for (const target of targets) {
    const keys = activeChatId
      ? selectStickyKeyOrder(target.keys || [], activeChatId)
      : rotateList(target.keys || []);
    if (keys.length === 0) continue;

    for (const model of target.models || []) {
      for (let kIdx = 0; kIdx < keys.length; kIdx += 1) {
        if (Date.now() > deadline || signal?.aborted) {
          return { ok: false, error: lastError };
        }

        const key = keys[kIdx];
        const started = Date.now();
        let activeMessages = [...baseMessages];
        const newOpenAiSearchResults = gatheredSearchResults.slice(priorList.length);
        if (newOpenAiSearchResults.length > 0) {
          const recovered = buildRecoveredSearchContext(newOpenAiSearchResults);
          if (recovered && activeMessages.length > 0) {
            const lastIdx = activeMessages.length - 1;
            activeMessages[lastIdx] = {
              ...activeMessages[lastIdx],
              content: `${activeMessages[lastIdx].content}\n\n${recovered}`
            };
          }
        }
        const allSearchResults = [...gatheredSearchResults];
        let totalCachedTokens = 0;
        let modelUnavailable = false;

        try {
          for (let round = 0; round < 5; round += 1) {
            if (round === 0 && onStatus) onStatus({ phase: 'thinking' });
            const allowToolsThisRound = toolsEnabled && round < 4;
            const timeoutMs = Math.max(
              3_500,
              Math.min(round === 0 ? 24_000 : 35_000, deadline - Date.now())
            );

            const body = {
              model,
              messages: activeMessages,
              temperature: 0.72,
              max_tokens: normalizeThinkingMode(thinkingMode) === 'high' ? 8192 : 4096,
              ...getOpenAIReasoningParams(target.id, model, 'chat', thinkingMode),
              ...(target.id === 'groq' && activeChatId ? { prompt_cache_key: activeChatId } : {}),
              ...(toolsEnabled
                ? {
                    tools: openAITools,
                    tool_choice: allowToolsThisRound ? 'auto' : 'none'
                  }
                : {})
            };

            const res = await fetchWithTimeout(
              fetchImpl,
              target.endpoint,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${key}`,
                  ...(target.extraHeaders || {})
                },
                body: JSON.stringify(body)
              },
              timeoutMs,
              signal
            );

            if (!res.ok) {
              const errMsg = await readOpenAIErrorMessage(res);
              lastError = `${target.label} (${model}) HTTP ${res.status}: ${errMsg}`;
              modelUnavailable = res.status === 400 || res.status === 404 || res.status === 422 || res.status === 503;
              onLog?.('openai_error', {
                provider: target.id,
                model,
                status: res.status,
                ms: Date.now() - started,
                error: errMsg
              });
              break;
            }

            const data = await res.json();
            totalCachedTokens +=
              Number(data?.usage?.prompt_tokens_details?.cached_tokens ?? data?.usage?.prompt_cache_hit_tokens) || 0;
            const message = data?.choices?.[0]?.message;
            const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];

            if (allowToolsThisRound && toolCalls.length > 0) {
              const resultsByIndex = new Array(toolCalls.length);
              const searchEntries = [];
              const fileEntries = [];
              const memoryEntries = [];
              const recalledImageParts = [];

              for (let i = 0; i < toolCalls.length; i += 1) {
                const call = toolCalls[i];
                const fnName = call?.function?.name;
                if (typeof fnName !== 'string' || !fnName) {
                  resultsByIndex[i] = { error: 'Invalid tool call name' };
                  continue;
                }
                const args = safeParseToolArguments(call.function.arguments);
                if (SEARCH_TOOL_NAMES.has(fnName)) {
                  searchEntries.push({ index: i, call: { name: fnName, args } });
                } else if (FILE_TOOL_NAMES.has(fnName)) {
                  fileEntries.push({ index: i, name: fnName, args });
                } else {
                  memoryEntries.push({ index: i, name: fnName, args });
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
                onSearch?.({ tools });
                onStatus?.({ phase: 'searching', tools, sources, count: tools.length });

                const batchResults = await executeSearchBatch(
                  searchEntries.map((entry) => entry.call),
                  turnBudget,
                  {
                    servers: searchConfig.servers,
                    apiKey: searchConfig.apiKey,
                    decisionApiKey,
                    coordinator: searchConfig.coordinator,
                    signal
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
                  const outcome = onFileTool
                    ? await onFileTool(entry.name, entry.args)
                    : { result: { ok: false, error: 'File vault tool unavailable' } };
                  resultsByIndex[entry.index] = outcome?.result ?? { ok: false };
                  if (Array.isArray(outcome?.recalledMediaParts)) {
                    for (const part of outcome.recalledMediaParts) {
                      const mime = part?.inlineData?.mimeType || '';
                      const b64 = part?.inlineData?.data || '';
                      if (mime.startsWith('image/') && b64) {
                        recalledImageParts.push({
                          type: 'image_url',
                          image_url: { url: `data:${mime};base64,${b64}` }
                        });
                      }
                    }
                  }
                } catch (err) {
                  resultsByIndex[entry.index] = {
                    error: err instanceof Error ? err.message : String(err)
                  };
                }
              }

              for (const entry of memoryEntries) {
                try {
                  resultsByIndex[entry.index] = onMemoryTool
                    ? await onMemoryTool(entry.name, entry.args)
                    : { ok: false, error: 'Memory tool unavailable' };
                } catch (err) {
                  resultsByIndex[entry.index] = {
                    error: err instanceof Error ? err.message : String(err)
                  };
                }
              }

              if (searchEntries.length > 0) {
                onStatus?.({
                  phase: 'analyzing',
                  tools: searchEntries.map((entry) => entry.call.name),
                  count: searchEntries.length
                });
              } else if (fileEntries.length > 0) {
                onStatus?.({ phase: 'analyzing', tools: fileEntries.map((e) => e.name), count: fileEntries.length });
              } else if (memoryEntries.length > 0) {
                onStatus?.({ phase: 'memory' });
              }

              const toolMessages = toolCalls.map((call, idx) => ({
                role: 'tool',
                tool_call_id: call?.id || `call_${round}_${idx}`,
                content: JSON.stringify({ result: resultsByIndex[idx] ?? { ok: true } })
              }));

              const nextMessages = [
                ...activeMessages,
                {
                  role: 'assistant',
                  content: typeof message?.content === 'string' ? message.content : '',
                  tool_calls: toolCalls
                },
                ...toolMessages,
                ...(recalledImageParts.length > 0
                  ? [
                      {
                        role: 'user',
                        content: [
                          { type: 'text', text: '[Recalled original attached image — inspect accurately:]' },
                          ...recalledImageParts
                        ]
                      }
                    ]
                  : [])
              ];

              activeMessages = compactEarlierOpenAIToolMessages(nextMessages);
              continue;
            }

            const text = stripThinkingTags(typeof message?.content === 'string' ? message.content : '');
            if (!text) {
              lastError = `${target.label} (${model}) returned an empty reply`;
              break;
            }

            const digest = extractSearchDigest(allSearchResults);
            if (digest.length > 0) onSources?.(digest);
            const resolvedModel = `${target.id}:${model}`;
            onLog?.('openai_ok', {
              provider: target.id,
              model,
              ms: Date.now() - started,
              chars: text.length,
              cachedTokens: totalCachedTokens
            });
            return { ok: true, text, model: resolvedModel, cachedTokens: totalCachedTokens };
          }

          if (modelUnavailable) break;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error instanceof Error ? error.message : String(error);
          const isTimeout = error instanceof Error && (error.name === 'AbortError' || /timeout/i.test(error.message));
          onLog?.('openai_exception', {
            provider: target.id,
            model,
            ms: Date.now() - started,
            error: lastError
          });
          if (isTimeout) break;
        }
      }
    }
  }

  return { ok: false, error: lastError };
}

export async function runOpenAITextCompletion({
  targets,
  prompt,
  maxTokens = 140,
  temperature = 0.2,
  timeoutMs = 4_500,
  fetchImpl = fetch,
  signal
}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, text: '', failures: [] };
  }

  const failures = [];

  for (const target of targets) {
    const keys = rotateList(target.keys || []);
    if (keys.length === 0) continue;

    for (const model of (target.models || []).slice(0, 3)) {
      for (const key of keys) {
        try {
          const res = await fetchWithTimeout(
            fetchImpl,
            target.endpoint,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
                ...(target.extraHeaders || {})
              },
              body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: prompt }],
                max_tokens: maxTokens,
                temperature,
                ...getOpenAIReasoningParams(target.id, model, 'fast')
              })
            },
            timeoutMs,
            signal
          );

          if (!res.ok) {
            failures.push(`${target.label} (${model}) returned HTTP ${res.status}`);
            if (res.status === 400 || res.status === 404 || res.status === 503) break;
            continue;
          }

          const data = await res.json();
          const text = stripThinkingTags(data?.choices?.[0]?.message?.content || '');
          if (text) {
            return { ok: true, text, model: `${target.id}:${model}`, failures };
          }
          failures.push(`${target.label} (${model}) returned an empty response`);
        } catch (error) {
          const reason = error instanceof Error && error.name === 'AbortError'
            ? 'request timed out'
            : 'network request failed';
          failures.push(`${target.label} (${model}) ${reason}`);
          break;
        }
      }
    }
  }

  return { ok: false, text: '', failures };
}
