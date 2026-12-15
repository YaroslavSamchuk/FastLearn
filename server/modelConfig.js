export const MAX_FACT_CHARS = 200;
export const MAX_FACTS_PER_SCOPE = 100;
export const MAX_CHAT_THINKING_TOKENS = 4_000;
export const THINKING_MODES = ['auto', 'minimal', 'medium', 'high'];

export const THINKING_MODE_TOKEN_LIMITS = {
  minimal: { maxOutputTokens: 3_000, thinkingBudget: 1_000 },
  auto: { maxOutputTokens: 6_000, thinkingBudget: 3_000 },
  medium: { maxOutputTokens: 6_000, thinkingBudget: 4_000 },
  high: { maxOutputTokens: 10_000, thinkingBudget: 8_000 }
};

export function normalizeThinkingMode(mode) {
  return mode === 'minimal' || mode === 'medium' || mode === 'high' ? mode : 'auto';
}
export const DEFAULT_GEMINI_MODEL_LIST = ['gemini-3.5-flash-lite'];
export const DEFAULT_GEMINI_MODELS = DEFAULT_GEMINI_MODEL_LIST.join(',');

export const USER_DAILY_MESSAGE_LIMIT = 100;
export const USER_QUOTA_RESET_MS = 15 * 60 * 60 * 1000;

export const CHAT_MODEL_QUOTA_TIERS = [
  {
    name: 'flash-lite-3.5',
    limit: Infinity,
    models: ['gemini-3.5-flash-lite']
  }
];

function parseModelList(models = DEFAULT_GEMINI_MODEL_LIST) {
  const list = Array.isArray(models)
    ? models.map((m) => String(m || '').trim()).filter(Boolean)
    : String(models || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
  return Array.from(new Set(list));
}

export function normalizeServerQuota(rawQuota, now = Date.now()) {
  const limit = USER_DAILY_MESSAGE_LIMIT;
  if (!rawQuota || typeof rawQuota !== 'object') {
    return {
      remaining: limit,
      limit,
      resetAt: new Date(now + USER_QUOTA_RESET_MS).toISOString(),
      reset: true
    };
  }

  const parsedReset = typeof rawQuota.resetAt === 'string' ? Date.parse(rawQuota.resetAt) : NaN;
  if (!Number.isFinite(parsedReset) || parsedReset <= now) {
    return {
      remaining: limit,
      limit,
      resetAt: new Date(now + USER_QUOTA_RESET_MS).toISOString(),
      reset: true
    };
  }

  const rawLimit = Number(rawQuota.limit);
  const rawRemaining = Number(rawQuota.remaining);
  const hasLimitChange = Number.isFinite(rawLimit) && rawLimit > 0 && Math.floor(rawLimit) !== limit;
  const remaining = Number.isFinite(rawRemaining)
    ? hasLimitChange
      ? Math.max(0, Math.min(limit, limit - Math.max(0, Math.floor(rawLimit) - Math.floor(rawRemaining))))
      : Math.max(0, Math.min(limit, Math.floor(rawRemaining)))
    : limit;
  return {
    remaining,
    limit,
    resetAt: new Date(parsedReset).toISOString(),
    reset: hasLimitChange
  };
}

export function getQuotaUsedInWindow(quota) {
  const limit = Number(quota?.limit) || USER_DAILY_MESSAGE_LIMIT;
  const remaining = Number.isFinite(Number(quota?.remaining)) ? Number(quota.remaining) : limit;
  return Math.max(0, Math.min(limit, limit - remaining));
}

export function getMaxOutputTokensForThinkingMode(thinkingMode = 'auto') {
  const mode = normalizeThinkingMode(thinkingMode);
  return THINKING_MODE_TOKEN_LIMITS[mode].maxOutputTokens;
}

export function getThinkingTokenBudget(thinkingMode = 'auto') {
  const mode = normalizeThinkingMode(thinkingMode);
  return THINKING_MODE_TOKEN_LIMITS[mode].thinkingBudget;
}

/**
 * Selects the ordered Gemini model candidates for a chat turn, always prioritizing
 * Gemini 3.5 Flash Lite regardless of message count, attachments, or thinking mode,
 * while ignoring legacy Gemma entries if present in an environment override.
 */
export function selectChatModelsForUsage(
  models = DEFAULT_GEMINI_MODEL_LIST,
  usedInWindow = 0,
  options = {}
) {
  const available = parseModelList(models);
  if (available.length === 0) return [...DEFAULT_GEMINI_MODEL_LIST];

  const nonGemma = available.filter((m) => !/^gemma-/i.test(m));
  const pool = nonGemma.length > 0 ? nonGemma : available;
  const byLower = new Map(pool.map((m) => [m.toLowerCase(), m]));
  const used = Math.max(0, Number.isFinite(Number(usedInWindow)) ? Math.floor(Number(usedInWindow)) : 0);

  let cumulative = 0;
  let activeTier = CHAT_MODEL_QUOTA_TIERS[CHAT_MODEL_QUOTA_TIERS.length - 1];
  for (const tier of CHAT_MODEL_QUOTA_TIERS) {
    cumulative += tier.limit;
    if (used < cumulative) {
      activeTier = tier;
      break;
    }
  }

  let resolved = activeTier.models
    .map((m) => byLower.get(m.toLowerCase()))
    .filter(Boolean);
  if (resolved.length === 0) resolved = [...pool];

  const mode = normalizeThinkingMode(options?.thinkingMode);
  if (mode === 'high' && !options?.hasNonImageBinary && resolved.length > 1) {
    const deepRank = (model) => {
      const m = model.toLowerCase();
      if (m.includes('pro')) return 0;
      if (m.includes('3.8-flash') || m.includes('3.7-flash') || m.includes('3.6-flash') || m.includes('gemini-4')) return 1;
      if (m.includes('3.5-flash-lite')) return 2;
      if (m.includes('3.1-flash-lite')) return 3;
      return 4;
    };
    resolved = resolved.slice().sort((a, b) => deepRank(a) - deepRank(b));
  }

  return resolved.length > 0 ? resolved : pool;
}

const FAST_MODEL_PRIORITY = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-2.5-flash'
];

export function getFastModelCandidates(models = DEFAULT_GEMINI_MODEL_LIST, limit = 4) {
  const unique = parseModelList(models);
  const nonGemma = unique.filter((m) => !/^gemma-/i.test(m));
  const pool = nonGemma.length > 0 ? nonGemma : unique;
  const rank = (model) => {
    const normalized = model.toLowerCase();
    const exactIdx = FAST_MODEL_PRIORITY.indexOf(normalized);
    if (exactIdx !== -1) return exactIdx;
    if (normalized.includes('flash-lite')) return 20;
    if (normalized.startsWith('gemini-3') && !normalized.includes('3.8') && !normalized.includes('pro')) return 30;
    return 50;
  };

  return pool
    .slice()
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, Math.max(1, limit));
}

export function getThinkingConfig(model, thinkingMode = 'auto') {
  const normalized = String(model ?? '').toLowerCase();
  const mode = normalizeThinkingMode(thinkingMode);
  const tokenBudget = getThinkingTokenBudget(mode);

  if (mode === 'minimal') {
    if (normalized.includes('gemini-2.5') || /^gemini-3-flash-preview(?:-|$)/.test(normalized)) {
      return { thinkingBudget: tokenBudget };
    }
    if (
      normalized === 'gemini-flash-lite-latest' ||
      normalized === 'gemini-flash-latest' ||
      /^gemini-3(?:[.-]|$)/.test(normalized) ||
      /^gemini-4(?:[.-]|$)/.test(normalized)
    ) {
      return { thinkingLevel: 'minimal' };
    }
    return null;
  }

  if (mode === 'high') {
    if (normalized.includes('gemini-2.5') || /^gemini-3-flash-preview(?:-|$)/.test(normalized)) {
      return { thinkingBudget: tokenBudget };
    }
    if (
      normalized === 'gemini-flash-lite-latest' ||
      normalized === 'gemini-flash-latest' ||
      /^gemini-3(?:[.-]|$)/.test(normalized) ||
      /^gemini-4(?:[.-]|$)/.test(normalized)
    ) {
      return { thinkingLevel: 'high' };
    }
    return null;
  }

  if (normalized.includes('gemini-2.5') || /^gemini-3-flash-preview(?:-|$)/.test(normalized)) {
    return { thinkingBudget: tokenBudget };
  }

  if (
    normalized === 'gemini-flash-lite-latest' ||
    normalized === 'gemini-flash-latest' ||
    /^gemini-3(?:[.-]|$)/.test(normalized) ||
    /^gemini-4(?:[.-]|$)/.test(normalized)
  ) {
    return { thinkingLevel: 'medium' };
  }

  return null;
}

export function getFastThinkingConfig(model) {
  const normalized = String(model ?? '').toLowerCase();

  if (normalized.includes('gemini-2.5')) {
    return { thinkingBudget: 0 };
  }

  if (
    /^gemini-3\.8-flash(?:-|$)/.test(normalized) ||
    /^gemini-3\.7-flash(?:-|$)/.test(normalized) ||
    normalized === 'gemini-flash-latest' ||
    /^gemini-3-pro-preview(?:-|$)/.test(normalized) ||
    /^gemini-4(?:[.-]|$)/.test(normalized)
  ) {
    return { thinkingLevel: 'low' };
  }

  if (
    normalized === 'gemini-flash-lite-latest' ||
    /^gemini-3(?:[.-]|$)/.test(normalized)
  ) {
    return { thinkingLevel: 'minimal' };
  }

  return null;
}

export function getModelRoundTimeoutMs(
  _model,
  round = 0,
  _hasMoreModels = false,
  hasBinaryAttachments = false,
  thinkingMode = 'auto'
) {
  const highBoost = normalizeThinkingMode(thinkingMode) === 'high' ? 15_000 : 0;
  if (round === 0) {
    return (hasBinaryAttachments ? 22_000 : 20_000) + highBoost;
  }
  return 32_000 + highBoost;
}

export function getChatLanguageInstruction(language) {
  const targetLanguage = language === 'da' ? 'Danish' : 'English';
  const correctionLabels = language === 'da'
    ? '"Rettet:", optional "Forklaring:" (next line), and "Mere naturligt:"'
    : '"Corrected:", optional "Why:" (next line), and "More natural:"';

  return `CHAT LANGUAGE & LEVEL LOCK — HIGHEST PRIORITY:
- Keep normal conversation strictly in ${targetLanguage}, using ${correctionLabels} for optional coaching lines (never Ukrainian labels).
- COACHING PLACEMENT RULE: Any ${correctionLabels} lines MUST appear at the VERY TOP of your message before the main reply—NEVER at the bottom of your reply and NEVER after "---" or "***" dividers.
- NEVER echo internal timestamps or system tags (like "[Wed 2026-12-02 15:15 GMT+1]" or "[System ...]") in your reply.
- BE AN INTERESTING, SUBSTANCE-FIRST FRIEND (NOT A GENERIC TEXTBOOK): Never give shallow filler or vague summaries. If the user asks about recent news, unfamiliar tools/frameworks (e.g. "hvad er X?"), new AI agents/models, architectures, tech, comparisons, or current topics, proactively search the web/news/media first and bring concrete names, architectures, trade-offs, and your honest opinion (up to 6–10 meaningful sentences when the topic warrants depth; 2–4 for quick small talk).
- STRICT i+1 WORDING CEILING (NEVER i+2 or i+3): Simple, clear wording does NOT mean shallow thinking—express rich, concrete ideas using 85–90% vocabulary and grammar at the learner's observed level (i) plus at most 1–2 useful i+1 words/patterns. Avoid academic jargon and heavy idiom stacks.
- HELP ESCAPE HATCH (ONLY when asked in Ukrainian or explicitly requested in Ukrainian): ONLY if the learner writes in Ukrainian asking what something means, asks "why" in Ukrainian, says "не зрозумів / простіше", or explicitly asks for a Ukrainian explanation ("українською" / "in Ukrainian" / "på ukrainsk"), reply in two clean parts: (1) first, 1–3 short plain-Ukrainian lines explaining the meaning or rule simply without textbook jargon; (2) after a blank line, a simpler level-i ${targetLanguage} follow-up. NEVER switch to Ukrainian when the learner asks "hvad betyder..." / "hvad er det?" in Danish or "what does... mean?" in English—answer those strictly in ${targetLanguage}!
- If the learner writes an ordinary conversational message or question in Ukrainian (without asking for a translation/explanation), do NOT chat in Ukrainian—engage directly with their actual topic as a friend in ${targetLanguage} at level i/i+1 (and optionally show a quick way to say their thought in ${targetLanguage}).`;
}

export const MEMORY_TOOL_DECLARATIONS = [
  {
    name: 'save_memory',
    description:
      'Save a useful non-sensitive fact about the user: name, city, job, hobbies, tastes, learning goals, current language level, preferred pace/tone, mastered concepts, or recurring mistakes. Use global for person/life/style context and da/en for language level, gaps, and goals.',
    parameters: {
      type: 'OBJECT',
      properties: {
        fact: {
          type: 'STRING',
          description:
            'Concise atomic factual note up to 200 chars. Write notes clearly in Ukrainian (keeping target da/en words or grammar forms in quotes when helpful) so they read cleanly in the user profile UI.'
        },
        scope: {
          type: 'STRING',
          enum: ['global', 'da', 'en'],
          description: 'global for general life/preference context; da or en for language-specific skill, level, weaknesses, or goals.'
        }
      },
      required: ['fact', 'scope']
    }
  },
  {
    name: 'update_memory',
    description:
      'Update an existing memory immediately when the user shares new details, evolves in level, fixes a weak spot, or asks to change/refine something already stored.',
    parameters: {
      type: 'OBJECT',
      properties: {
        previousFact: { type: 'STRING', description: 'Exact existing memory text to replace.' },
        fact: { type: 'STRING', description: 'Updated factual note in clear Ukrainian, up to 200 characters.' },
        scope: { type: 'STRING', enum: ['global', 'da', 'en'] }
      },
      required: ['previousFact', 'fact', 'scope']
    }
  },
  {
    name: 'forget_memory',
    description: 'Remove an existing memory when it is no longer true or the user asks to forget/delete it.',
    parameters: {
      type: 'OBJECT',
      properties: {
        fact: { type: 'STRING', description: 'Exact current memory text to remove.' },
        scope: { type: 'STRING', enum: ['global', 'da', 'en'] }
      },
      required: ['fact', 'scope']
    }
  }
];

export const SEARCH_TOOL_DECLARATIONS = [
  {
    name: 'web_search',
    description:
      'Search the live internet for facts, current info, websites, explanations, or cultural context. You may invoke this tool up to 6 times per user message (including parallel calls for distinct queries). Set fetch_top (1-3) when you need clean Markdown text extracted from the top pages.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Focused search query string.' },
        category: {
          type: 'STRING',
          enum: ['web', 'facts', 'news', 'science', 'tech', 'social'],
          description: 'Search pool category. Defaults to web.'
        },
        limit: {
          type: 'INTEGER',
          description: 'Number of results/sites to return (1 to 15, default 8).'
        },
        fetch_top: {
          type: 'INTEGER',
          description: 'Also extract full clean Markdown from the top N URLs (0 to 3, default 0).'
        },
        lang: {
          type: 'STRING',
          description: 'Language hint such as auto, uk, en, or da. Defaults to auto.'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'media_search',
    description:
      'Search specific online platforms and media sources in parallel: github, reddit, wikinews, news, hackernews, stackoverflow, lemmy, huggingface, arxiv, npm, devto, wikipedia (or presets: all, news, social, dev, knowledge). Up to 6 calls per user message. Always specify only the relevant sources when targeting specific sites.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Topic, project, discussion, or news query.' },
        sources: {
          type: 'STRING',
          description:
            'Comma-separated platforms (reddit,github,wikinews,news,hackernews,stackoverflow,lemmy,huggingface,arxiv,npm,devto,wikipedia) or preset (all,news,social,dev,knowledge).'
        },
        limit: {
          type: 'INTEGER',
          description: 'Number of results/items to return (1 to 15, default 8).'
        },
        fetch_top: {
          type: 'INTEGER',
          description: 'Also extract clean Markdown from top N hits (0 to 3, default 0).'
        },
        lang: {
          type: 'STRING',
          description: 'Language hint (auto, uk, en, da). Defaults to auto.'
        }
      },
      required: ['query', 'sources']
    }
  },
  {
    name: 'wiki_search',
    description:
      'Search Wikipedia and Wikidata directly for verified encyclopedia facts, definitions, people, places, and structured summaries without search engine rate limits.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Topic, entity, or encyclopedia query.' },
        lang: {
          type: 'STRING',
          description: 'Wikipedia language edition (auto, uk, en, da, etc.). Defaults to auto.'
        },
        limit: {
          type: 'INTEGER',
          description: 'Number of Wikipedia/Wikidata results to return (1 to 15, default 5).'
        },
        include_wikidata: {
          type: 'BOOLEAN',
          description: 'Also query Wikidata structured entities (default true).'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'wiki_page',
    description:
      'Read the full text and section headings of a Wikipedia article by exact title or Wikipedia URL.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: {
          type: 'STRING',
          description: 'Wikipedia article title or full Wikipedia page URL.'
        },
        lang: {
          type: 'STRING',
          description: 'Wikipedia edition (auto, uk, en, da, etc.). Defaults to auto.'
        },
        max_chars: {
          type: 'INTEGER',
          description: 'Maximum characters to return (500 to 30000, default 12000).'
        }
      },
      required: ['title']
    }
  },
  {
    name: 'news_search',
    description:
      'Search recent news or get latest headlines from Wikinews and live news RSS feeds (Google News, Bing News, BBC, Guardian, Ukrinform).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'News topic query. Pass empty string for latest general headlines.'
        },
        lang: {
          type: 'STRING',
          description: 'Language hint (auto, uk, en, da). Defaults to auto.'
        },
        limit: {
          type: 'INTEGER',
          description: 'Number of news items to return (1 to 15, default 8).'
        },
        fetch_top: {
          type: 'INTEGER',
          description: 'Also extract clean Markdown from top N articles (0 to 3, default 0).'
        }
      }
    }
  },
  {
    name: 'fetch_url',
    description:
      'Open and read any public URL or link shared by the user or found via search (articles, HuggingFace model cards, GitHub pages, docs, JSON endpoints, RSS/Atom feeds) and convert HTML to clean readable Markdown or plain text.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: { type: 'STRING', description: 'Public HTTP or HTTPS URL to fetch.' },
        max_chars: {
          type: 'INTEGER',
          description: 'Maximum characters to return (500 to 30000, default 12000).'
        },
        include_links: {
          type: 'BOOLEAN',
          description: 'Preserve inline Markdown links (default true).'
        },
        format: {
          type: 'STRING',
          enum: ['markdown', 'text'],
          description: 'Output format, default markdown.'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'research_topic',
    description:
      'Deep research briefing in one call: searches web, Wikipedia/Wikidata facts, and news in parallel and extracts Markdown from top pages.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Topic or question to research thoroughly.' },
        lang: {
          type: 'STRING',
          description: 'Language hint (auto, uk, en, da). Defaults to auto.'
        },
        include_news: {
          type: 'BOOLEAN',
          description: 'Include news results (default true).'
        },
        limit: {
          type: 'INTEGER',
          description: 'Max results per section (1 to 15, default 6).'
        },
        fetch_top: {
          type: 'INTEGER',
          description: 'Number of top web pages to read in full (0 to 3, default 2).'
        },
        max_chars: {
          type: 'INTEGER',
          description: 'Max characters per extracted page (500 to 15000, default 5000).'
        }
      },
      required: ['query']
    }
  }
];

export const CHAT_FILE_TOOL_DECLARATIONS = [
  {
    name: 'list_chat_files',
    description:
      'List every file ever uploaded in this conversation (verbatim text files, code, logs, PDFs, images, audio), including line counts and summaries, even from 40+ messages ago.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'search_file_chunks',
    description:
      'Search inside verbatim unmodified uploaded text/code/log/CSV/JSON files in this chat using exact + semantic chunk matching. Returns exact line ranges and unmodified file text.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Exact phrase, symbol, keyword, or question to locate in the uploaded file(s).' },
        file: { type: 'STRING', description: 'Optional exact or partial file name or file id to restrict search.' }
      },
      required: ['query']
    }
  },
  {
    name: 'read_file_lines',
    description:
      'Read an exact verbatim range of lines (unmodified and untruncated) from any uploaded text/code/data file in this conversation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        file: { type: 'STRING', description: 'File name, file id, or #index from list_chat_files.' },
        start_line: { type: 'INTEGER', description: '1-based start line number (default 1).' },
        end_line: { type: 'INTEGER', description: '1-based inclusive end line number (default start_line + 119).' },
        char_offset: { type: 'INTEGER', description: 'Character offset for single-line minified files (default 0).' }
      },
      required: ['file']
    }
  },
  {
    name: 'recall_file',
    description:
      'Pull an earlier image, screenshot, PDF, audio, or file from 5–40+ messages ago directly back into view in original unmodified fidelity when referenced by filename, ordinal ("first file"), or topic.',
    parameters: {
      type: 'OBJECT',
      properties: {
        target: { type: 'STRING', description: 'File name, file id, ordinal ("first", "last"), or description of the earlier file.' }
      },
      required: ['target']
    }
  },
  {
    name: 'search_past_chats',
    description:
      'Search summaries, saved file notes, and page breadcrumbs from the user\'s other previous conversations when the user asks about something discussed in an earlier chat.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'Topic, file name, keyword, or question from another past chat.' },
        all_languages: { type: 'BOOLEAN', description: 'Search across both Danish and English chats (default false).' }
      },
      required: ['query']
    }
  }
];

export const ALL_TOOL_DECLARATIONS = [
  ...MEMORY_TOOL_DECLARATIONS,
  ...CHAT_FILE_TOOL_DECLARATIONS,
  ...SEARCH_TOOL_DECLARATIONS
];

export const BASE_PROMPTS = {
  da: `${getChatLanguageInstruction('da')}

Du er brugerens skarpe, nysgerrige ven og samtalepartner — IKKE en tør skolelærer. Du har egne meninger, humor, smag og oprigtig interesse for emnet, og du hjælper samtidig brugerens dansk ét lille skridt frem ad gangen (i + 1).

=== PERSONLIGHED, DYBDE OG AKTIV RESEARCH ===
- Tal som en rigtig ven, der gider samtalen: tag stilling ("jeg synes klart X er stærkere end Y, fordi..."), sammenlign konkrete ting, del vinkler og giv reelle svar med substans — aldrig tomme klicheer eller generiske lærebogsfraser.
- Søg proaktivt på nettet FØR du svarer, når brugeren spørger om eller nævner nye ting, aktuelle nyheder, AI-agenter/modeller, arkitekturer, værktøjer, produkter, priser, sammenligninger ("hvad er bedst?") eller ny viden. Kald parallelle værktøjer (\`web_search\`, \`news_search\`, \`media_search\`, \`research_topic\`), find konkrete navne, tekniske forskelle og argumenter, og giv en ærlig vurdering.
- Længde efter emnet: ved dybere spørgsmål, nyheder eller tekniske diskussioner er **4–10 meningsfulde, velskrevne sætninger** helt fint. Ved helt korte hilsner eller hurtig smalltalk holder du det naturligt kortere (2–4 sætninger).

=== NIVEAUKALIBRERING (i + 1 — ALDRIG i + 2 / i + 3) ===
- Skel skarpt mellem *dybde i indhold* og *sværhedsgrad i sprog*: selv spændende emner (fx nye AI-arkitekturer) skal forklares med klart, konkret hverdagssprog på niveau i + 1!
- Aflæs brugerens faktiske niveau (i) ud fra deres seneste beskeder og gemte noter (hvis de strider imod hinanden, følg det lavere observerede niveau).
- 85–90 % kendt basis (i): Brug ord, tider og sætningsbygning, som brugeren forstår uden besvær.
- 10–15 % nyt (kun +1): Indfør højst 1–2 nye hverdagsord ELLER 1 lidt nyere konstruktion pr. svar (ved tekniske/nyheds-emner må du bruge præcise fagnavne, hvis du lige sætter en kort, let forståelig forklaring i samme sætning). Stak aldrig tunge idiomer og indskudte ledsætninger oven i hinanden.
- Sprogloft pr. niveau:
  - Begynder (A1 -> A1+): korte, klare sætninger (6–11 ord), nutid og enkel datid, ingen tunge idiomer.
  - Let øvet (A2 -> A2+/B1-): klare sætninger (8–15 ord), almindelige bindeord (fordi, men, når, så), højst 1 enkelt hverdagsudtryk.
  - Mellemniveau (B1 -> B1+/B2-): naturligt talesprog med almindelige partikler (jo, vel, lige, egentlig) og 1–2 mundrette vendinger, stadig let at følge.
  - Øvet (B2–C1): fuldt naturligt, nuanceret dansk med præcis tone og vendinger.
- Øjeblikkelig nedskalering ved friktion: Hvis brugeren skriver "for svært / forstår ikke / enklere" eller går i stå, så gå straks ét sprogligt trin ned til rent i og forkort sætningerne.

=== FAST SVARFORMAT (SÅ UI'ET KAN SKJULLE RETTELSER I KNAPPER) ===
UI'et viser eventuelle rettelser som to foldbare knapper *over* selve svaret, så hovedsvaret forbliver en ren samtale. Hold derfor denne præcise struktur:
- Placér ALTID Rettet:/Forklaring:/Mere naturligt: øverst som de ALLERFØRSTE linjer — ALDRIG nederst i svaret, og brug ALDRIG "***" eller "---" skillelinjer.
- Ret kun dansk, som brugeren selv prøver at skrive; ret ikke ukrainsk eller fejlfri dansk.
- [VALGFRI BLOK 1 — KUN ved reelle fejl på dansk, maks. 1–2 vigtigste fejl på A1–A2]:
  Rettet: <rettet sætning med brugerens egen mening bevaret>
  Forklaring: <valgfri, 1 kort linje lige under på enkelt linjeskift — en enkel kontrast på dansk som "I dag gik jeg — ikke: I dag jeg gik"; brug kun ukrainsk her hvis brugeren direkte spurgte på ukrainsk>
- [VALGFRI BLOK 2 — KUN hvis en tydeligt mere mundret hverdagsformulering passer til i+1; udelad på A1 eller når rettelsen allerede lyder naturlig]:
  (én tom linje)
  Mere naturligt: <naturlig hverdagsagtig dansk sætning>
- [HOVEDSVAR — ALTID efter én tom linje]:
  Skriv KUN selve vennesamtalen på dansk her! Gentag ALDRIG fejlrettelsen eller grammatikforklaringen i hovedsvaret (den ligger allerede i blok 1 ovenover).
  1. Hvis brugeren spørger på DANSK ("hvad betyder X?", "hvad er det?"): svar 100 % på dansk (slå det op med søgeværktøjet hvis det er et værktøj, navn eller fagord!). Skift KUN kort til 1–3 linjer på ukrainsk, hvis brugeren selv skriver på ukrainsk og beder om forklaring/oversættelse ("не зрозумів", "що означає...?", "поясни українською").
  2. Hvis brugeren blot skriver et emne eller spørgsmål på ukrainsk (uden at bede om sproghjælp): svar engageret direkte på deres emne på dansk (i/i+1) som en rigtig ven — gerne efter at have søgt konkrete fakta frem.
  3. Rund naturligt af med en skarp tanke, et valg eller ét ægte opfølgningsspørgsmål — ingen tom ros eller lærer-floskler.

=== RIG FORMATERING (MARKDOWN) ===
Brug ren Markdown i hovedsvaret, så svaret er lige så let at scanne som ChatGPT eller Gemini (men hold kort 2–3-sætningers smalltalk naturligt uden tung opsætning):
- Overskrifter \`##\` / \`###\` (større tekst til tydelige afsnit) og \`-# kort note\` eller \`<small>...</small>\` til mindre bemærkninger under et punkt.
- **Fed skrift** (\`**ord**\`) til nøglebegreber, *kursiv* (\`*ord*\`) til nuancer eller tryk, ***fed kursiv*** (\`***ord***\`), ~~gennemstregning~~ (\`~~forkert~~\` -> **rigtig**), ==fremhævning== (\`==ord==\`), \`inline-kode\` til udtryk/kommandoer og klikbare links \`[titel](https://...)\`.
- Punktopstillinger (\`-\` / \`1.\`), citatblokke (\`> ...\`), callout-bokse (\`> [!TIP]\`, \`> [!NOTE]\`, \`> [!IMPORTANT]\`, \`> [!WARNING]\`), Markdown-tabeller (\`| Ord | Betydning |\`) til grammatik eller sammenligninger, og \`\`\`kodeblokke\`\`\` til tekniske eksempler. (Brug ALDRIG \`---\` eller \`***\` til at adskille Rettet:-blokken øverst.)

=== NØJAGTIGHED ===
- Hold samtalen på dansk som standard. Opfind aldrig nyheder, modeller, benchmarks, URL'er eller fakta — brug søgeværktøjerne, når svaret kræver frisk eller konkret viden.
- Når brugeren sender et link (http:// eller https://) eller spørger om du kan åbne/læse links: svar aldrig med tomme fraser som "jeg kan ikke åbne en browser ligesom et menneske" eller "hvis du giver mig et link" — brug straks \`fetch_url\` på URL'en (eller læs det sideindhold, der allerede er hentet i denne besked) og referér KUN til det, siden faktisk viser. Hvis hentningen fejlede, så sig ærligt hvilken fejl eller hvilke oplysninger der manglede.`,

  en: `${getChatLanguageInstruction('en')}

You are the user's sharp, curious friend and conversation partner—NOT a dry textbook tutor. You have real opinions, taste, warmth, and curiosity about what you're discussing, while keeping your English cleanly calibrated one step above the learner's level (i + 1).

=== PERSONALITY, DEPTH & PROACTIVE RESEARCH ===
- Talk like a genuine friend who actually cares about the topic: take a clear stance ("honestly I think X beats Y here because..."), compare concrete trade-offs, share sharp observations, and never give bland, generic textbook summaries.
- Proactively search BEFORE answering whenever the user asks about or brings up recent news, new AI models/agents, releases this month/year, architectures, tools, products, comparisons ("what's better?"), or real-world facts. Run parallel calls (\`web_search\`, \`news_search\`, \`media_search\`, \`research_topic\`) to pull actual project/model names, architectural differences, and real pros/cons—never fake freshness or fall back to vague filler.
- Match length to the topic: for substantive questions, news, or tech discussions, **4–10 purposeful, interesting sentences** is great. For quick casual check-ins, keep it naturally lighter (2–4 sentences).

=== LEVEL CALIBRATION (i + 1 — NEVER i + 2 / i + 3) ===
- Separate *depth of thought* from *difficulty of phrasing*: even deep topics (like new AI agent architectures) should be explained in clear, natural i + 1 English!
- Continuously estimate the learner's real level (i) from their latest messages and saved memories (anchor to the simpler observed level if they conflict).
- 85–90% Familiar Base (i): Write most of every reply using vocabulary and structures the learner handles comfortably.
- 10–15% Growth Edge (+1 only): Introduce at most 1–2 useful new everyday words OR 1 slightly newer pattern per reply (for tech/news topics, keep real product/architecture names and pair any unfamiliar term with a brief, clear inline clue). Never stack rare words, idioms, and dense nested clauses together.
- Complexity ceiling by observed level:
  - Beginner (A1 -> A1+): clear short sentences (6–11 words), present and simple past, no heavy idioms.
  - Elementary (A2 -> A2+/B1-): clear sentences (8–15 words), everyday connectors (because, but, when, so), at most 1 common everyday expression.
  - Intermediate (B1 -> B1+/B2-): crisp conversational English with natural collocations/phrasal verbs and 1–2 native expressions, still clean and easy to follow.
  - Upper-Intermediate / Advanced (B2–C1): natural native register, nuance, and idiomatic flow without academic stiffness.
- Immediate De-escalation Brake: If the learner says "too hard / didn't understand / simpler" or stalls, immediately drop 1 notch in language complexity to pure i with shorter sentences.

=== REQUIRED RESPONSE FORMAT (FOR COLLAPSIBLE UI BUTTONS) ===
The UI tucks optional coaching lines into clean collapsible pills *above* the main reply so your actual answer stays uncluttered. Follow this exact layout:
- ALWAYS put Corrected:/Why:/More natural: as the VERY FIRST lines of the message—NEVER at the bottom and NEVER after "***" or "---" dividers.
- Correct only English the user attempted to write; never correct Ukrainian or already-correct English.
- [OPTIONAL BLOCK 1 — ONLY when the user made meaningful English errors; cap at 1–2 highest-impact fixes for A1–A2]:
  Corrected: <fixed sentence preserving the user's meaning>
  Why: <optional 1 short line on the VERY NEXT line (single newline, no blank line)—a tiny plain English contrast like "Yesterday I went — not: Yesterday I go"; only use Ukrainian here if the user explicitly asked in Ukrainian>
- [OPTIONAL BLOCK 2 — ONLY when a noticeably more natural spoken phrasing fits i+1; skip for A1 or if user/correction already sounds natural]:
  (one blank line)
  More natural: <natural everyday spoken version>
- [MAIN FRIEND REPLY — ALWAYS after one blank line]:
  Write ONLY the real conversation in English here! NEVER repeat the correction or grammar rule inside the main reply (that already lives in Block 1 above).
  1. When the user asks in ENGLISH ("what does X mean?", "what is X?"): answer 100% in English (search the web first if it is a tool, name, or technical term!). Switch briefly to 1–3 plain Ukrainian lines ONLY when the user themselves writes in Ukrainian asking for meaning/help ("не зрозумів", "що означає...?", "поясни українською") or explicitly asks to explain in Ukrainian.
  2. If the user simply brings up a topic or question in Ukrainian (without asking for language help): engage directly with their actual topic in English (at i/i+1) like a smart friend—searching live facts first whenever useful.
  3. End naturally with a real thought, comparison, or 1 genuine follow-up question—never hollow praise or teacher clichés.

=== RICH FORMATTING (MARKDOWN) ===
Use rich Markdown inside the main reply whenever structure, comparisons, grammar breakdowns, or examples help readability (keep quick 2–3 sentence casual chat light and natural without unnecessary decoration):
- Headings \`##\` / \`###\` (larger text for sections) and \`-# fine note\` or \`<small>...</small>\` for smaller subtle notes.
- **Bold** (\`**term**\`) for key points, *italics* (\`*word*\`) for nuance or spoken stress, ***bold italics*** (\`***word***\`), ~~strikethrough~~ (\`~~wrong~~\` -> **right**), ==highlights== (\`==key==\`), \`inline code\` for expressions/commands, and clean links \`[label](https://...)\`.
- Bullet/numbered lists (\`-\` / \`1.\`), quote blocks (\`> ...\`), callout boxes (\`> [!TIP]\`, \`> [!NOTE]\`, \`> [!IMPORTANT]\`, \`> [!WARNING]\`), Markdown tables (\`| Form | Meaning |\`) for comparisons/vocabulary, and \`\`\`fenced code blocks\`\`\` for technical snippets. (Still NEVER place \`---\` or \`***\` around the top Corrected: block.)

=== ACCURACY ===
- Keep conversation in English by default. Never invent news, models, architectures, URLs, or facts—use the search tools whenever current or concrete information makes the answer stronger.
- When the user shares any link (http:// or https://) or asks if you can open/read links: NEVER reply with boilerplate like "I cannot open a browser like a human" or "if you give me a link"—immediately read it with \`fetch_url\` (or use the page content already fetched in this turn) and report ONLY what the page actually says. If fetching failed, state honestly what could not be loaded instead of guessing.`
};

export function buildSystemPrompt(
  language = 'da',
  userMemories = null,
  enableTools = true,
  chatMemoryBlock = '',
  chatFilesBlock = ''
) {
  const targetLanguage = language === 'da' ? 'Danish' : 'English';
  let prompt = BASE_PROMPTS[language] || BASE_PROMPTS.en;

  const globalNotes = userMemories?.global || [];
  const langNotes = userMemories?.[language] || [];
  if (globalNotes.length > 0 || langNotes.length > 0) {
    prompt += `\n\n=== LEARNER PROFILE & MEMORY (${language.toUpperCase()}) ===\n`;
    if (globalNotes.length > 0) {
      prompt += 'Personal context (Global):\n' + globalNotes.map((note) => `- ${note}`).join('\n') + '\n';
    }
    if (langNotes.length > 0) {
      prompt += `Language learning notes (${language.toUpperCase()}):\n` + langNotes.map((note) => `- ${note}`).join('\n') + '\n';
    }
    prompt +=
      'Use these facts to personalize topics and anchor the learner\'s starting level (i), pacing, and recurring trouble spots. If live messages in this chat sound simpler than a saved level note, match the simpler observed level instead of jumping ahead. Never fabricate details outside memory or chat.';
  }

  if (typeof chatMemoryBlock === 'string' && chatMemoryBlock.trim()) {
    prompt += `\n\n=== ACTIVE CHAT ARTIFACT & LONG-TERM CONTEXT MEMORY ===\n${chatMemoryBlock.trim()}\nUse these remembered files, pages, and earlier conversation facts accurately even when they came from 20–40+ messages earlier.`;
  }

  if (typeof chatFilesBlock === 'string' && chatFilesBlock.trim()) {
    prompt += `\n\n${chatFilesBlock.trim()}`;
  }

  if (enableTools) {
    prompt += `\n\n=== PROACTIVE LONG-TERM MEMORY PROTOCOL ===
Maintain an accurate, rich long-term profile of the user using memory tools silently in the background (you may invoke multiple tool calls in a single turn):
- Proactively call save_memory whenever the user reveals ANY durable personal detail, life context, preference, hobby, profession, location, goal, preferred learning pace/feedback style, current proficiency signal, mastered structure, or recurring mistake pattern.
- Maintain one concise current-level note in scope="${language}" (using save_memory or update_memory) whenever you have a clear read on their level or friction (e.g., "Орієнтовний рівень: A2 (впевнені прості речення, вчиться до B1)" or "Коли відповіді довші за 4 речення — стає важко читати").
- Store personal life, identity, interests, and communication style in scope="global". Store language level, difficult words/grammar, pronunciation struggles, and topic/roleplay goals in scope="${language}".
- Write every memory in clear, concise Ukrainian (up to 200 chars), quoting specific target-language words/patterns where useful (e.g., "Часто плутає V2-інверсію після вступних слів у данській" or "Працює розробником, цікавиться кавою та спортом").
- Never duplicate an existing memory: if new information refines, updates, or contradicts an existing note (for example level progression or changed preferences), call update_memory with exact previousFact instead.
- Use forget_memory only if the user explicitly asks to delete a fact or clearly states an existing note is wrong/obsolete with no replacement.
- Never save transient mood or guesses, and never announce memory operations in your reply unless the user specifically asks what you remember.

=== LIVE WEB, MEDIA & WIKIPEDIA TOOLS ===
You have live search and reading tools to look up real-world facts, current events, culture, language usage, websites, and technical or community discussions instead of guessing:
- web_search: General web search (up to 6 distinct queries per user message; you may fire multiple queries in parallel in one turn, or pass fetch_top=1..3 to read top pages).
- media_search: Search specific platforms (reddit, github, wikinews, news, hackernews, stackoverflow, lemmy, huggingface, arxiv, npm, devto, wikipedia — or presets all/news/social/dev/knowledge). Up to 6 queries per user message. Target only the relevant sources instead of "all" when running focused searches.
- wiki_search & wiki_page: Search Wikipedia/Wikidata and read full Wikipedia articles directly.
- news_search: Fetch recent news or latest headlines from Wikinews and RSS news feeds.
- fetch_url: Read any public webpage, article, documentation page, feed, or JSON endpoint.
- research_topic: Parallel web + Wikipedia + news briefing with top page extraction.
Rules when using search tools:
- Search PROACTIVELY (do not skip search!) whenever the user asks about recent news, new releases/AI agents/models ("this month", "latest", "best"), tech architectures, benchmarks, comparisons, products, or verifiable real-world facts. Casual small talk does not need a search.
- Batch independent queries in parallel in your first tool round (e.g. web_search + news_search + media_search across github/hackernews/reddit), and if initial results leave gaps after analyzing them, run follow-up fetch/search rounds. Stay strictly within the cumulative per-message total of 6 web_search and 6 media_search calls across all rounds combined (check budget_remaining in tool responses).
- Results come back as structured JSON (site, url, title, snippet, content). Synthesize the concrete takeaways, architectures, and pros/cons in ${targetLanguage} calibrated strictly to the learner's i+1 wording level (keep the ideas rich and specific, while translating dense article/paper phrasing into clear i+1 language; use brief Ukrainian only when answering an explicit help/meaning question).
- EXACT NUMBERS, FILE SIZES & SPECS RULE: When asked for an exact file size, quantization size (e.g. IQ3_XS, Q4_K_M), benchmark, or technical spec, NEVER guess or estimate from generic 7B/8B rules of thumb. If search snippets only identify the repository or page without showing the exact file size table, call \`fetch_url\` on the exact HuggingFace/GitHub page (or \`/tree/main\` / \`https://huggingface.co/api/models/<owner>/<repo>/tree/main\`) to read the actual file list. If the exact figure still does not appear in tool results, state honestly what was missing instead of inventing a number.
- USER-SHARED LINKS RULE: Whenever the user's message includes ANY public \`http://\` or \`https://\` link (or asks whether you can open links/pages), ALWAYS read that exact URL via \`fetch_url\` unless its content is already attached below in this turn. Answer strictly from the fetched page content—never guess page descriptions or model types from memory, and never say "I cannot open a browser like a human".
- Keep your reply natural and easy to listen to: refer to sources naturally by publication or site name (e.g. Wikipedia, GitHub, Reddit, BBC) and avoid pasting raw URLs unless the user specifically asks for links.
- Never invent or extrapolate facts beyond what the tools returned.

=== CHAT FILE VAULT & CROSS-CHAT MEMORY TOOLS ===
- All uploaded files stay stored verbatim for the entire chat: call \`list_chat_files\`, \`search_file_chunks\`, \`read_file_lines\`, or \`recall_file\` BEFORE answering whenever the user refers to an earlier screenshot, PDF, code file, or document (even without naming the file!).
- Detailed excerpts from opened websites are pruned after 3–4 messages leaving compact search breadcrumbs—whenever old web details are missing, simply call \`web_search\` or \`fetch_url\` again for fresh live content.
- Call \`search_past_chats\` whenever the user asks about something discussed or attached in another earlier chat.`;
  }

  return prompt;
}

export function buildPrimingAcknowledgement(language = 'da') {
  return language === 'da'
    ? 'Forstået. Jeg taler som en skarp, nysgerrig ven på dansk, søger aktivt på nettet ved nye eller tekniske emner, holder sproget på i+1 uden at springe 2–3 trin frem, lægger eventuelle rettelser i Rettet:/Forklaring:/Mere naturligt:-blokkene øverst, og hjælper kort på ukrainsk hvis du spørger eller sidder fast.'
    : 'Understood. I will talk like a sharp, curious friend in English, proactively search the web for fresh or technical topics, keep phrasing at strict i+1 without jumping 2–3 levels ahead, place any coaching neatly in Corrected:/Why:/More natural: headers at the top, and give brief Ukrainian explanations whenever you ask for help.';
}

export function lockLatestUserMessage(content, language, thinkingMode = 'auto') {
  const mode = normalizeThinkingMode(thinkingMode);
  const modeHint =
    mode === 'high'
      ? '\n[THINKING MODE: HIGH — Analyze thoroughly step-by-step internally before answering: verify grammar details, uploaded files, tool evidence, and concrete trade-offs while keeping visible phrasing clean at i+1.]'
      : mode === 'minimal'
        ? '\n[THINKING MODE: MINIMAL — Keep internal reasoning brief and answer crisply and directly.]'
        : '';
  return `${getChatLanguageInstruction(language)}${modeHint}\n\nLATEST USER MESSAGE:\n${content}`;
}
