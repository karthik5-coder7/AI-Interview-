const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');
const { TextDecoder } = require('util');

/* =================================
   ENVIRONMENT CONFIGURATION
================================= */

dotenv.config({
  path: path.resolve(__dirname, '../.env'),
});

console.log('NVIDIA key loaded:', !!process.env.NVIDIA_API_KEY);

const app = express();

/* =================================
   MIDDLEWARE
================================= */

app.use(
  cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  }),
);

app.use(express.json({ limit: '1mb' }));

/* =================================
   NVIDIA CONFIGURATION
================================= */

const NVIDIA_URL =
  process.env.NVIDIA_URL ||
  'https://integrate.api.nvidia.com/v1/chat/completions';

const NVIDIA_MODELS_URL =
  process.env.NVIDIA_MODELS_URL ||
  'https://integrate.api.nvidia.com/v1/models';

/*
 * MODEL CHOICE
 *
 * NVIDIA retires models regularly, and a retired model fails every single
 * request with a "reached its end of life" error. So instead of hardcoding
 * an id that will eventually die, we ask the API which models this key can
 * actually use and pick the best available one.
 *
 * Set NVIDIA_MODEL to force a specific model.
 */

const MODEL_OVERRIDE = process.env.NVIDIA_MODEL || '';

const MODEL_PREFERENCE = [
  'meta/llama-3.3-70b-instruct',
  'nvidia/llama-3.3-nemotron-super-49b-v1',
  'meta/llama-3.1-70b-instruct',
  'meta/llama-3.1-8b-instruct',
  'qwen/qwen2.5-7b-instruct',
  'mistralai/mistral-7b-instruct-v0.3',
  'openai/gpt-oss-120b',
];

/*
 * Models that cannot answer interview questions. Listing the key's models
 * includes speech, translation and embedding endpoints, so they are dropped
 * before anything is chosen.
 */
const NON_CHAT_HINTS = [
  'embed',
  'rerank',
  'guard',
  'cosmos',
  'esm',
  'molmim',
  'diffusion',
  'safety',
  'retriever',
  'translate',
  'asr',
  'tts',
  'parakeet',
  'riva',
  'whisper',
  'ocr',
  'deplot',
  'neva',
  'vision',
  'vlm',
  'clip',
  'barcode',
  'sentiment',
  'topic',
];

/*
 * General purpose chat families, used to rank whatever the key can use so a
 * specialised endpoint is never picked over a real chat model.
 */
const CHAT_FAMILY_HINTS = [
  'llama',
  'nemotron',
  'mistral',
  'mixtral',
  'qwen',
  'gemma',
  'phi-',
  'deepseek',
  'granite',
  'gpt-oss',
  'command',
  'jamba',
  'olmo',
  'seallm',
  'bielik',
  'solar',
  'minitron',
];

function modelScore(id) {
  const lower = id.toLowerCase();

  let score = 0;

  if (CHAT_FAMILY_HINTS.some(hint => lower.includes(hint))) {
    score += 100;
  }

  if (lower.includes('instruct') || lower.includes('-it') || lower.includes('chat')) {
    score += 20;
  }

  /*
   * Prefer models built for low latency, and push reasoning models down:
   * they answer slowly and can spend the whole budget thinking, returning
   * no answer at all.
   */
  if (/(flash|lightning|nano|mini|small|turbo|instant|air)/.test(lower)) {
    score += 30;
  }

  if (lower.includes('reasoning')) {
    score -= 60;
  }

  if (lower.includes('code') && !lower.includes('instruct')) {
    score -= 10;
  }

  return score;
}

/*
 * MODEL PROBE
 *
 * Being listed by the API is not a promise that a model works: some answer
 * slowly, some return an empty message. Probing means the app serves from a
 * model that has actually replied, instead of failing on every request.
 */

const PROBE_TIMEOUT_MS = Number(process.env.AI_PROBE_TIMEOUT_MS) || 8000;

const PROBE_CANDIDATES = 6;

async function probeModel(model, options = {}) {
  const controller = new AbortController();

  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const response = await fetch(NVIDIA_URL, {
      method: 'POST',
      signal: controller.signal,

      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
      },

      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: 'In one short sentence, what is a Java interface?',
          },
        ],
        temperature: 0,
        max_tokens: 120,

        ...(options.skipThoughtKwargs
          ? {}
          : { chat_template_kwargs: NO_THINKING }),
      }),
    });

    if (!response.ok) {
      return false;
    }

    const data = await response.json().catch(() => null);

    const message = data?.choices?.[0]?.message;

    const content = message?.content;

    const reasoning = message?.reasoning_content;

    /*
     * A model only passes if it answers directly: real text in content and
     * nothing spent on reasoning. A model that thinks first is far too slow
     * to sit in front of every interview question.
     */
    return (
      typeof content === 'string' &&
      content.trim().length > 0 &&
      !(typeof reasoning === 'string' && reasoning.trim().length > 0)
    );
  } catch (error) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function pickWorkingModel(ordered) {
  for (const model of ordered.slice(0, PROBE_CANDIDATES)) {
    if (await probeModel(model)) {
      console.log(`[models] probe ok: ${model}`);

      return model;
    }

    console.warn(`[models] probe failed: ${model}`);
  }

  return ordered[0];
}

let modelState = null;

function requireKey() {
  if (!process.env.NVIDIA_API_KEY) {
    throw new Error('NVIDIA API key is not configured.');
  }
}

function currentModel() {
  return modelState?.active || MODEL_OVERRIDE || 'resolving';
}

function isModelUnavailable(error) {
  const message = String(error?.message || '').toLowerCase();

  return (
    error?.status === 404 ||
    message.includes('end of life') ||
    message.includes('no longer available') ||
    message.includes('not found') ||
    message.includes('unknown model') ||
    message.includes('invalid model') ||
    message.includes('does not exist') ||
    message.includes('returned no answer')
  );
}

async function resolveModels() {
  if (MODEL_OVERRIDE) {
    modelState = { active: MODEL_OVERRIDE, list: [MODEL_OVERRIDE] };

    return modelState;
  }

  if (modelState) {
    return modelState;
  }

  try {
    const response = await fetch(NVIDIA_MODELS_URL, {
      headers: {
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
      },
    });

    const data = await response.json().catch(() => null);

    const ids = (data?.data || [])
      .map(model => model?.id)
      .filter(Boolean)
      .filter(id => !NON_CHAT_HINTS.some(hint => id.toLowerCase().includes(hint)));

    const preferred = MODEL_PREFERENCE.filter(id => ids.includes(id));

    const rest = ids
      .filter(id => !preferred.includes(id))
      .sort((a, b) => modelScore(b) - modelScore(a) || a.localeCompare(b));

    const ordered = [...preferred, ...rest];

    if (!ordered.length) {
      throw new Error('No chat model is available for this key.');
    }

    const active = await pickWorkingModel(ordered);

    modelState = { active, list: ordered };

    console.log(`[models] using ${active} (${ordered.length} available)`);
  } catch (error) {
    console.error('[models] discovery failed:', error?.message || error);

    /*
     * Discovery is only an optimisation. Fall back to the preference
     * list so a temporary listing failure cannot break the app.
     */
    modelState = { active: '', list: MODEL_PREFERENCE };
  }

  return modelState;
}

/*
 * Runs the request against the active model, moving to the next one when a
 * model has been retired.
 */
async function withModelFallback(callModel) {
  const state = await resolveModels();

  const order = [state.active, ...state.list.filter(id => id !== state.active)]
    .filter(Boolean)
    .slice(0, 4);

  let lastError;

  for (const model of order) {
    try {
      const value = await callModel(model);

      state.active = model;

      return value;
    } catch (error) {
      lastError = error;

      if (!isModelUnavailable(error)) {
        throw error;
      }

      console.warn(`[models] ${model} unavailable, trying next`);
    }
  }

  if (String(lastError?.message || '').includes('no answer')) {
    throw new Error(
      'No suitable AI model is available for this key right now.',
    );
  }

  throw lastError || new Error('No AI model is available for this key.');
}

async function askNvidia(prompt, options = {}) {
  requireKey();

  return withModelFallback(model => callNvidia(model, prompt, options));
}

async function askNvidiaStream(prompt, options, onDelta) {
  requireKey();

  return withModelFallback(model =>
    callNvidiaStream(model, prompt, options, onDelta),
  );
}

/*
 * How long we wait for the AI before giving up.
 * Without this a stalled request can hang for a very long time.
 */
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 90000;

/*
 * Streaming replies take longer than a single blocking reply because
 * the model writes the whole answer out, so they get their own limit.
 */
const AI_STREAM_TIMEOUT_MS = Number(process.env.AI_STREAM_TIMEOUT_MS) || 150000;

/*
 * Some NIM deployments are thinking models: they can spend the whole token
 * budget on a hidden reasoning channel and return an empty answer. Ask them
 * not to, so the budget goes on the answer itself.
 */
const NO_THINKING = { enable_thinking: false };

/* =================================
   SMALL IN-MEMORY CACHE
================================= */

const CACHE_LIMIT = 300;

const CACHE_TTL_MS = 30 * 60 * 1000;

const answerCache = new Map();

const inFlight = new Map();

function readCache(key) {
  const entry = answerCache.get(key);

  if (!entry) {
    return undefined;
  }

  if (Date.now() - entry.time > CACHE_TTL_MS) {
    answerCache.delete(key);

    return undefined;
  }

  return entry.value;
}

function writeCache(key, value) {
  if (answerCache.size >= CACHE_LIMIT) {
    const oldest = answerCache.keys().next().value;

    if (oldest !== undefined) {
      answerCache.delete(oldest);
    }
  }

  answerCache.set(key, { value, time: Date.now() });
}

/*
 * If the same request is already running, share it instead of
 * sending a duplicate call to the AI.
 */
function dedupe(key, factory) {
  const running = inFlight.get(key);

  if (running) {
    return running;
  }

  const promise = factory().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, promise);

  return promise;
}

/* =================================
   NVIDIA AI FUNCTION
================================= */

async function callNvidia(model, prompt, options = {}) {
  const { maxTokens = 700, temperature = 0.2 } = options;

  const controller = new AbortController();

  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  try {
    const response = await fetch(NVIDIA_URL, {
      method: 'POST',
      signal: controller.signal,

      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
      },

      body: JSON.stringify({
        model,

        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],

        temperature,
        max_tokens: maxTokens,

        ...(options.skipThoughtKwargs
          ? {}
          : { chat_template_kwargs: NO_THINKING }),
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      /*
       * Not every deployment accepts the thinking hint. Drop it and try
       * again rather than failing a request that would otherwise work.
       */
      if (
        response.status === 400 &&
        !options.skipThoughtKwargs &&
        /chat_template|unknown|unexpected/i.test(JSON.stringify(data || ''))
      ) {
        return callNvidia(model, prompt, {
          ...options,
          skipThoughtKwargs: true,
        });
      }

      console.error('NVIDIA API error:', JSON.stringify(data, null, 2));

      const apiError = new Error(
        data?.error?.message ||
          data?.message ||
          data?.detail ||
          'NVIDIA API request failed',
      );

      apiError.status = response.status;

      throw apiError;
    }

    const message = data?.choices?.[0]?.message;

    /*
     * Only the answer channel is usable. reasoning_content is the model
     * thinking out loud ("The user wants me to..."), which must never be
     * shown as an interview question, so an empty answer counts as a
     * failure and the next model is tried.
     */
    const answer = message?.content;

    /*
     * The model is a reasoning model. When the budget is too small it
     * can be spent entirely on reasoning and return no answer at all.
     * Retry once with more room instead of failing the request.
     */
    if (!answer || !answer.trim()) {
      if (maxTokens < 4000) {
        return callNvidia(model, prompt, {
          ...options,
          maxTokens: maxTokens * 2,
        });
      }

      throw new Error('NVIDIA returned no answer.');
    }

    return answer;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('The AI took too long to respond. Please try again.');
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/*
 * The AI is told to return JSON, but it sometimes wraps it in text,
 * fences or a short sentence. Pull the object out instead of failing.
 */
function extractJson(text) {
  const cleaned = String(text)
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (e) {
    // Fall through and try to find the object.
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');

  if (start !== -1 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }

  throw new Error('AI did not return valid JSON.');
}

/* =================================
   PROMPTS
================================= */

function questionPrompt({ category, difficulty, customTopic }) {
  return `
You are an expert technical interviewer.

Generate ONE interview question.

Category: ${category || 'General'}
Difficulty: ${difficulty || 'Medium'}
Custom Topic: ${customTopic || 'None'}

Rules:
- Ask exactly one interview question.
- Make it appropriate for the selected difficulty.
- If a custom topic is provided, focus on that topic.
- If no custom topic is provided, use the selected category.
- Make the question useful for a real technical interview.
- Do not use Markdown.
- Do not use ## or ###.
- Do not use **.
- Do not use code fences.
- Start your reply with the question itself, without any introduction.

Return only the question.
`;
}

function correctAnswerPrompt({
  category,
  difficulty,
  customTopic,
  question,
}) {
  return `
You are an expert technical interviewer.

Generate the correct and ideal answer for this interview question.

Category: ${category || 'General'}
Difficulty: ${difficulty || 'Medium'}
Custom Topic: ${customTopic || 'None'}

Question:
${question}

Requirements:
- Give a clear and accurate interview-quality answer.
- Explain the important concepts.
- Include examples when useful.
- Match the requested difficulty.
- Do not use Markdown headings.
- Do not use ## or ###.
- Do not use **.
- Do not use code fences.
- Start your reply with the answer itself, without any introduction.
- Return only the answer.
`;
}

/*
 * The streamed review uses one labelled line per fact so the screen can
 * fill in while the model is still writing.
 */
function reviewLinesPrompt({
  category,
  difficulty,
  customTopic,
  question,
  candidateAnswer,
  correctAnswer,
}) {
  return `
You are an expert technical interviewer.

Evaluate the candidate's answer.

Category: ${category || 'General'}
Difficulty: ${difficulty || 'Medium'}
Custom Topic: ${customTopic || 'None'}

Question:
${question}

Candidate Answer:
${candidateAnswer}

Ideal Answer:
${correctAnswer || 'Not provided'}

Reply using ONLY these lines, one per line, and nothing else:

SCORE: <number from 0 to 10>
RATING: <short rating such as Excellent, Good or Needs Improvement>
STRENGTH: <one specific strength>
STRENGTH: <one specific strength>
WEAKNESS: <one specific weakness>
WEAKNESS: <one specific weakness>
TOPIC: <one topic to improve>
RECOMMENDED: <one recommended topic to practise>
FEEDBACK: <two or three sentences of feedback>

Rules:
- Put SCORE on the first line.
- Write at least two STRENGTH lines and two WEAKNESS lines.
- Every line must start with its label followed by a colon.
- Do not use Markdown, bullets, numbering or code fences.
- Write nothing before the first line or after the last line.
- Keep every value short so the reply stays fast.
`;
}

function answerCacheKey({ question, category, difficulty, customTopic }) {
  return JSON.stringify([
    'correct-answer',
    String(question || '').trim(),
    category || 'General',
    difficulty || 'Medium',
    customTopic || '',
  ]);
}

/* =================================
   STREAMING HELPERS
================================= */

function openStream(res) {
  res.status(200);

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');

  // Stop proxies from buffering the stream until it finishes.
  res.setHeader('X-Accel-Buffering', 'no');

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }
}

function writeEvent(res, event) {
  if (res.writableEnded) {
    return;
  }

  res.write(`${JSON.stringify(event)}\n`);
}

/* =================================
   NVIDIA STREAMING FUNCTION
================================= */

async function callNvidiaStream(model, prompt, options, onDelta) {
  const { maxTokens = 700, temperature = 0.2 } = options;

  const controller = new AbortController();

  const timer = setTimeout(() => controller.abort(), AI_STREAM_TIMEOUT_MS);

  const decoder = new TextDecoder();

  let full = '';

  try {
    const response = await fetch(NVIDIA_URL, {
      method: 'POST',
      signal: controller.signal,

      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`,
      },

      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
        temperature,
        max_tokens: maxTokens,
        stream: true,

        ...(options.skipThoughtKwargs
          ? {}
          : { chat_template_kwargs: NO_THINKING }),
      }),
    });

    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => null);

      if (
        response.status === 400 &&
        !options.skipThoughtKwargs &&
        /chat_template|unknown|unexpected/i.test(JSON.stringify(data || ''))
      ) {
        return callNvidiaStream(
          model,
          prompt,
          { ...options, skipThoughtKwargs: true },
          onDelta,
        );
      }

      throw new Error(
        data?.error?.message ||
          data?.message ||
          data?.detail ||
          `NVIDIA API request failed (${response.status})`,
      );
    }

    let buffer = '';

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });

      let newline;

      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();

        buffer = buffer.slice(newline + 1);

        if (!line.startsWith('data:')) {
          continue;
        }

        const payload = line.slice(5).trim();

        if (!payload || payload === '[DONE]') {
          continue;
        }

        let parsed;

        try {
          parsed = JSON.parse(payload);
        } catch (e) {
          continue;
        }

        const choiceDelta = parsed?.choices?.[0]?.delta;

        /* Reasoning is the model thinking out loud: never show it. */
        const delta = choiceDelta?.content;

        if (delta) {
          full += delta;

          onDelta(delta);
        }
      }
    }

    if (!full.trim()) {
      throw new Error('NVIDIA returned no answer.');
    }

    return full;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('The AI took too long to respond. Please try again.');
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* =================================
   HEALTH CHECK
================================= */

app.get('/', (req, res) => {
  res.json({
    status: 'success',
    message: 'AI Interview backend is running!',
    model: currentModel(),
  });
});

/*
 * The frontend calls this when it opens so the free hosting instance
 * is awake before the first real request (cold starts are slow).
 */
app.get('/warmup', (req, res) => {
  res.json({
    status: 'awake',
    model: currentModel(),
    availableModels: modelState?.list?.length || 0,
  });
});

/*
 * The chat models this deployment can use, in the order they would be
 * tried. Handy for checking which model is actually being used and for
 * pinning one with the NVIDIA_MODEL environment variable.
 */
app.get('/models', async (req, res) => {
  try {
    requireKey();

    const state = await resolveModels();

    res.json({ active: currentModel(), models: state.list });
  } catch (error) {
    res.status(500).json({ error: error?.message || 'Failed to list models' });
  }
});

/* =================================
   GENERATE QUESTION
================================= */

app.post('/generate-question', async (req, res) => {
  const startedAt = Date.now();

  try {
    const { category, difficulty, customTopic } = req.body || {};

    const prompt = questionPrompt({ category, difficulty, customTopic });

    /*
     * A question is short, so a small budget finishes much faster
     * than the generic 1200 used before.
     */
    const question = await askNvidia(prompt, { maxTokens: 1200 });

    console.log(`[generate-question] ${Date.now() - startedAt}ms`);

    res.json({
      question: question.trim(),
    });
  } catch (error) {
    console.error('GENERATE QUESTION ERROR:', error?.message || error);

    res.status(500).json({
      error: error?.message || 'Failed to generate question',
    });
  }
});

/* =================================
   GENERATE CORRECT ANSWER
================================= */

app.post('/generate-correct-answer', async (req, res) => {
  const startedAt = Date.now();

  try {
    const { category, difficulty, customTopic, question } = req.body || {};

    if (!question || !question.trim()) {
      return res.status(400).json({
        error: 'Question is required',
      });
    }

    const cacheKey = answerCacheKey({
      question,
      category,
      difficulty,
      customTopic,
    });

    const cached = readCache(cacheKey);

    if (cached) {
      console.log(`[generate-correct-answer] cache hit ${Date.now() - startedAt}ms`);

      return res.json({ answer: cached, cached: true });
    }

    const prompt = correctAnswerPrompt({
      category,
      difficulty,
      customTopic,
      question,
    });

    const answer = await dedupe(cacheKey, () =>
      askNvidia(prompt, { maxTokens: 2000 }),
    );

    const trimmed = answer.trim();

    writeCache(cacheKey, trimmed);

    console.log(`[generate-correct-answer] ${Date.now() - startedAt}ms`);

    res.json({
      answer: trimmed,
    });
  } catch (error) {
    console.error('GENERATE CORRECT ANSWER ERROR:', error?.message || error);

    res.status(500).json({
      error: error?.message || 'Failed to generate correct answer',
    });
  }
});

/* =================================
   REVIEW ANSWER
================================= */

app.post('/review-answer', async (req, res) => {
  const startedAt = Date.now();

  try {
    const {
      category,
      difficulty,
      customTopic,
      question,
      candidateAnswer,
      correctAnswer,
    } = req.body || {};

    if (!question || !candidateAnswer) {
      return res.status(400).json({
        error: 'Question and candidate answer are required',
      });
    }

    const prompt = `
You are an expert technical interviewer.

Evaluate the candidate's answer.

Category: ${category || 'General'}
Difficulty: ${difficulty || 'Medium'}
Custom Topic: ${customTopic || 'None'}

Question:
${question}

Candidate Answer:
${candidateAnswer}

Ideal Answer:
${correctAnswer || 'Not provided'}

Return ONLY valid JSON.

Use exactly this structure:

{
  "score": 0,
  "rating": "Needs Improvement",
  "strengths": [],
  "weaknesses": [],
  "topicsToImprove": [],
  "recommendedTopics": [],
  "feedback": ""
}

Rules:
- score must be a number from 0 to 10.
- rating should reflect the score.
- strengths must be an array of strings.
- weaknesses must be an array of strings.
- topicsToImprove must be an array of strings.
- recommendedTopics must be an array of strings.
- feedback must be a useful interview feedback message.
- Do not use Markdown.
- Do not use code fences.
- Keep every field short so the response stays fast.
- Return valid JSON only.
`;

    let review;

    try {
      const rawAnswer = await askNvidia(prompt, {
        maxTokens: 2400,
        temperature: 0.1,
      });

      review = extractJson(rawAnswer);
    } catch (parseError) {
      /*
       * Retry once with a stricter prompt so a malformed reply does not
       * throw away the whole wait.
       */
      console.warn('REVIEW RETRY:', parseError?.message || parseError);

      const retryPrompt = `${prompt}

Respond with the JSON object only. The first character must be { and the last must be }.`;

      const retryAnswer = await askNvidia(retryPrompt, {
        maxTokens: 1600,
        temperature: 0,
      });

      review = extractJson(retryAnswer);
    }

    console.log(`[review-answer] ${Date.now() - startedAt}ms`);

    res.json({
      review,
    });
  } catch (error) {
    console.error('REVIEW ANSWER ERROR:', error?.message || error);

    res.status(500).json({
      error: error?.message || 'Failed to review answer',
    });
  }
});

/* =================================
   STREAMING ROUTES
================================= */

app.post('/generate-question-stream', async (req, res) => {
  const startedAt = Date.now();

  const { category, difficulty, customTopic } = req.body || {};

  openStream(res);

  try {
    const prompt = questionPrompt({ category, difficulty, customTopic });

    await askNvidiaStream(
      prompt,
      { maxTokens: 1200, temperature: 0.3 },
      text => writeEvent(res, { text }),
    );

    console.log(`[generate-question-stream] ${Date.now() - startedAt}ms`);

    writeEvent(res, { done: true });
  } catch (error) {
    console.error('GENERATE QUESTION STREAM ERROR:', error?.message || error);

    writeEvent(res, {
      error: error?.message || 'Failed to generate question',
    });
  } finally {
    res.end();
  }
});

app.post('/generate-correct-answer-stream', async (req, res) => {
  const startedAt = Date.now();

  const { category, difficulty, customTopic, question } = req.body || {};

  if (!question || !question.trim()) {
    return res.status(400).json({
      error: 'Question is required',
    });
  }

  const cacheKey = answerCacheKey({
    question,
    category,
    difficulty,
    customTopic,
  });

  openStream(res);

  /*
   * The answer is often already generated in the background, so
   * this is usually one instant chunk instead of a long wait.
   */
  const cached = readCache(cacheKey);

  if (cached) {
    writeEvent(res, { text: cached });
    writeEvent(res, { done: true });
    res.end();

    console.log(
      `[generate-correct-answer-stream] cache hit ${Date.now() - startedAt}ms`,
    );

    return;
  }

  try {
    const prompt = correctAnswerPrompt({
      category,
      difficulty,
      customTopic,
      question,
    });

    const answer = await askNvidiaStream(
      prompt,
      { maxTokens: 2000 },
      text => writeEvent(res, { text }),
    );

    const trimmed = answer.trim();

    if (trimmed) {
      writeCache(cacheKey, trimmed);
    }

    console.log(`[generate-correct-answer-stream] ${Date.now() - startedAt}ms`);

    writeEvent(res, { done: true });
  } catch (error) {
    console.error('CORRECT ANSWER STREAM ERROR:', error?.message || error);

    writeEvent(res, {
      error: error?.message || 'Failed to generate correct answer',
    });
  } finally {
    res.end();
  }
});

app.post('/review-answer-stream', async (req, res) => {
  const startedAt = Date.now();

  const {
    category,
    difficulty,
    customTopic,
    question,
    candidateAnswer,
    correctAnswer,
  } = req.body || {};

  if (!question || !candidateAnswer) {
    return res.status(400).json({
      error: 'Question and candidate answer are required',
    });
  }

  openStream(res);

  try {
    const prompt = reviewLinesPrompt({
      category,
      difficulty,
      customTopic,
      question,
      candidateAnswer,
      correctAnswer,
    });

    await askNvidiaStream(
      prompt,
      { maxTokens: 2400, temperature: 0.1 },
      text => writeEvent(res, { text }),
    );

    console.log(`[review-answer-stream] ${Date.now() - startedAt}ms`);

    writeEvent(res, { done: true });
  } catch (error) {
    console.error('REVIEW STREAM ERROR:', error?.message || error);

    writeEvent(res, {
      error: error?.message || 'Failed to review answer',
    });
  } finally {
    res.end();
  }
});

/* =================================
   START SERVER
================================= */

const PORT = process.env.PORT || 5000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend server running on port ${PORT}`);

  // Resolve the model now so the first real request does not pay for it.
  if (process.env.NVIDIA_API_KEY) {
    resolveModels().catch(() => {});
  }
});
