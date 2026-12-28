/**
 * Zero-dependency, provider-agnostic LLM JSON client for Layer 2 semantic SOLID review.
 * Supports Anthropic, OpenAI, Google Gemini, and any OpenAI-compatible endpoint (Ollama, OpenRouter, vLLM).
 */

const DEFAULT_MODELS = Object.freeze({
  anthropic: 'claude-sonnet-4-20250514',
  openai: 'gpt-4.1',
  gemini: 'gemini-2.5-pro',
  'openai-compatible': 'llama3.3',
});

const OPENAI_COMPLETION_TOKENS_MODEL_RE = /^(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i;

function sliceJsonObject(text) {
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
    return null;
  }
  return text.slice(firstBrace, lastBrace + 1);
}

function stripOuterFence(text) {
  const openMatch = /^```(?:json)?\s*\n?/i.exec(text);
  if (openMatch) {
    const withoutOpen = text.slice(openMatch[0].length);
    const closeIdx = withoutOpen.lastIndexOf('```');
    if (closeIdx !== -1) {
      return withoutOpen.slice(0, closeIdx).trim();
    }
  }
  const anyFence = /```(?:json)?\s*([\s\S]*)```/i.exec(text);
  return anyFence ? anyFence[1].trim() : text;
}

export function extractJsonObject(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const candidates = [trimmed, stripOuterFence(trimmed)];
  for (const candidate of candidates) {
    const slice = sliceJsonObject(candidate);
    if (!slice) continue;
    try {
      return JSON.parse(slice);
    } catch {
      // Fallback to fence-stripped candidate if outer text had stray braces.
    }
  }
  throw new Error('LLM response did not contain a valid JSON object.');
}

function inferProviderFromApiKey(key) {
  if (!key) return null;
  if (key.startsWith('sk-ant-')) return 'anthropic';
  if (key.startsWith('AIza')) return 'gemini';
  if (key.startsWith('sk-')) return 'openai';
  return null;
}

export function resolveProviderConfig({
  provider = 'auto',
  model = null,
  apiKey = null,
  baseUrl = null,
  env = process.env,
} = {}) {
  const effectiveBaseUrl = baseUrl || env.SOLID_LLM_BASE_URL || null;
  const explicitKey = apiKey || env.SOLID_LLM_API_KEY || null;
  const selection = provider && provider !== 'auto' ? provider : env.SOLID_LLM_PROVIDER;
  if (effectiveBaseUrl && selection && !['auto', 'openai-compatible'].includes(selection)) {
    throw new Error('A custom base URL requires the openai-compatible provider. Remove the conflicting native provider setting.');
  }
  if (effectiveBaseUrl) {
    let destination;
    try { destination = new URL(effectiveBaseUrl); } catch { destination = null; }
    if (!destination || !['https:', 'http:'].includes(destination.protocol) ||
        destination.username || destination.password || destination.search || destination.hash) {
      throw new Error('Expected an HTTP(S) review base URL without credentials, query or fragment.');
    }
  }
  let chosen = provider;

  if (!chosen || chosen === 'auto') {
    if (effectiveBaseUrl) chosen = 'openai-compatible';
    else if (env.SOLID_LLM_PROVIDER) chosen = env.SOLID_LLM_PROVIDER;
    else if (explicitKey && inferProviderFromApiKey(explicitKey)) chosen = inferProviderFromApiKey(explicitKey);
    else if (env.ANTHROPIC_API_KEY) chosen = 'anthropic';
    else if (env.OPENAI_API_KEY) chosen = 'openai';
    else if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) chosen = 'gemini';
    else {
      throw new Error(
        'No LLM provider configured. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or SOLID_LLM_BASE_URL (or pass --provider / --api-key).',
      );
    }
  }

  if (!Object.hasOwn(DEFAULT_MODELS, chosen)) {
    throw new Error(
      `Unsupported LLM provider "${chosen}". Expected one of: auto, ${Object.keys(DEFAULT_MODELS).join(', ')}.`,
    );
  }

  const inferred = inferProviderFromApiKey(explicitKey);
  if (chosen !== 'openai-compatible' && inferred && inferred !== chosen) {
    throw new Error('The review key and native provider settings conflict.');
  }
  if (chosen === 'openai-compatible' && inferred && selection !== 'openai-compatible') {
    throw new Error('Choose openai-compatible explicitly before using this key with a custom base URL.');
  }
  let resolvedKey = explicitKey;
  if (!resolvedKey) {
    if (chosen === 'anthropic') resolvedKey = env.ANTHROPIC_API_KEY ?? null;
    else if (chosen === 'openai') resolvedKey = env.OPENAI_API_KEY ?? null;
    else if (chosen === 'gemini') resolvedKey = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? null;
  }

  if (chosen !== 'openai-compatible' && !resolvedKey) {
    throw new Error(`Missing API key for provider "${chosen}".`);
  }

  const resolvedUrl =
    chosen === 'openai-compatible'
      ? (effectiveBaseUrl || 'http://127.0.0.1:11434/v1').replace(/\/$/, '')
      : effectiveBaseUrl?.replace(/\/$/, '') || null;

  return {
    provider: chosen,
    model: model || env.SOLID_LLM_MODEL || DEFAULT_MODELS[chosen],
    apiKey: resolvedKey,
    baseUrl: resolvedUrl,
  };
}

function providerFailure(name, status) {
  const error = new Error(name + ' API ' + status);
  error.status = status;
  return error;
}

async function callAnthropic({ model, apiKey, baseUrl, system, user, maxTokens, fetchImpl, signal }) {
  const url = `${baseUrl || 'https://api.anthropic.com'}/v1/messages`;
  const res = await fetchImpl(url, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(90_000),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0,
      system,
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) throw providerFailure('Anthropic', res.status);
  const data = await res.json();
  return (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

async function sendOpenAiRequest({
  url,
  headers,
  model,
  system,
  user,
  maxTokens,
  useJsonFormat,
  useCompletionTokens,
  includeTemperature,
  fetchImpl,
  signal,
}) {
  const payload = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  if (includeTemperature) {
    payload.temperature = 0;
  }
  if (useCompletionTokens) {
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
  }
  if (useJsonFormat) {
    payload.response_format = { type: 'json_object' };
  }
  return fetchImpl(url, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(90_000),
    headers,
    body: JSON.stringify(payload),
  });
}

async function callOpenAiStyle({ provider, model, apiKey, baseUrl, system, user, maxTokens, fetchImpl, signal }) {
  const url = `${baseUrl || 'https://api.openai.com/v1'}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const isReasoningModel = provider === 'openai' && OPENAI_COMPLETION_TOKENS_MODEL_RE.test(model);
  const wantJsonFormat = provider === 'openai';

  let res = await sendOpenAiRequest({
    url,
    headers,
    model,
    system,
    user,
    maxTokens,
    useJsonFormat: wantJsonFormat,
    useCompletionTokens: isReasoningModel,
    includeTemperature: !isReasoningModel,
    fetchImpl,
    signal,
  });

  if (res.status === 400) {
    const errText = await res.text();
    const wantsCompletionTokens = /max_completion_tokens/i.test(errText);
    const rejectsTemperature = /temperature/i.test(errText);
    const rejectsJsonFormat = wantJsonFormat && /response_format|json_object|json mode/i.test(errText);
    const shouldRetry = wantsCompletionTokens || rejectsTemperature || rejectsJsonFormat;
    if (!shouldRetry) {
      throw providerFailure('OpenAI-compatible', 400);
    }
    res = await sendOpenAiRequest({
      url,
      headers,
      model,
      system,
      user,
      maxTokens,
      useJsonFormat: false,
      useCompletionTokens: isReasoningModel || wantsCompletionTokens,
      includeTemperature: !isReasoningModel && !rejectsTemperature,
      fetchImpl,
      signal,
    });
  }

  if (!res.ok) throw providerFailure('OpenAI-compatible', res.status);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

async function callGemini({ model, apiKey, baseUrl, system, user, maxTokens, fetchImpl, signal }) {
  const root = baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
  const url = `${root}/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetchImpl(url, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(90_000),
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json',
      },
    }),
  });
  if (!res.ok) throw providerFailure('Gemini', res.status);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? '';
}

async function invokeRawText(config, request, fetchImpl) {
  if (config.provider === 'anthropic') {
    return callAnthropic({ ...config, ...request, fetchImpl });
  }
  if (config.provider === 'gemini') {
    return callGemini({ ...config, ...request, fetchImpl });
  }
  return callOpenAiStyle({ ...config, ...request, fetchImpl });
}

async function invokeWithTransientRetry(config, request, fetchImpl) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await invokeRawText(config, request, fetchImpl);
    } catch (error) {
      const transient = error.status === 429 || (error.status >= 500 && error.status < 600);
      if (!transient || attempt > 0 || request.signal?.aborted) throw error;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { request.signal?.removeEventListener('abort', abort); resolve(); }, 100);
        const abort = () => { clearTimeout(timer); reject(request.signal.reason ?? new Error('Review aborted')); };
        request.signal?.addEventListener('abort', abort, { once: true });
      });
    }
  }
}

export function createLlmClient(config, fetchImpl = fetch) {
  const origin = config.baseUrl ? new URL(config.baseUrl).origin : {
    anthropic: 'https://api.anthropic.com',
    gemini: 'https://generativelanguage.googleapis.com',
    openai: 'https://api.openai.com',
  }[config.provider];
  return {
    origin,
    provider: config.provider,
    model: config.model,
    async callJson({ system, user, maxTokens = 4096, signal, maxContextChars = Infinity }) {
      const firstText = await invokeWithTransientRetry(config, { system, user, maxTokens, signal }, fetchImpl);
      try {
        return extractJsonObject(firstText);
      } catch {
        const retryUser = `${user}\n\nIMPORTANT: Your previous response was not valid JSON. Return ONLY a single valid JSON object matching the requested schema, with no prose or markdown outside the JSON.`;
        if (system.length + retryUser.length > maxContextChars) throw new Error('Review repair exceeds the request budget');
        const secondText = await invokeWithTransientRetry(config, { system, user: retryUser, maxTokens, signal }, fetchImpl);
        return extractJsonObject(secondText);
      }
    },
  };
}
