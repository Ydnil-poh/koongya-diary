import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js/+esm';

// AI 호출은 서버 함수(/api/ai)가 대신 합니다. 브라우저는 Gemini 키를 갖지 않습니다.
const AI_ENDPOINT = '/api/ai';
const CONFIG_CACHE_KEY = 'koongya_config';
const AI_COOLDOWN_UNTIL_KEY = 'koongya_ai_cooldown_until';
const REQUEST_TIMEOUT_MS = 60000;

// 공개 설정(Supabase 주소·anon 키)만 다룹니다.
function pickPublicConfig(raw) {
  return {
    SUPABASE_URL: typeof raw?.SUPABASE_URL === 'string' ? raw.SUPABASE_URL : '',
    SUPABASE_ANON_KEY: typeof raw?.SUPABASE_ANON_KEY === 'string' ? raw.SUPABASE_ANON_KEY : ''
  };
}

async function loadPublicConfig() {
  // 예전 버전이 브라우저에 저장해 둔 Gemini 키를 지웁니다.
  const cached = localStorage.getItem(CONFIG_CACHE_KEY);
  let cachedConfig = null;
  if (cached) {
    try {
      cachedConfig = pickPublicConfig(JSON.parse(cached));
    } catch {
      cachedConfig = null;
    }
    localStorage.removeItem(CONFIG_CACHE_KEY);
    if (cachedConfig?.SUPABASE_URL) localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(cachedConfig));
  }

  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (response.ok) {
      const serverConfig = pickPublicConfig(await response.json());
      if (serverConfig.SUPABASE_URL && serverConfig.SUPABASE_ANON_KEY) {
        localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(serverConfig));
        return serverConfig;
      }
    }
  } catch (e) {
    console.warn('[System] 서버 설정 호출 실패, 캐시를 확인합니다.');
  }

  if (cachedConfig?.SUPABASE_URL && cachedConfig?.SUPABASE_ANON_KEY) return cachedConfig;
  console.error('[System] 유효한 설정을 찾을 수 없습니다. Vercel 환경변수 SUPABASE_URL, SUPABASE_ANON_KEY 를 확인하세요.');
  return pickPublicConfig(null);
}

const CONFIG = await loadPublicConfig();

export const supabase = createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'koongya-diary-auth' }
});

function setAiCooldown(seconds) {
  const until = Date.now() + seconds * 1000;
  localStorage.setItem(AI_COOLDOWN_UNTIL_KEY, String(until));
  return until;
}

export function getAiCooldownRemainingMs() {
  const until = Number(localStorage.getItem(AI_COOLDOWN_UNTIL_KEY) || 0);
  return Math.max(0, until - Date.now());
}

function assertNotCoolingDown() {
  const cooldownMs = getAiCooldownRemainingMs();
  if (cooldownMs > 0) throw new Error(`AI_COOLDOWN:${Math.ceil(cooldownMs / 1000)}`);
}

async function requestAi(prompt, systemInstruction, stream) {
  assertNotCoolingDown();

  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');

  let response;
  try {
    response = await fetch(AI_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ prompt, systemInstruction, stream }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (e) {
    if (e?.name === 'TimeoutError') throw new Error('TIMEOUT');
    throw e;
  }

  if (response.ok) return response;

  let payload = {};
  try {
    payload = await response.json();
  } catch { /* 본문 없음 */ }

  if (response.status === 429) {
    const seconds = Number(payload.retryAfterSeconds) || 60;
    setAiCooldown(seconds);
    throw new Error(`AI_COOLDOWN:${seconds}`);
  }
  if (payload.error === 'TIMEOUT') throw new Error('TIMEOUT');
  throw new Error(`AI 요청 실패 (${response.status}${payload.error ? ` ${payload.error}` : ''})`);
}

export async function generateContentWithFallback(prompt, systemInstruction = '') {
  const response = await requestAi(prompt, systemInstruction, false);
  const { text } = await response.json();
  return { response: { text: () => text || '' } }; // app.js 호환성 유지
}

export async function* generateContentStreamWithFallback(prompt, systemInstruction = '') {
  const response = await requestAi(prompt, systemInstruction, true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}
