// Vercel Serverless Function: Gemini 호출을 서버에서만 합니다.
// GEMINI_API_KEY 는 이 함수 안에서만 쓰이고 브라우저로는 절대 나가지 않습니다.
// 로그인한 사용자(Supabase 세션)만 호출할 수 있습니다.

const DEFAULT_MODELS = ['gemini-3-flash-preview', 'gemini-3.1-flash-lite-preview', 'gemini-2.5-flash'];
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 25000;
const MAX_PROMPT_CHARS = 12000;
const MAX_SYSTEM_CHARS = 6000;

function modelCandidates() {
  const fromEnv = (process.env.GEMINI_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_MODELS;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// Supabase 에 토큰을 물어 실제 로그인한 사용자인지 확인합니다.
async function getUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const res = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: process.env.SUPABASE_ANON_KEY }
  });
  if (!res.ok) return null;
  const user = await res.json();
  return user?.id ? user : null;
}

function buildRequestBody(prompt, systemInstruction, temperature) {
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature }
  };
  if (systemInstruction) body.systemInstruction = { parts: [{ text: systemInstruction }] };
  return body;
}

function retryAfterSeconds(errorText) {
  const m = errorText.match(/retry in\s+([\d.]+)s/i) || errorText.match(/"retryDelay":\s*"(\d+)s"/i);
  return m ? Math.max(1, Math.ceil(parseFloat(m[1]))) : 60;
}

function extractText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
}

async function callGemini(model, body, stream) {
  const url = stream
    ? `${GEMINI_BASE}/${model}:streamGenerateContent?alt=sse`
    : `${GEMINI_BASE}/${model}:generateContent`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
}

// SSE 응답에서 텍스트만 뽑아 그대로 흘려보냅니다.
async function pipeSseText(upstream, res) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      try {
        const text = extractText(JSON.parse(line.slice(5)));
        if (text) res.write(text);
      } catch { /* 불완전한 줄은 무시 */ }
    }
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  }
  if (!process.env.GEMINI_API_KEY || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return res.status(500).json({ error: 'SERVER_NOT_CONFIGURED' });
  }

  let user;
  try {
    user = await getUser(req);
  } catch {
    user = null;
  }
  if (!user) return res.status(401).json({ error: 'UNAUTHORIZED' });

  let input;
  try {
    input = await readJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'BAD_REQUEST' });
  }
  const prompt = typeof input.prompt === 'string' ? input.prompt.slice(0, MAX_PROMPT_CHARS) : '';
  const systemInstruction = typeof input.systemInstruction === 'string' ? input.systemInstruction.slice(0, MAX_SYSTEM_CHARS) : '';
  const stream = input.stream === true;
  if (!prompt.trim()) return res.status(400).json({ error: 'EMPTY_PROMPT' });

  const body = buildRequestBody(prompt, systemInstruction, stream ? 0.8 : 0.7);
  let lastStatus = 502;

  for (const model of modelCandidates()) {
    let upstream;
    try {
      upstream = await callGemini(model, body, stream);
    } catch (e) {
      lastStatus = e?.name === 'TimeoutError' ? 504 : 502;
      console.warn(`[AI] ${model} 호출 실패:`, e?.message);
      continue;
    }

    if (upstream.status === 429) {
      const seconds = retryAfterSeconds(await upstream.text());
      return res.status(429).json({ error: 'AI_COOLDOWN', retryAfterSeconds: seconds });
    }
    if (!upstream.ok) {
      lastStatus = upstream.status >= 500 ? upstream.status : 502;
      console.warn(`[AI] ${model} 응답 ${upstream.status}:`, (await upstream.text()).slice(0, 300));
      continue;
    }

    if (!stream) {
      const payload = await upstream.json();
      return res.status(200).json({ text: extractText(payload) });
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    try {
      await pipeSseText(upstream, res);
    } catch (e) {
      console.warn(`[AI-Stream] ${model} 스트림 중단:`, e?.message);
    }
    return res.end();
  }

  return res.status(lastStatus).json({ error: lastStatus === 504 ? 'TIMEOUT' : 'AI_FAILED' });
}
