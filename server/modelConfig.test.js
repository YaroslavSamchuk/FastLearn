import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_TOOL_DECLARATIONS,
  BASE_PROMPTS,
  DEFAULT_GEMINI_MODEL_LIST,
  SEARCH_TOOL_DECLARATIONS,
  buildPrimingAcknowledgement,
  buildSystemPrompt,
  getChatLanguageInstruction,
  getFastModelCandidates,
  getFastThinkingConfig,
  getMaxOutputTokensForThinkingMode,
  getModelRoundTimeoutMs,
  getQuotaUsedInWindow,
  getThinkingConfig,
  lockLatestUserMessage,
  normalizeServerQuota,
  selectChatModelsForUsage
} from './modelConfig.js';

test('configures lightweight, high-limit Gemini/Gemma default models and medium chat thinking settings', () => {
  assert.deepEqual(DEFAULT_GEMINI_MODEL_LIST, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it'
  ]);
  assert.deepEqual(getThinkingConfig('gemini-3-flash-preview'), { thinkingBudget: 3000 });
  assert.deepEqual(getThinkingConfig('gemini-3-flash-preview', 'medium'), { thinkingBudget: 4000 });
  assert.deepEqual(getThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemini-4-hydrogen'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemini-3.8-flash'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemini-3.5-flash-lite'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemini-3.1-flash-lite'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemini-flash-lite-latest'), { thinkingLevel: 'medium' });
});

test('allocates exact per-user message tiers across 3.5-flash-lite (5), 3.1-flash-lite (10), and gemma-4 (rest)', () => {
  for (const used of [0, 4]) {
    assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, used), [
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemma-4-31b-it',
      'gemma-4-26b-a4b-it'
    ]);
  }
  for (const used of [5, 14]) {
    assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, used), [
      'gemini-3.1-flash-lite',
      'gemma-4-31b-it',
      'gemma-4-26b-a4b-it',
      'gemini-3.5-flash-lite'
    ]);
  }
  for (const used of [15, 99]) {
    assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, used), [
      'gemma-4-31b-it',
      'gemma-4-26b-a4b-it',
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite'
    ]);
  }

  assert.equal(getModelRoundTimeoutMs('gemma-4-31b-it', 0, true), 12_000);
  assert.equal(getModelRoundTimeoutMs('gemma-4-31b-it', 0, true, true), 15_000);
  assert.equal(getModelRoundTimeoutMs('gemma-4-26b-a4b-it', 0, false), 20_000);
  assert.equal(getModelRoundTimeoutMs('gemini-3.1-flash-lite', 0, true), 20_000);

  assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, 40, { hasBinaryAttachments: true }), [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it'
  ]);
  assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, 40, { hasNonImageBinary: true }), [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it'
  ]);
  assert.deepEqual(selectChatModelsForUsage(DEFAULT_GEMINI_MODEL_LIST, 2, { thinkingMode: 'high' }), [
    'gemma-4-31b-it',
    'gemini-3.1-flash-lite',
    'gemma-4-26b-a4b-it',
    'gemini-3.5-flash-lite'
  ]);
  assert.equal(getMaxOutputTokensForThinkingMode('minimal'), 3000);
  assert.equal(getMaxOutputTokensForThinkingMode('auto'), 6000);
  assert.equal(getMaxOutputTokensForThinkingMode('medium'), 6000);
  assert.equal(getMaxOutputTokensForThinkingMode('high'), 10000);

  const fresh = normalizeServerQuota(null, 1_000_000);
  assert.equal(fresh.remaining, 100);
  assert.equal(fresh.limit, 100);
  assert.equal(fresh.reset, true);
  assert.equal(getQuotaUsedInWindow(fresh), 0);

  const expired = normalizeServerQuota({ remaining: 2, limit: 100, resetAt: new Date(900_000).toISOString() }, 1_000_000);
  assert.equal(expired.remaining, 100);
  assert.equal(expired.limit, 100);
  assert.equal(expired.reset, true);

  const active = normalizeServerQuota({ remaining: 92, limit: 100, resetAt: new Date(2_000_000).toISOString() }, 1_000_000);
  assert.equal(active.remaining, 92);
  assert.equal(active.limit, 100);
  assert.equal(active.reset, false);
  assert.equal(getQuotaUsedInWindow(active), 8);

  const upgraded = normalizeServerQuota({ remaining: 22, limit: 30, resetAt: new Date(2_000_000).toISOString() }, 1_000_000);
  assert.equal(upgraded.remaining, 92);
  assert.equal(upgraded.limit, 100);
  assert.equal(upgraded.reset, true);
  assert.equal(getQuotaUsedInWindow(upgraded), 8);
});

test('uses supported thinking settings for Gemma 4 and legacy Gemini models', () => {
  assert.deepEqual(getThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 3000 });
  assert.deepEqual(getThinkingConfig('gemini-2.5-flash', 'medium'), { thinkingBudget: 4000 });
  assert.deepEqual(getThinkingConfig('gemini-3-pro-preview'), { thinkingLevel: 'medium' });
  assert.deepEqual(getThinkingConfig('gemma-4-26b-a4b-it'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getThinkingConfig('gemma-4-31b-it'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getThinkingConfig('gemini-3.5-flash-lite', 'minimal'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getThinkingConfig('gemini-3.5-flash-lite', 'high'), { thinkingLevel: 'high' });
  assert.deepEqual(getThinkingConfig('gemma-4-31b-it', 'medium'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getThinkingConfig('gemma-4-31b-it', 'high'), { thinkingLevel: 'high' });
  assert.deepEqual(getThinkingConfig('gemini-2.5-flash', 'minimal'), { thinkingBudget: 1000 });
  assert.deepEqual(getThinkingConfig('gemini-2.5-flash', 'high'), { thinkingBudget: 8000 });
});

test('uses minimal or supported low thinking for low-latency translation and title calls', () => {
  assert.deepEqual(getFastThinkingConfig('gemini-flash-lite-latest'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getFastThinkingConfig('gemini-3-flash-preview'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getFastThinkingConfig('gemini-3.6-flash'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getFastThinkingConfig('gemini-3.8-flash'), { thinkingLevel: 'low' });
  assert.deepEqual(getFastThinkingConfig('gemini-flash-latest'), { thinkingLevel: 'low' });
  assert.deepEqual(getFastThinkingConfig('gemini-4-hydrogen'), { thinkingLevel: 'low' });
  assert.deepEqual(getFastThinkingConfig('gemini-2.5-flash'), { thinkingBudget: 0 });
  assert.deepEqual(getFastThinkingConfig('gemini-3-pro-preview'), { thinkingLevel: 'low' });
  assert.deepEqual(getFastThinkingConfig('gemma-4-26b-a4b-it'), { thinkingLevel: 'minimal' });
  assert.deepEqual(getFastThinkingConfig('gemma-4-31b-it'), { thinkingLevel: 'minimal' });
});

test('prioritizes Flash-Lite and low-latency Flash models for fast endpoints', () => {
  assert.deepEqual(getFastModelCandidates(DEFAULT_GEMINI_MODEL_LIST, 4), [
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemma-4-26b-a4b-it',
    'gemma-4-31b-it'
  ]);
  assert.deepEqual(
    getFastModelCandidates(['gemma-4-31b-it', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'], 3),
    ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemma-4-31b-it']
  );
});

test('locks practice to the selected language with strict i+1 calibration and help escape hatch', () => {
  const daInstruction = getChatLanguageInstruction('da');
  assert.match(daInstruction, /strictly in Danish/);
  assert.match(daInstruction, /STRICT i\+1 WORDING CEILING \(NEVER i\+2 or i\+3\)/);
  assert.match(daInstruction, /INTERESTING, SUBSTANCE-FIRST FRIEND/);
  assert.match(daInstruction, /COACHING PLACEMENT RULE/);
  assert.match(daInstruction, /HELP ESCAPE HATCH/);
  assert.match(daInstruction, /do NOT chat in Ukrainian/);
  assert.match(lockLatestUserMessage('Привіт', 'da'), /LATEST USER MESSAGE:\nПривіт$/);
  assert.match(lockLatestUserMessage('Привіт', 'da', 'high'), /THINKING MODE: HIGH[\s\S]*LATEST USER MESSAGE:\nПривіт$/);
  assert.match(BASE_PROMPTS.da, /Hold samtalen på dansk som standard/);
  assert.match(BASE_PROMPTS.da, /PERSONLIGHED, DYBDE OG AKTIV RESEARCH/);
  assert.match(BASE_PROMPTS.da, /NIVEAUKALIBRERING \(i \+ 1 — ALDRIG i \+ 2 \/ i \+ 3\)/);
  assert.match(BASE_PROMPTS.da, /Rettet:/);
  assert.match(BASE_PROMPTS.da, /Forklaring:/);
  assert.match(BASE_PROMPTS.da, /Mere naturligt:/);
  assert.doesNotMatch(BASE_PROMPTS.da, /Svar normalt på dansk|Виправлено:|Розмовніше:/);

  const enInstruction = getChatLanguageInstruction('en');
  assert.match(enInstruction, /strictly in English/);
  assert.match(enInstruction, /STRICT i\+1 WORDING CEILING/);
  assert.match(BASE_PROMPTS.en, /Keep conversation in English by default/);
  assert.match(BASE_PROMPTS.en, /PERSONALITY, DEPTH & PROACTIVE RESEARCH/);
  assert.match(BASE_PROMPTS.en, /LEVEL CALIBRATION \(i \+ 1 — NEVER i \+ 2 \/ i \+ 3\)/);
  assert.match(BASE_PROMPTS.en, /Corrected:/);
  assert.match(BASE_PROMPTS.en, /Why:/);
  assert.match(BASE_PROMPTS.en, /More natural:/);
  assert.doesNotMatch(BASE_PROMPTS.en, /Normally answer in English|Виправлено:|Розмовніше:/);
});

test('builds i+1 adaptive coaching, level-tracking memory, and proactive search synthesis prompts', () => {
  const daPrompt = buildSystemPrompt(
    'da',
    { global: ['Працює інженером'], da: ['Рівень A2'] },
    true
  );
  assert.match(daPrompt, /Працює інженером/);
  assert.match(daPrompt, /Рівень A2/);
  assert.match(daPrompt, /match the simpler observed level instead of jumping ahead/);
  assert.match(daPrompt, /save_memory/);
  assert.match(daPrompt, /Орієнтовний рівень: A2/);
  assert.match(daPrompt, /web_search/);
  assert.match(daPrompt, /media_search/);
  assert.match(daPrompt, /Search PROACTIVELY/);
  assert.match(daPrompt, /USER-SHARED LINKS RULE/);
  assert.match(daPrompt, /calibrated strictly to the learner's i\+1 wording level/);
  assert.match(daPrompt, /NIVEAUKALIBRERING/);
  assert.match(buildPrimingAcknowledgement('da'), /ven på dansk/);
  assert.match(buildPrimingAcknowledgement('da'), /i\+1/);
  assert.match(buildPrimingAcknowledgement('en'), /friend in English/);
  assert.match(buildPrimingAcknowledgement('en'), /i\+1/);
});

test('exposes valid Gemini functionDeclarations for all search, file vault, and memory tools', () => {
  const names = ALL_TOOL_DECLARATIONS.map((tool) => tool.name);
  assert.equal(SEARCH_TOOL_DECLARATIONS.length, 7);
  for (const expected of [
    'save_memory',
    'update_memory',
    'forget_memory',
    'list_chat_files',
    'search_file_chunks',
    'read_file_lines',
    'recall_file',
    'search_past_chats',
    'web_search',
    'media_search',
    'wiki_search',
    'wiki_page',
    'news_search',
    'fetch_url',
    'research_topic'
  ]) {
    assert.equal(names.includes(expected), true);
  }
});
