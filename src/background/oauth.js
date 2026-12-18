// OpenRouter OAuth PKCE (S256) — docs/api-contract.md §5. Runs only in the background service worker.

export const OPENROUTER_AUTH_URL = 'https://openrouter.ai/auth';
export const OPENROUTER_KEY_EXCHANGE_URL = 'https://openrouter.ai/api/v1/auth/keys';
export const OPENROUTER_ORIGIN_PATTERN = 'https://openrouter.ai/*';
export const OPENROUTER_KEYS_DASHBOARD_URL = 'https://openrouter.ai/settings/keys';
export const OAUTH_CALLBACK_PATH = 'openrouter-callback';

function oauthError(code, message) {
  return Object.assign(new Error(message), { code });
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function computeCodeChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export function buildAuthorizeUrl({ callbackUrl, codeChallenge }) {
  const url = new URL(OPENROUTER_AUTH_URL);
  url.searchParams.set('callback_url', callbackUrl);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.href;
}

/**
 * Accepts the redirect only if it lands on the exact chromiumapp.org callback we issued.
 * OpenRouter does not document a `state` param; binding is via exact callback match + the
 * single-use in-memory PKCE verifier of this one in-flight flow.
 */
export function extractAuthCode(redirectedUrl, callbackUrl) {
  let got;
  try {
    got = new URL(redirectedUrl);
  } catch {
    throw oauthError('OAUTH_ORIGIN_MISMATCH', 'URL chuyển hướng OAuth không hợp lệ.');
  }
  const expected = new URL(callbackUrl);
  if (got.origin !== expected.origin || got.pathname !== expected.pathname) {
    throw oauthError('OAUTH_ORIGIN_MISMATCH', 'URL chuyển hướng OAuth không khớp callback của extension.');
  }
  const code = (got.searchParams.get('code') || '').trim();
  if (!code) {
    throw oauthError('OAUTH_NO_CODE', 'OpenRouter không trả mã xác thực (code).');
  }
  return code;
}

export async function exchangeCodeForKey({ code, codeVerifier, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(OPENROUTER_KEY_EXCHANGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: codeVerifier, code_challenge_method: 'S256' }),
      redirect: 'error',
      signal: controller.signal
    });
  } catch {
    throw oauthError('OAUTH_EXCHANGE_FAILED', 'Không kết nối được OpenRouter để đổi mã lấy khóa.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw oauthError('OAUTH_EXCHANGE_FAILED', `OpenRouter từ chối đổi mã (HTTP ${res.status}).`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw oauthError('OAUTH_EXCHANGE_FAILED', 'Phản hồi đổi khóa OpenRouter không phải JSON.');
  }
  const key = typeof data?.key === 'string' ? data.key.trim() : '';
  if (key.length < 16) {
    throw oauthError('OAUTH_EXCHANGE_FAILED', 'OpenRouter không trả khóa API hợp lệ.');
  }
  return { key, userId: typeof data.user_id === 'string' ? data.user_id : '' };
}

/**
 * Full interactive flow. The verifier lives only in this call's scope (never persisted, single use).
 */
export async function runOpenRouterOAuth({ identity, fetchImpl = globalThis.fetch }) {
  const callbackUrl = identity.getRedirectURL(OAUTH_CALLBACK_PATH);
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  let redirectedUrl;
  try {
    redirectedUrl = await identity.launchWebAuthFlow({
      url: buildAuthorizeUrl({ callbackUrl, codeChallenge }),
      interactive: true
    });
  } catch (err) {
    throw oauthError('OAUTH_CANCELLED', `Đăng nhập OpenRouter bị hủy hoặc thất bại: ${err?.message || 'unknown'}`);
  }
  if (!redirectedUrl) {
    throw oauthError('OAUTH_CANCELLED', 'Đăng nhập OpenRouter bị hủy.');
  }
  const code = extractAuthCode(redirectedUrl, callbackUrl);
  return exchangeCodeForKey({ code, codeVerifier, fetchImpl });
}
