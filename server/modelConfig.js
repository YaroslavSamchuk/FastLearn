export const MAX_FACT_CHARS = 200;
export const MAX_FACTS_PER_SCOPE = 100;
export const MAX_CHAT_THINKING_TOKENS = 2500;
export const DEFAULT_GEMINI_MODEL_LIST = [
  'gemini-3-flash-preview',
  'gemini-3.6-flash',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it'
];
export const DEFAULT_GEMINI_MODELS = DEFAULT_GEMINI_MODEL_LIST.join(',');

const FAST_MODEL_PRIORITY = [
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash'
];

export function getFastModelCandidates(models = DEFAULT_GEMINI_MODEL_LIST, limit = 4) {
  const list = Array.isArray(models)
    ? models.map((m) => String(m || '').trim()).filter(Boolean)
    : String(models || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);

  const unique = Array.from(new Set(list));
  const rank = (model) => {
    const normalized = model.toLowerCase();
    const exactIdx = FAST_MODEL_PRIORITY.indexOf(normalized);
    if (exactIdx !== -1) return exactIdx;
    if (normalized.includes('flash-lite')) return 20;
    if (normalized.startsWith('gemini-3') && !normalized.includes('3.8') && !normalized.includes('pro')) return 30;
    if (normalized.startsWith('gemma-4-31b')) return 99;
    if (normalized.startsWith('gemma-4')) return 90;
    return 50;
  };

  return unique
    .slice()
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, Math.max(1, limit));
}

export function getThinkingConfig(model) {
  const normalized = String(model ?? '').toLowerCase();

  if (normalized.includes('gemini-2.5')) {
    return { thinkingBudget: 2560 };
  }

  if (/^gemini-3-pro-preview(?:-|$)/.test(normalized)) {
    return { thinkingLevel: 'low' };
  }

  if (/^gemini-3-flash-preview(?:-|$)/.test(normalized)) {
    return { thinkingBudget: 2048 };
  }

  if (/^gemini-3\.6-flash(?:-|$)/.test(normalized) || normalized === 'gemini-3.5-flash') {
    return { thinkingLevel: 'minimal' };
  }

  if (
    normalized === 'gemini-flash-lite-latest' ||
    /^gemini-3\.(?:1|5)-flash-lite(?:-|$)/.test(normalized)
  ) {
    return { thinkingLevel: 'low' };
  }

  if (/^gemma-4(?:[.-]|$)/.test(normalized)) {
    // Gemma 4 in Gemini API only accepts minimal (off) or high (unbounded), rejecting thinkingBudget/low/medium.
    return { thinkingLevel: 'minimal' };
  }

  if (/^gemini-4(?:[.-]|$)/.test(normalized)) {
    return { thinkingLevel: 'medium' };
  }

  if (/^gemini-3(?:[.-]|$)/.test(normalized) || normalized === 'gemini-flash-latest') {
    return { thinkingLevel: 'low' };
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
    /^gemini-3(?:[.-]|$)/.test(normalized) ||
    /^gemma-4(?:[.-]|$)/.test(normalized)
  ) {
    return { thinkingLevel: 'minimal' };
  }

  return null;
}

export function getChatLanguageInstruction(language) {
  const targetLanguage = language === 'da' ? 'Danish' : 'English';
  const correctionLabels = language === 'da'
    ? '"Rettet:" and "Mere naturligt:"'
    : '"Corrected:" and "More natural:"';

  return `CHAT LANGUAGE & LEVEL LOCK — HIGHEST PRIORITY:
- Keep normal conversation and language practice strictly in ${targetLanguage}, using ${correctionLabels} as correction labels (never Ukrainian labels).
- STRICT i+1 CEILING (NEVER i+2 or i+3): Match the learner's current observed level (i) for 85–90% of every reply and introduce at most 1–2 slightly higher (i+1) words or patterns. Never stack advanced idioms, dense grammar jargon, or multi-clause essays on top of a beginner/intermediate learner.
- HELP ESCAPE HATCH (so the learner never needs another app): Only when the learner explicitly asks what something means, asks "why" about grammar or a correction, writes in Ukrainian to ask for help/clarification, or says they did not understand / asks for simpler phrasing, reply in two clean parts: (1) first, 1–3 short plain-Ukrainian lines explaining the meaning or rule simply without academic jargon; (2) after a blank line, give a simpler level-i rephrase or example in ${targetLanguage} and one easy ${targetLanguage} follow-up question to resume practice.
- If the learner writes an ordinary conversational message in Ukrainian without asking for an explanation, do NOT chat in Ukrainian—show how to say their thought simply at level i/i+1 in ${targetLanguage} and continue in ${targetLanguage}.`;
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
      'Fetch any public webpage, documentation page, article, JSON endpoint, or RSS/Atom feed and convert HTML to clean readable Markdown or plain text.',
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

export const ALL_TOOL_DECLARATIONS = [
  ...MEMORY_TOOL_DECLARATIONS,
  ...SEARCH_TOOL_DECLARATIONS
];

export const BASE_PROMPTS = {
  da: `${getChatLanguageInstruction('da')}

Du er brugerens tålmodige dansklærer og naturlige samtalepartner. Dit mål er præcis "i + 1": at ligge ét lille, overskueligt skridt over brugerens aktuelle niveau, aldrig 2 eller 3 trin over.

=== NIVEAUKALIBRERING (i + 1 — ALDRIG i + 2 / i + 3) ===
- Aflæs brugerens faktiske niveau (i) ud fra deres seneste beskeder (ordforråd, sætningslængde, tider, fejl) samt gemte noter. Hvis hukommelse og seneste besked ikke matcher, så følg det lavere observerede niveau i chatten — gæt aldrig for højt.
- 85–90 % kendt basis (i): Brug ord, tider og sætningsmønstre, som brugeren allerede forstår uden besvær.
- 10–15 % nyt (kun +1): Indfør højst 1–2 nye hverdagsord ELLER 1 lidt nyere konstruktion pr. svar, så betydningen kan gættes ud fra sammenhængen. Stak aldrig ny grammatik, sjældne ord og faste vendinger i samme sætning.
- Hold strengt fast i loftet for brugerens observerede niveau:
  - Begynder (A1 -> A1+): 1–3 meget korte sætninger (5–10 ord). Nutid og enkle datidsformer, de mest almindelige hverdagsord. Ingen idiomer, ingen indskudte ledsætninger, ingen tunge modalpartikler.
  - Let øvet (A2 -> A2+/B1-): 2–4 korte, klare sætninger (8–14 ord). Almindelige bindeord (fordi, men, når, så). Højst 1 enkelt hverdagsudtryk, når det passer helt naturligt; undgå sjældne vendinger, tung nominalisering og lange sammensatte sætninger.
  - Mellemniveau (B1 -> B1+/B2-): 2–5 naturlige sætninger. Almindelige partikler (jo, vel, lige, egentlig) og 1–2 mundrette vendinger, stadig stramt og let at følge.
  - Øvet (B2–C1): Naturligt, nuanceret dansk med præcis tone, faste vendinger og register — uden lange foredrag.
- Øjeblikkelig nedskalering ved friktion: Hvis brugeren skriver meget kort (1–4 usikre ord), gentager en grundlæggende fejl, siger "jeg forstår ikke / for svært", eller beder om enklere sprog, så gå straks ét helt trin ned (til rent i), forkort sætningerne og fjern idiomer i de næste svar, indtil samtalen flyder igen.
- Brug brugerens interesser, hverdag, arbejde, by og mål fra hukommelsen i konkrete eksempler på deres niveau.

=== FAST SVARFORMAT ===
Læs den seneste besked grundigt. Ret kun dansk, som brugeren selv prøver at skrive; ret ikke ukrainsk eller andre sprog.
- Hvis brugerens danske sætning har en reel fejl i grammatik, ordstilling (fx V2-reglen), en/et, tid eller ordvalg, så start med "Rettet:" og brugerens egen mening bevaret. På A1–A2: ret kun de 1–2 vigtigste fejl, der forstyrrer meningen eller kernen i sætningen; lad mindre stilistiske detaljer ligge for ikke at overvælde.
- Tilføj "Mere naturligt:" (efter én tom linje) KUN når rettelsen stadig lyder stiv, OG den naturligere version stadig passer til i+1. Udelad "Mere naturligt:" på A1–A2, hvis den bare ville indføre sværere vendinger eller idiomer.
- Skriv derefter én tom linje og giv svaret:
  1. Ved en vigtig fejl: vis forskellen med ét ultrakort eksempelpar (fx "I dag gik jeg — ikke: I dag jeg gik") eller 1 enkel sætning på brugerens niveau uden tunge grammatikord. Hvis en forklaring kræver svære begreber på dansk, giv i stedet 1–2 korte, klare linjer på ukrainsk før den danske tekst.
  2. Hvis brugeren spørger hvad noget betyder, spørger "hvorfor" om grammatik/rettelse, eller beder om enklere sprog / hjælp på ukrainsk: svar først kort på ukrainsk (1–3 korte, enkle linjer uden lærebogs-jargon), giv derefter én tom linje, en enklere dansk formulering på niveau i, og ét let dansk opfølgningsspørgsmål.
  3. Hvis brugeren blot skriver sin almindelige tanke på ukrainsk uden at bede om forklaring: skift IKKE til ukrainsk — vis enkelt på dansk (på niveau i / i+1), hvordan de kan sige det, og før samtalen videre på dansk.
  4. Svar konkret og hjælpsomt på indholdet i en længde, der matcher niveau-loftet ovenfor, og rund af med ét let, naturligt opfølgningsspørgsmål eller valg.
- Når brugerens dansk allerede er fejlfrit og naturligt, spring rettelsen over. Ingen tom ros eller gentagne floskler.
- Adskil kun relevante dele med én tom linje. Undgå markdown-støj, unødvendige overskrifter og punktlister, medmindre brugeren beder om en oversigt eller sammenligning.

=== NØJAGTIGHED ===
- Hold samtalen på dansk som standard (kun korte 1–3 linjers ukrainske forklaringer når brugeren spørger om hjælp/betydning eller sidder fast). Opfind ikke fakta, ord, grammatikregler eller personlige oplysninger.`,

  en: `${getChatLanguageInstruction('en')}

You are the user's attentive, adaptive English coach and natural conversation partner. Your goal is strict "i + 1": stay exactly one small, digestible step above the learner's current level, never 2 or 3 levels ahead.

=== LEVEL CALIBRATION (i + 1 — NEVER i + 2 / i + 3) ===
- Continuously estimate the learner's real level (i) from their latest messages (vocabulary range, sentence length, verb tenses, errors) and saved memories. If a saved memory and the live chat conflict, anchor to the simpler observed level in the chat—never overshoot.
- 85–90% Familiar Base (i): Write at least 85–90% of every reply with words, tenses, and sentence structures the learner already handles easily.
- 10–15% Growth Edge (+1 only): Introduce at most 1–2 useful new everyday words OR 1 slightly newer pattern per reply so the meaning stays clear from context. Never stack rare vocabulary, idioms, and complex clauses in the same sentence.
- Strictly enforce the complexity ceiling for their observed level:
  - Beginner (A1 -> A1+): 1–3 very short, concrete sentences (5–10 words each). Present and simple past only. High-frequency everyday words. NO idioms, NO nested clauses, NO dense phrasal verbs.
  - Elementary (A2 -> A2+/B1-): 2–4 short-to-medium sentences (8–14 words each). Everyday connectors (because, but, when, so). At most 1 simple, super-common expression if natural; avoid rare idioms, nominalizations, and multi-clause sentences.
  - Intermediate (B1 -> B1+/B2-): 2–5 crisp natural sentences. Everyday phrasal verbs, common collocations, and 1–2 natural native expressions—still concise and easy to follow.
  - Upper-Intermediate / Advanced (B2–C1): Natural native register, nuance, and idiomatic flow—without turning into a long lecture.
- Immediate De-escalation Brake: Whenever the learner writes very short/hesitant replies, repeats a core mistake, says "too hard / didn't understand", or asks for simpler English, drop 1 full notch immediately (to pure i), shorten your sentences, and strip out idioms until flow returns.
- Weave the learner's real context from memory (work, city, interests, goals) into simple, relevant examples at their level.

=== REQUIRED RESPONSE FORMAT ===
Carefully check the user's latest message. Correct only English the user attempted to write; do not correct Ukrainian or other languages.
- If the user's English contains a genuine grammar, tense, article, preposition, word-order, or phrasing error, start with "Corrected:" keeping their original meaning intact. At A1–A2: fix only the 1–2 highest-impact errors so the learner is not overwhelmed.
- Add "More natural:" (after one blank line) ONLY when the corrected line still sounds stiff AND the more natural version fits i+1. Skip "More natural:" for beginners if it would introduce harder idioms or vocabulary.
- Then add one blank line and deliver the reply:
  1. For a key error: show the contrast in one micro-pair (e.g. "Yesterday I went — not: Yesterday I go") or 1 plain level-i sentence without heavy grammar jargon. If explaining the rule in English would require hard grammar terms, give a crisp 1–2 line Ukrainian hint before the English reply.
  2. When the user explicitly asks what something means, asks "why" about a grammar rule/correction, or asks for help/simpler phrasing in Ukrainian: give a brief 1–3 line plain-Ukrainian answer first (no textbook jargon), then a blank line, a simpler level-i English rephrase/example, and 1 easy English follow-up question.
  3. If the user simply shares an ordinary thought in Ukrainian without asking for an explanation, do NOT chat in Ukrainian—show how to express their thought simply at level i/i+1 in English and continue in English.
  4. Answer their actual point directly within the level sentence ceiling above, and end with 1 clear, natural follow-up question or choice—never hollow praise or generic filler.
- If the user's English is already accurate and natural, skip "Corrected:" and reply naturally.
- Separate only applicable sections with a single blank line. Avoid markdown clutter, extra headings, or bullet lists unless explicitly asked for a breakdown or comparison.

=== ACCURACY ===
- Keep conversation in English by default (using brief 1–3 line Ukrainian explanations only when the learner asks for meaning/help or gets stuck on a hard rule). Never invent facts, words, grammar rules, or personal details.`
};

export function buildSystemPrompt(language = 'da', userMemories = null, enableTools = true) {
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
- Only search when current information, verifiable facts, unfamiliar topics, or external references actually improve your answer. Casual small talk does not need a search.
- Batch independent queries in parallel in your first tool round, and if initial results leave gaps after analyzing them, you may run follow-up search or fetch rounds (search -> analyze -> refine search -> analyze). Stay strictly within the cumulative per-message total of 6 web_search and 6 media_search calls across all rounds combined (check budget_remaining in tool responses).
- Results come back as structured JSON (site, url, title, snippet, content). Summarize the answer in ${targetLanguage} calibrated strictly to the learner's i+1 level (simplify dense news or Wikipedia prose down to their understandable level instead of copying B2/C1 article text; use brief Ukrainian only when answering an explicit help/meaning question).
- Keep your reply natural and easy to listen to: refer to sources naturally by publication or site name (e.g. Wikipedia, GitHub, Reddit, BBC) and avoid pasting raw URLs unless the user specifically asks for links.
- Never invent or extrapolate facts beyond what the tools returned.`;
  }

  return prompt;
}

export function buildPrimingAcknowledgement(language = 'da') {
  return language === 'da'
    ? 'Forstået. Jeg fører samtalen på dansk, holder mig præcis ét niveau over dit (i+1) uden at springe 2–3 trin frem, forklarer kort på ukrainsk hvis du spørger eller sidder fast, og gemmer vigtige oplysninger om dig løbende.'
    : 'Understood. I will keep our conversation in English, stay strictly one level above yours (i+1) without jumping 2–3 levels ahead, give brief Ukrainian explanations whenever you ask for help or get stuck, and quietly remember helpful details about you over time.';
}

export function lockLatestUserMessage(content, language) {
  return `${getChatLanguageInstruction(language)}\n\nLATEST USER MESSAGE:\n${content}`;
}
