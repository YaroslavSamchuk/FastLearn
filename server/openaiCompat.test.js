import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_TOOL_DECLARATIONS } from './modelConfig.js';
import { createTurnSearchBudget } from './searchRouter.js';
import {
  buildOpenAIMessages,
  convertGeminiToolsToOpenAI,
  getOpenAIProviderTargets,
  getOpenAIReasoningParams,
  runOpenAIChatCompletion,
  runOpenAITextCompletion,
  stripThinkingTags
} from './openaiCompat.js';

test('collects configured OpenAI-compatible provider targets without exposing unconfigured ones', () => {
  const targets = getOpenAIProviderTargets({
    GROQ_API_KEYS: 'gsk_1, gsk_2',
    OPENROUTER_API_KEYS: 'or_1',
    OPENROUTER_MODELS: 'nvidia/nemotron-3.5-lightning:free, baidu/ernie-5.5-flash-preview:free',
    CLOUDFLARE_ACCOUNT_ID: 'acc_123',
    CLOUDFLARE_API_KEYS: 'cf_tok'
  });

  assert.deepEqual(
    targets.map((t) => t.id),
    ['groq', 'openrouter', 'cloudflare']
  );
  assert.equal(targets[0].keys.length, 2);
  assert.equal(targets[0].models.includes('openai/gpt-oss-120b'), true);
  assert.deepEqual(targets[1].models, [
    'nvidia/nemotron-3.5-lightning:free',
    'baidu/ernie-5.5-flash-preview:free'
  ]);
  assert.match(targets[2].endpoint, /acc_123\/ai\/v1\/chat\/completions$/);
});

test('converts Gemini tool declarations into valid lowercase JSON schema OpenAI tools', () => {
  const tools = convertGeminiToolsToOpenAI(ALL_TOOL_DECLARATIONS);
  assert.equal(tools.length, ALL_TOOL_DECLARATIONS.length);
  const webTool = tools.find((t) => t.function.name === 'web_search');
  assert.equal(webTool.type, 'function');
  assert.equal(webTool.function.parameters.type, 'object');
  assert.equal(webTool.function.parameters.properties.limit.type, 'integer');
  assert.equal(webTool.function.parameters.properties.query.type, 'string');
});

test('strips <think> and <thought> blocks and converts chat history turns', () => {
  assert.equal(stripThinkingTags('<think>internal steps</think>\nGodt gået!'), 'Godt gået!');
  assert.equal(stripThinkingTags('<thought>reasoning</thought>Hej!'), 'Hej!');

  const msgs = buildOpenAIMessages('System coach', [
    { role: 'user', parts: [{ text: 'Hej' }] },
    { role: 'model', parts: [{ text: 'Hej! Hvordan går det?' }] }
  ]);
  assert.deepEqual(msgs, [
    { role: 'system', content: 'System coach' },
    { role: 'user', content: 'Hej' },
    { role: 'assistant', content: 'Hej! Hvordan går det?' }
  ]);
});

test('executes multi-round tool calls and falls back across models in runOpenAIChatCompletion', async () => {
  const requests = [];
  let memoryCalled = null;

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);

    if (body.model === 'bad-model') {
      return new Response(JSON.stringify({ error: { message: 'Model overloaded' } }), { status: 503 });
    }

    if (requests.length === 2) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'save_memory',
                      arguments: JSON.stringify({ fact: 'Вчить данську мову', scope: 'da' })
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '<think>checked grammar</think>Det er rigtigt!'
            }
          }
        ]
      }),
      { status: 200 }
    );
  };

  const result = await runOpenAIChatCompletion({
    targets: [
      {
        id: 'groq',
        label: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        keys: ['k1', 'k2'],
        models: ['bad-model', 'openai/gpt-oss-120b'],
        extraHeaders: {}
      }
    ],
    systemPrompt: 'Coach',
    contextTurns: [{ role: 'user', parts: [{ text: 'Jeg lærer dansk' }] }],
    toolDeclarations: ALL_TOOL_DECLARATIONS,
    enableTools: true,
    turnBudget: createTurnSearchBudget(),
    fetchImpl: mockFetch,
    onMemoryTool: async (name, args) => {
      memoryCalled = { name, args };
      return { ok: true };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.model, 'groq:openai/gpt-oss-120b');
  assert.equal(result.text, 'Det er rigtigt!');
  assert.deepEqual(memoryCalled, {
    name: 'save_memory',
    args: { fact: 'Вчить данську мову', scope: 'da' }
  });
  // bad-model returned 503 so it skipped key #2 and immediately moved to gpt-oss-120b
  assert.equal(requests.length, 3);
  assert.equal(requests[0].model, 'bad-model');
  assert.equal(requests[1].model, 'openai/gpt-oss-120b');
  assert.equal(requests[2].messages.at(-1).role, 'tool');
});

test('runOpenAITextCompletion returns clean translated output', async () => {
  const result = await runOpenAITextCompletion({
    targets: [
      {
        id: 'groq',
        label: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        keys: ['k1'],
        models: ['openai/gpt-oss-20b'],
        extraHeaders: {}
      }
    ],
    prompt: 'Translate to Ukrainian: Hej',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<think>ok</think>Привіт' } }]
        }),
        { status: 200 }
      )
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Привіт');
  assert.equal(result.model, 'groq:openai/gpt-oss-20b');
});

test('applies tiered reasoning token caps on OpenRouter and effort levels on Groq/Cerebras chat reasoning models', () => {
  assert.deepEqual(getOpenAIReasoningParams('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'chat'), {
    reasoning: { max_tokens: 3000, exclude: true }
  });
  assert.deepEqual(getOpenAIReasoningParams('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'chat', 'medium'), {
    reasoning: { max_tokens: 4000, exclude: true }
  });
  assert.deepEqual(getOpenAIReasoningParams('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'chat', 'minimal'), {
    reasoning: { max_tokens: 1000, exclude: true }
  });
  assert.deepEqual(getOpenAIReasoningParams('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'fast'), {
    reasoning: { max_tokens: 0, exclude: true }
  });
  assert.deepEqual(getOpenAIReasoningParams('groq', 'qwen/qwen3.8-27b', 'chat'), {
    reasoning_effort: 'medium'
  });
  assert.deepEqual(getOpenAIReasoningParams('groq', 'qwen/qwen3.8-27b', 'fast'), {
    reasoning_effort: 'low'
  });
  assert.deepEqual(getOpenAIReasoningParams('groq', 'qwen/qwen3.8-27b', 'chat', 'minimal'), {
    reasoning_effort: 'low'
  });
  assert.deepEqual(getOpenAIReasoningParams('groq', 'qwen/qwen3.8-27b', 'chat', 'high'), {
    reasoning_effort: 'high'
  });
  assert.deepEqual(getOpenAIReasoningParams('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'chat', 'high'), {
    reasoning: { max_tokens: 8000, exclude: true }
  });
  assert.deepEqual(getOpenAIReasoningParams('groq', 'llama-3.3-70b-versatile', 'chat'), {});
});

test('buildOpenAIMessages preserves image inlineData as OpenAI image_url parts', () => {
  const messages = buildOpenAIMessages('System', [
    {
      role: 'user',
      parts: [
        { text: 'Check this screenshot' },
        { inlineData: { mimeType: 'image/png', data: 'QUJD' } }
      ]
    }
  ]);

  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1], {
    role: 'user',
    content: [
      { type: 'text', text: 'Check this screenshot' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }
    ]
  });
});

test('passes Groq prompt_cache_key for activeChatId and captures cachedTokens usage telemetry', async () => {
  let seenCacheKey = '';
  const res = await runOpenAIChatCompletion({
    targets: [
      {
        id: 'groq',
        label: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        keys: ['k1', 'k2'],
        models: ['qwen/qwen3.8-27b'],
        extraHeaders: {}
      }
    ],
    systemPrompt: 'Static base',
    contextTurns: [{ role: 'user', parts: [{ text: 'Hej' }] }],
    activeChatId: 'chat_sticky_42',
    enableTools: false,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      seenCacheKey = body.prompt_cache_key || '';
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Hej igen!' } }],
          usage: { prompt_tokens: 1500, prompt_tokens_details: { cached_tokens: 1280 } }
        }),
        { status: 200 }
      );
    }
  });

  assert.equal(res.ok, true);
  assert.equal(seenCacheKey, 'chat_sticky_42');
  if (res.ok) assert.equal(res.cachedTokens, 1280);
});
