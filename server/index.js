// language: JavaScript, file: server/index.js, target: Node.js / Local dev proxy
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import {
  generateChatTitle,
  getConfiguredOpenAITargets,
  getSearchConfigFromEnv,
  keyRotator,
  streamChatCompletion
} from './llm.js';
import {
  MAX_CHAT_HISTORY_MESSAGES,
  compactMessagesSources,
  sanitizeAttachmentMeta,
  sanitizeAttachmentPayloads,
  sanitizeChatMemory,
  sanitizeCreatedAt,
  sanitizeMessageSources,
  sanitizeTimeZone
} from './historyCompactor.js';
import { prewarmSearchServers } from './searchRouter.js';
import {
  DEFAULT_TTS_SERVERS,
  TtsRateLimitError,
  TtsSupersededError,
  acquireUserTtsSlot,
  executeTtsBatchViaRouter,
  executeTtsSingleViaRouter,
  parseTtsServers,
  prewarmTtsServers
} from './ttsRouter.js';
import { applyMemoryTool } from './memory.js';
import {
  DEFAULT_GEMINI_MODELS,
  MAX_FACTS_PER_SCOPE,
  getQuotaUsedInWindow,
  normalizeServerQuota,
  normalizeThinkingMode
} from './modelConfig.js';
import {
  peekCachedSpeech,
  synthesizeSpeech,
  synthesizeSpeechBatch,
  VOICES
} from './tts.js';
import {
  DEFAULT_PLAYBACK_SPEEDS,
  DEFAULT_VOICES,
  isValidVoice,
  normalizePlaybackSpeeds
} from './ttsConfig.js';
import {
  resolveIpaOnly,
  resolveTranslation,
  resolveTranscriptionAndTranslation
} from './transcribe.js';
import { closeDatabase, connectDatabase, getDatabase } from './db.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const MAX_MESSAGES = MAX_CHAT_HISTORY_MESSAGES;
const MAX_MESSAGE_CHARS = 6_000;
const MAX_TOTAL_CHARS = 120_000;
const MAX_TTS_CHARS = 1_200;

app.use(cors());
app.use(express.json({ limit: '16mb' }));

const SESSION_COOKIE = 'fastlearn_session';
const SESSION_DAYS = 30;

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  const match = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

const SESSION_CACHE_TTL_MS = 30_000;
const sessionCache = new Map();
const pendingSessionLookups = new Map();

async function getAuthenticatedUser(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;

  const tokenHash = hashToken(token);
  const cached = sessionCache.get(tokenHash);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.user;
    sessionCache.delete(tokenHash);
  }

  const inFlight = pendingSessionLookups.get(tokenHash);
  if (inFlight) return inFlight;

  const lookup = (async () => {
    const db = getDatabase();
    const session = await db.collection('sessions').findOne({
      tokenHash,
      expiresAt: { $gt: new Date() }
    });
    if (!session) return null;

    const user = await db.collection('users').findOne({ googleSub: session.googleSub });
    if (user) {
      sessionCache.set(tokenHash, {
        user,
        expiresAt: Math.min(Date.now() + SESSION_CACHE_TTL_MS, new Date(session.expiresAt).getTime())
      });
    }
    return user;
  })().finally(() => {
    if (pendingSessionLookups.get(tokenHash) === lookup) {
      pendingSessionLookups.delete(tokenHash);
    }
  });

  pendingSessionLookups.set(tokenHash, lookup);
  return lookup;
}

function requireAuth(req, res, next) {
  getAuthenticatedUser(req)
    .then((user) => {
      if (!user) {
        res.status(401).json({ error: 'Sign in required' });
        return;
      }
      req.user = user;
      next();
    })
    .catch(next);
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 60 * 60}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

app.use((req, res, next) => {
  const started = Date.now();
  const id = Math.random().toString(36).slice(2, 10);

  res.on('finish', () => {
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'request',
        id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Date.now() - started
      })
    );
  });

  next();
});

function cleanString(value, maxChars) {
  return typeof value === 'string' ? value.trim().slice(0, maxChars) : '';
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => cleanString(item, 220))
    .filter(Boolean)
    .slice(0, MAX_FACTS_PER_SCOPE);
}

function parseMessages(value) {
  if (!Array.isArray(value)) throw new Error('messages must be an array');

  const cleaned = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    const content = cleanString(item.content, MAX_MESSAGE_CHARS);
    const attachments = role === 'user' ? sanitizeAttachmentPayloads(item.attachments) : [];
    if (!role || (!content && attachments.length === 0)) continue;
    const createdAt = sanitizeCreatedAt(item.createdAt);
    const entry = { role, content, ...(createdAt ? { createdAt } : {}) };
    if (attachments.length > 0) entry.attachments = attachments;
    if (role === 'assistant') {
      const sources = sanitizeMessageSources(item.sources);
      if (sources.length > 0) entry.sources = sources;
    }
    cleaned.push(entry);
  }

  if (cleaned.length === 0) throw new Error('At least one message is required');
  if (cleaned[cleaned.length - 1].role !== 'user') {
    throw new Error('The last message must be from the user');
  }

  const recent = compactMessagesSources(cleaned.slice(-MAX_MESSAGES));
  let total = recent.reduce((sum, message) => sum + message.content.length, 0);
  while (total > MAX_TOTAL_CHARS && recent.length > 1) {
    total -= recent.shift().content.length;
  }
  while (recent.length > 1 && recent[0]?.role === 'assistant') {
    recent.shift();
  }

  return compactMessagesSources(recent);
}

function parseOverflowMessages(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-24)
    .flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
      const content = cleanString(item.content, 800);
      const attachments = role === 'user' ? sanitizeAttachmentMeta(item.attachments) : [];
      if (!role || (!content && attachments.length === 0)) return [];
      return [{ role, content, ...(attachments.length > 0 ? { attachments } : {}) }];
    });
}

function parseMemories(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    global: cleanStringList(raw.global),
    da: cleanStringList(raw.da),
    en: cleanStringList(raw.en)
  };
}

async function ensureWorkspace(ownerId) {
  const db = getDatabase();
  const existing = await db.collection('workspaces').findOne({ ownerId });
  if (existing) {
    const normalizedQuota = normalizeServerQuota(existing.quota);
    if (normalizedQuota.reset) {
      const nextQuota = {
        remaining: normalizedQuota.remaining,
        limit: normalizedQuota.limit,
        resetAt: normalizedQuota.resetAt
      };
      await db.collection('workspaces').updateOne(
        { ownerId },
        { $set: { quota: nextQuota, updatedAt: new Date() } }
      );
      return { ...existing, quota: nextQuota };
    }
    return {
      ...existing,
      quota: {
        remaining: normalizedQuota.remaining,
        limit: normalizedQuota.limit,
        resetAt: normalizedQuota.resetAt
      }
    };
  }

  const initialQuota = normalizeServerQuota(null);
  const workspace = {
    ownerId,
    theme: 'dark',
    currentLanguage: 'da',
    voices: { ...DEFAULT_VOICES },
    playbackSpeeds: {
      da: [...DEFAULT_PLAYBACK_SPEEDS.da],
      en: [...DEFAULT_PLAYBACK_SPEEDS.en]
    },
    chats: [],
    messages: {},
    memories: {
      global: ['Рідна мова — українська.', 'Цінує короткі, природні відповіді без повчань і зайвих слів.'],
      da: ['Вивчає розмовну данську для повсякденного спілкування.'],
      en: ['Практикує природну англійську для роботи та подорожей.']
    },
    quota: {
      remaining: initialQuota.remaining,
      limit: initialQuota.limit,
      resetAt: initialQuota.resetAt
    },
    activeChatId: { da: null, en: null },
    updatedAt: new Date(),
    createdAt: new Date()
  };
  await db.collection('workspaces').insertOne(workspace);
  return workspace;
}

app.get('/api/auth/google/start', async (req, res, next) => {
  try {
    const clientId = process.env.VITE_GOOGLE_CLIENT_ID;
    if (!clientId) throw new Error('VITE_GOOGLE_CLIENT_ID is not configured');

    const state = randomToken();
    await getDatabase().collection('oauth_states').insertOne({
      state,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000)
    });

    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI ||
      `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      prompt: 'select_account',
      include_granted_scopes: 'true',
      state
    });

    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/google/callback', async (req, res, next) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    if (oauthError) throw new Error(req.query.error_description || oauthError);
    if (!code || !state) throw new Error('Google returned an incomplete response');

    const db = getDatabase();
    const pending = await db.collection('oauth_states').findOne({ state, expiresAt: { $gt: new Date() } });
    if (!pending) throw new Error('Google login state is invalid or expired');
    await db.collection('oauth_states').deleteOne({ _id: pending._id });

    const clientId = process.env.VITE_GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI ||
      `${req.protocol}://${req.get('host')}/api/auth/google/callback`;

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      })
    });
    if (!tokenResponse.ok) throw new Error('Google could not exchange the login code');
    const tokens = await tokenResponse.json();

    const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    if (!profileResponse.ok) throw new Error('Google could not load the account profile');
    const profile = await profileResponse.json();
    if (!profile.sub || !profile.email) throw new Error('Google profile is incomplete');

    const dbUser = await db.collection('users').findOneAndUpdate(
      { googleSub: profile.sub },
      {
        $set: {
          googleSub: profile.sub,
          name: profile.name || profile.email.split('@')[0],
          email: profile.email,
          avatar: profile.picture || '',
          updatedAt: new Date()
        },
        $setOnInsert: { createdAt: new Date() }
      },
      { upsert: true, returnDocument: 'after' }
    );

    const sessionToken = randomToken();
    await db.collection('sessions').insertOne({
      tokenHash: hashToken(sessionToken),
      googleSub: profile.sub,
      expiresAt: new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000),
      createdAt: new Date()
    });
    await ensureWorkspace(profile.sub);
    setSessionCookie(res, sessionToken);
    const appOrigin = process.env.APP_ORIGIN || 'http://localhost:3002';
    res.redirect(appOrigin);
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/me', async (req, res, next) => {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      res.json({ user: null });
      return;
    }
    const workspace = await ensureWorkspace(user.googleSub);
    res.json({
      user: {
        id: `google_${user.googleSub}`,
        name: user.name,
        email: user.email,
        avatar: user.avatar || '',
        currentLanguage: workspace.currentLanguage === 'en' ? 'en' : 'da'
      }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) {
    const tokenHash = hashToken(token);
    sessionCache.delete(tokenHash);
    await getDatabase().collection('sessions').deleteOne({ tokenHash });
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/workspace', requireAuth, async (req, res, next) => {
  try {
    const workspace = await ensureWorkspace(req.user.googleSub);
    res.json({ workspace });
  } catch (error) {
    next(error);
  }
});

app.put('/api/workspace', requireAuth, async (req, res, next) => {
  try {
    const allowed = [
      'theme',
      'currentLanguage',
      'voices',
      'playbackSpeeds',
      'chats',
      'messages',
      'memories',
      'activeChatId',
      'thinkingMode'
    ];
    const update = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
        if (key === 'thinkingMode') {
          update[key] = normalizeThinkingMode(req.body[key]);
        } else if (key === 'playbackSpeeds') {
          update[key] = normalizePlaybackSpeeds(req.body[key]);
        } else if (key === 'messages' && req.body[key] && typeof req.body[key] === 'object' && !Array.isArray(req.body[key])) {
          const compacted = {};
          for (const [chatId, list] of Object.entries(req.body[key])) {
            if (!Array.isArray(list)) continue;
            compacted[chatId] = compactMessagesSources(
              list.slice(-300).map((message) => {
                if (!message || typeof message !== 'object') return message;
                if (message.role === 'user') {
                  const attachments = sanitizeAttachmentMeta(message.attachments);
                  if (attachments.length > 0) return { ...message, attachments };
                  const copy = { ...message };
                  delete copy.attachments;
                  return copy;
                }
                if (message.role !== 'assistant') return message;
                const sources = sanitizeMessageSources(message.sources);
                if (sources.length > 0) return { ...message, sources };
                const copy = { ...message };
                delete copy.sources;
                return copy;
              })
            );
          }
          update[key] = compacted;
        } else if (key === 'chats' && Array.isArray(req.body[key])) {
          update[key] = req.body[key].slice(0, 60).map((chat) => {
            if (!chat || typeof chat !== 'object') return chat;
            const memory = sanitizeChatMemory(chat.memory);
            const hasMemory = Boolean(memory.rollingSummary || memory.notes.length > 0 || memory.compactedThroughCount);
            if (!hasMemory) {
              const copy = { ...chat };
              delete copy.memory;
              return copy;
            }
            return { ...chat, memory };
          });
        } else {
          update[key] = req.body[key];
        }
      }
    }
    update.updatedAt = new Date();
    await getDatabase().collection('workspaces').updateOne(
      { ownerId: req.user.googleSub },
      { $set: update },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/health', (_req, res) => {
  const searchConfig = getSearchConfigFromEnv();
  const openAiTargets = getConfiguredOpenAITargets();
  const hasGemini = keyRotator.totalKeys > 0;
  const geminiModels = (process.env.GEMINI_MODELS || DEFAULT_GEMINI_MODELS)
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const providers = [
    ...(hasGemini ? ['Google Gemini'] : []),
    ...openAiTargets.map((target) => target.label)
  ];
  const models = [
    ...(hasGemini ? geminiModels : []),
    ...openAiTargets.flatMap((target) => target.models.map((model) => `${target.id}:${model}`))
  ];
  const configured = providers.length > 0;
  const ttsServers = parseTtsServers(process.env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
  const ttsApiKey = (process.env.EDGE_TTS_API_KEY || process.env.SEARXNG_API_KEY || '').trim();
  void prewarmSearchServers(searchConfig.servers, { apiKey: searchConfig.apiKey });
  void prewarmTtsServers(ttsServers, { apiKey: ttsApiKey });
  res.json({
    status: configured ? 'online' : 'degraded',
    server: 'Express',
    provider: providers.join(', ') || 'Google Gemini',
    providers,
    models: configured ? models : geminiModels,
    configured,
    searchServers: searchConfig.servers,
    ttsServers: ['local', ...ttsServers],
    voices: VOICES
  });
});

app.post('/api/chat', requireAuth, async (req, res) => {
  let messages;
  let memories;

  try {
    messages = parseMessages(req.body?.messages);
    memories = parseMemories(req.body?.memories);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return;
  }

  const language = req.body?.language === 'en' ? 'en' : 'da';
  const timeZone = sanitizeTimeZone(req.body?.timeZone);
  const chatMemory = sanitizeChatMemory(req.body?.chatMemory);
  const overflowMessages = parseOverflowMessages(req.body?.overflowMessages);
  const chatFiles = Array.isArray(req.body?.chatFiles) ? req.body.chatFiles : [];
  const activeChatId = typeof req.body?.activeChatId === 'string' ? req.body.activeChatId.trim().slice(0, 80) : '';
  const thinkingMode = normalizeThinkingMode(req.body?.thinkingMode);

  const workspace = await ensureWorkspace(req.user.googleSub);
  const pastChats = Array.isArray(workspace.chats) ? workspace.chats : [];
  const quota = normalizeServerQuota(workspace.quota);
  if (quota.remaining <= 0) {
    res.status(429).json({ error: 'Добовий ліміт повідомлень вичерпано' });
    return;
  }
  const usedInWindow = getQuotaUsedInWindow(quota);

  if (keyRotator.totalKeys === 0 && getConfiguredOpenAITargets().length === 0) {
    res.status(503).json({ error: 'AI is not configured. Add GEMINI_API_KEYS (or GROQ_API_KEYS / OPENROUTER_API_KEYS) to .env.' });
    return;
  }

  let closed = false;
  res.on('close', () => {
    closed = true;
  });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (payload) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    await streamChatCompletion({
      messages,
      language,
      timeZone,
      userMemories: memories,
      chatMemory,
      overflowMessages,
      chatFiles,
      pastChats,
      activeChatId,
      thinkingMode,
      usedInWindow,
      enableTools: true,
      onToken: (token) => send({ token }),
      onSearch: (event) => send({ search: event }),
      onSources: (sources) => {
        if (Array.isArray(sources) && sources.length > 0) send({ sources });
      },
      onStatus: (status) => send({ status }),
      onChatMemory: (event) => send({ chatMemory: event }),
      onFileRefs: (refs) => {
        if (Array.isArray(refs) && refs.length > 0) send({ fileRefs: refs });
      },
      onMeta: (meta) => send({ meta }),
      onToolCall: async (name, args) => {
        const latestWorkspace = await ensureWorkspace(req.user.googleSub);
        const result = applyMemoryTool(parseMemories(latestWorkspace.memories), name, args);
        if (result.event) {
          await getDatabase().collection('workspaces').updateOne(
            { ownerId: req.user.googleSub },
            { $set: { memories: result.memories, updatedAt: new Date() } },
            { upsert: true }
          );
        }
        if (result.event) send({ memory: result.event });
        return result.result;
      },
      onDone: async () => {
        const nextQuota = {
          remaining: Math.max(0, quota.remaining - 1),
          limit: quota.limit,
          resetAt: quota.resetAt
        };
        await getDatabase().collection('workspaces').updateOne(
          { ownerId: req.user.googleSub },
          { $set: { quota: nextQuota, updatedAt: new Date() } },
          { upsert: true }
        ).catch(() => {});
        if (closed || res.writableEnded) return;
        res.write('data: [DONE]\n\n');
        res.end();
      },
      onError: (error) => {
        console.error('[chat] stream failed', error.message);
        send({ error: error.message });
        if (!res.writableEnded) res.end();
      }
    });
  } catch (error) {
    console.error('[chat] handler failed', error);
    send({ error: error.message || 'Chat request failed' });
    if (!res.writableEnded) res.end();
  }
});

function waitForResponseDrain(response) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      response.removeListener('drain', onDrain);
      response.removeListener('close', onClose);
      response.removeListener('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Client disconnected during speech playback'));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };

    response.once('drain', onDrain);
    response.once('close', onClose);
    response.once('error', onError);
  });
}

app.get('/api/tts', requireAuth, async (req, res) => {
  const text = cleanString(req.query.text, MAX_TTS_CHARS);
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }

  const language = req.query.lang === 'en' ? 'en' : 'da';
  const rawSpeed = Number.parseFloat(req.query.speed ?? '1');
  const speed = Number.isFinite(rawSpeed) ? Math.max(0.4, Math.min(1.5, rawSpeed)) : 1;
  const voice = typeof req.query.voice === 'string' ? req.query.voice : null;

  if (voice && !isValidVoice(language, voice)) {
    res.status(400).json({ error: 'Unknown voice for this language' });
    return;
  }

  const cached = peekCachedSpeech(text, language, speed, voice);
  if (cached?.buffer) {
    const cacheable = !String(cached.source || '').startsWith('bing-http');
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', cacheable ? 'public, max-age=86400' : 'no-store');
    res.setHeader('x-fastlearn-tts-source', `${cached.source || 'edge'}-cache`);
    res.send(cached.buffer);
    return;
  }

  const ttsServers = parseTtsServers(process.env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
  const ttsApiKey = (process.env.EDGE_TTS_API_KEY || process.env.SEARXNG_API_KEY || '').trim();
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  try {
    const started = Date.now();
    await acquireUserTtsSlot({
      userId: req.user?.googleSub || 'anonymous',
      signal: controller.signal
    });

    const routed = await executeTtsSingleViaRouter({
      text,
      language,
      speed,
      voice: voice || '',
      servers: ttsServers,
      apiKey: ttsApiKey,
      signal: controller.signal,
      synthesizeLocal: async () => {
        const local = await synthesizeSpeech(text, language, speed, voice);
        return {
          audio: new Uint8Array(local.buffer),
          source: local.source,
          cacheable: !local.source.startsWith('bing-http')
        };
      }
    });
    if (res.destroyed || res.writableEnded) return;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', routed.cacheable ? 'public, max-age=86400' : 'no-store');
    res.setHeader('x-fastlearn-tts-source', routed.source);
    res.send(Buffer.from(routed.audio));
    console.log(JSON.stringify({
      at: new Date().toISOString(),
      event: 'tts_ok',
      node: routed.node,
      source: routed.source,
      language,
      chars: text.length,
      bytes: routed.audio.byteLength,
      ms: Date.now() - started
    }));
  } catch (error) {
    if (error instanceof TtsSupersededError) {
      if (!res.headersSent) {
        res.setHeader('x-fastlearn-tts-superseded', '1');
        res.status(409).json({ error: error.message, superseded: true });
      }
      return;
    }
    if (controller.signal.aborted || error?.name === 'AbortError') {
      return;
    }
    if (error instanceof TtsRateLimitError) {
      if (!res.headersSent) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        res.status(429).json({ error: error.message, retryAfterMs: error.retryAfterMs });
      }
      return;
    }
    console.error('[tts] synthesis failed', error.message);
    if (!res.headersSent) {
      res.status(502).json({ error: 'Speech synthesis is unavailable right now' });
    } else if (!res.destroyed) {
      res.end();
    }
  } finally {
    res.removeListener('close', onClose);
  }
});

app.post('/api/tts/batch', requireAuth, async (req, res) => {
  const text = cleanString(req.body?.text, MAX_TTS_CHARS);
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }

  const language = req.body?.lang === 'en' ? 'en' : 'da';
  const voice = typeof req.body?.voice === 'string' && req.body.voice.trim() ? req.body.voice.trim() : null;
  if (voice && !isValidVoice(language, voice)) {
    res.status(400).json({ error: 'Unknown voice for this language' });
    return;
  }

  const rawSpeeds = Array.isArray(req.body?.speeds) ? req.body.speeds : [1, 0.7, 0.5];
  const speeds = Array.from(
    new Set(
      rawSpeeds
        .map((item) => {
          const val = Number.parseFloat(item);
          return Number.isFinite(val) ? Math.max(0.4, Math.min(1.5, val)) : 1;
        })
        .slice(0, 3)
    )
  );
  if (speeds.length === 0) {
    res.status(400).json({ error: 'speeds must not be empty' });
    return;
  }

  const cachedHits = [];
  const missingSpeeds = [];
  for (const speed of speeds) {
    const cached = peekCachedSpeech(text, language, speed, voice);
    if (cached?.buffer) {
      cachedHits.push({ speed, buffer: cached.buffer, source: `${cached.source || 'edge'}-cache` });
    } else {
      missingSpeeds.push(speed);
    }
  }

  const ttsServers = parseTtsServers(process.env.EDGE_TTS_URLS ?? DEFAULT_TTS_SERVERS);
  const ttsApiKey = (process.env.EDGE_TTS_API_KEY || process.env.SEARXNG_API_KEY || '').trim();
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  try {
    if (missingSpeeds.length > 0) {
      await acquireUserTtsSlot({
        userId: req.user?.googleSub || 'anonymous',
        signal: controller.signal
      });
    }

    if (res.destroyed || res.writableEnded) return;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');

    for (const hit of cachedHits) {
      if (res.destroyed) return;
      res.write(`${JSON.stringify({
        speed: hit.speed,
        audioBase64: hit.buffer.toString('base64'),
        source: hit.source
      })}\n`);
    }

    if (missingSpeeds.length > 0) {
      const failed = await executeTtsBatchViaRouter({
        text,
        language,
        speeds: missingSpeeds,
        voice: voice || '',
        servers: ttsServers,
        apiKey: ttsApiKey,
        signal: controller.signal,
        synthesizeLocalBatch: async (requestedSpeeds, emitVariant) =>
          synthesizeSpeechBatch(text, language, requestedSpeeds, voice, async ({ speed, buffer, source }) => {
            await emitVariant({ speed, audio: new Uint8Array(buffer), source, voice: voice || '' });
          }),
        onVariant: async ({ speed, audio, source }) => {
          if (res.destroyed) return;
          const line = JSON.stringify({
            speed,
            audioBase64: Buffer.from(audio).toString('base64'),
            source
          });
          res.write(`${line}\n`);
        }
      });

      for (const speed of failed) {
        if (res.destroyed) break;
        res.write(`${JSON.stringify({ speed, error: 'Speech synthesis is unavailable right now' })}\n`);
      }
    }
  } catch (error) {
    if (error instanceof TtsSupersededError) {
      if (!res.headersSent) {
        res.setHeader('x-fastlearn-tts-superseded', '1');
        res.status(409).json({ error: error.message, superseded: true });
      }
      return;
    }
    if (controller.signal.aborted || error?.name === 'AbortError') {
      return;
    }
    console.error('[tts] batch synthesis failed', error.message);
  } finally {
    res.removeListener('close', onClose);
    if (res.headersSent && !res.destroyed) res.end();
    else if (!res.headersSent && !res.writableEnded) res.end();
  }
});

app.post('/api/transcribe', requireAuth, async (req, res) => {
  const text = cleanString(req.body?.text, 500);
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }

  if (req.body?.lang !== 'da' && req.body?.lang !== 'en') {
    res.status(400).json({ error: 'lang must be "da" or "en"' });
    return;
  }

  const userLang =
    typeof req.body?.userLang === 'string' && /^[a-z]{2}$/.test(req.body.userLang)
      ? req.body.userLang
      : 'uk';

  try {
    const result = await resolveTranscriptionAndTranslation(text, req.body.lang, userLang);
    res.json(result);
  } catch (error) {
    console.error('[transcribe] failed', error.message);
    res.status(502).json({ error: error.message || 'Translation is unavailable right now' });
  }
});

app.post('/api/translate', requireAuth, async (req, res) => {
  const text = cleanString(req.body?.text, 500);
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (req.body?.lang !== 'da' && req.body?.lang !== 'en') {
    res.status(400).json({ error: 'lang must be "da" or "en"' });
    return;
  }

  const userLang =
    typeof req.body?.userLang === 'string' && /^[a-z]{2}$/.test(req.body.userLang)
      ? req.body.userLang
      : 'uk';
  try {
    const translation = await resolveTranslation(text, req.body.lang, userLang);
    res.json({ original: text, translation, sourceLang: req.body.lang, userLang });
  } catch (error) {
    console.error('[translate] failed', error.message);
    res.status(502).json({ error: error.message || 'Translation is unavailable right now' });
  }
});

app.post('/api/ipa', requireAuth, async (req, res) => {
  const text = cleanString(req.body?.text, 500);
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (req.body?.lang !== 'da' && req.body?.lang !== 'en') {
    res.status(400).json({ error: 'lang must be "da" or "en"' });
    return;
  }

  try {
    const ipa = await resolveIpaOnly(text, req.body.lang);
    res.json({ ipa, sourceLang: req.body.lang });
  } catch (error) {
    console.error('[ipa] lookup failed', error.message);
    res.status(502).json({ error: error.message || 'Pronunciation is unavailable right now' });
  }
});

app.post('/api/title', requireAuth, async (req, res) => {
  const message = cleanString(req.body?.message, 500);
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }

  const language = req.body?.language === 'en' ? 'en' : 'da';
  const timeZone = sanitizeTimeZone(req.body?.timeZone);
  const chatMemory = sanitizeChatMemory(req.body?.chatMemory);
  const overflowMessages = parseOverflowMessages(req.body?.overflowMessages);

  try {
    const title = await generateChatTitle({ message, language });
    res.json({ title });
  } catch (error) {
    console.error('[title] failed', error.message);
    const fallback = message.slice(0, 35).trim();
    res.json({ title: fallback.charAt(0).toUpperCase() + fallback.slice(1) });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

app.use((error, _req, res, _next) => {
  console.error('[server] unhandled error', error);
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(error.status || 500).json({ error: error.message || 'Unexpected server error' });
});

async function start() {
  await connectDatabase();
  console.log('[FastLearn] MongoDB connected');

  const server = app.listen(PORT, () => {
    console.log(`[FastLearn] local API listening on http://localhost:${PORT}`);
    if (keyRotator.totalKeys === 0) {
      console.warn('[FastLearn] GEMINI_API_KEYS is empty — /api/chat will return 503');
    }
  });

  server.on('error', (error) => {
    console.error('[FastLearn] server error', error);
  });

  const shutdown = async () => {
    server.close();
    await closeDatabase();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

start().catch((error) => {
  console.error('[FastLearn] startup failed', error);
  process.exit(1);
});
