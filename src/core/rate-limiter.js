export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_TIMEOUT_MS = 25_000;
export const DEFAULT_LOCAL_TIMEOUT_MS = 90_000;

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * Validates configured AI endpoint URL:
 * - Only HTTPS allowed, except HTTP loopback explicitly configured for local models.
 * - In localOnly mode, strictly rejects any non-loopback endpoint.
 */
export function validateEndpointUrl(urlString, { localOnly = false } = {}) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'URL endpoint không hợp lệ.' };
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:' && !loopback) {
    return {
      ok: false,
      code: 'INSECURE_HTTP',
      message: 'Chỉ cho phép HTTPS, ngoại trừ HTTP loopback (localhost / 127.0.0.1) cho model local.'
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      code: 'UNSUPPORTED_PROTOCOL',
      message: `Giao thức không được hỗ trợ: ${parsed.protocol}`
    };
  }
  if (localOnly && !loopback) {
    return {
      ok: false,
      code: 'LOCAL_ONLY_BLOCKED',
      message: 'Chế độ chỉ dùng Local đang bật — từ chối gửi request ra cloud.'
    };
  }
  return { ok: true, origin: parsed.origin, isLoopback: loopback };
}

/**
 * Checks whether provider fallback is permitted.
 * Never allows fallback unless explicitly enabled by user; never allows cloud in localOnly mode.
 */
export function canFallbackProvider({
  localOnly = false,
  allowProviderFallback = false,
  fallbackConfig = null
}) {
  if (!allowProviderFallback || !fallbackConfig || !fallbackConfig.endpoint) {
    return { allowed: false, reason: 'FALLBACK_DISABLED' };
  }
  const urlCheck = validateEndpointUrl(fallbackConfig.endpoint, { localOnly });
  if (!urlCheck.ok) {
    return { allowed: false, reason: urlCheck.code };
  }
  return { allowed: true };
}

export function parseRetryAfterMs(retryAfterHeader, now = Date.now()) {
  if (!retryAfterHeader) return null;
  const raw = String(retryAfterHeader).trim();
  if (/^\d+$/.test(raw)) {
    return Math.max(0, Number(raw) * 1000);
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - now);
  }
  return null;
}

export function computeBackoffMs(attempt, { baseMs = 1500, maxMs = 20_000, rng = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.round(exp * 0.25 * rng());
  return exp + jitter;
}

/**
 * Classifies API/network errors according to plan rules:
 * - 400 / 401 / 403 -> config or permission error, no retry
 * - 429 daily quota -> pause queue, no retry
 * - 429 transient -> retry honoring Retry-After or backoff+jitter (no same-project key rotation)
 * - 5xx / network / timeout -> retryable up to maxRetries
 */
export function classifyApiError({
  status = 0,
  retryAfterHeader = null,
  bodyText = '',
  isTimeout = false,
  isNetworkError = false,
  attempt = 0,
  maxRetries = DEFAULT_MAX_RETRIES,
  rng = Math.random
}) {
  const bodyLower = String(bodyText || '').toLowerCase();

  if (status === 400 || status === 401 || status === 403) {
    return {
      kind: 'config_or_permission',
      retryable: false,
      pauseQueue: false,
      delayMs: 0,
      message:
        status === 401 || status === 403
          ? `Lỗi xác thực/quyền truy cập API (${status}). Kiểm tra lại API key và quyền model.`
          : `Yêu cầu không hợp lệ (${status}). Kiểm tra cấu hình model/endpoint.`
    };
  }

  if (status === 429) {
    const isDailyQuota =
      bodyLower.includes('per day') ||
      bodyLower.includes('daily') ||
      bodyLower.includes('rpd') ||
      bodyLower.includes('quota exceeded for metric') && bodyLower.includes('day');

    if (isDailyQuota) {
      return {
        kind: 'daily_quota',
        retryable: false,
        pauseQueue: true,
        delayMs: 0,
        message: 'Đã chạm giới hạn quota ngày (RPD). Hàng đợi đã tạm dừng để tránh gửi thừa.'
      };
    }

    const canRetry = attempt < maxRetries;
    const retryAfter = parseRetryAfterMs(retryAfterHeader);
    const delayMs = retryAfter !== null ? Math.min(60_000, retryAfter) : computeBackoffMs(attempt, { rng });
    return {
      kind: 'rate_limit',
      retryable: canRetry,
      pauseQueue: !canRetry,
      delayMs,
      message: canRetry
        ? `Chạm giới hạn tần suất (429), chờ ${Math.ceil(delayMs / 1000)}s rồi thử lại.`
        : 'Vượt quá số lần thử lại do giới hạn tần suất (429).'
    };
  }

  if (status >= 500 && status <= 599) {
    const canRetry = attempt < maxRetries;
    return {
      kind: 'server_error',
      retryable: canRetry,
      pauseQueue: false,
      delayMs: computeBackoffMs(attempt, { rng }),
      message: `Máy chủ AI gặp lỗi tạm thời (${status}).`
    };
  }

  if (isTimeout || isNetworkError) {
    const canRetry = attempt < maxRetries;
    return {
      kind: isTimeout ? 'timeout' : 'network',
      retryable: canRetry,
      pauseQueue: false,
      delayMs: computeBackoffMs(attempt, { rng }),
      message: isTimeout ? 'Quá thời gian chờ phản hồi từ AI.' : 'Lỗi kết nối mạng tới AI.'
    };
  }

  return {
    kind: 'unknown',
    retryable: false,
    pauseQueue: false,
    delayMs: 0,
    message: `Lỗi API không xác định (${status || 'network'}).`
  };
}

/**
 * Tracks per-project/model RPM, TPM, RPD and per-chapter request budget.
 * Never rotates keys within the same project to evade 429.
 */
export class RateLimiter {
  constructor({ rpm = 0, tpm = 0, rpd = 0, chapterRequestBudget = 0 } = {}) {
    this.rpm = rpm;
    this.tpm = tpm;
    this.rpd = rpd;
    this.chapterRequestBudget = chapterRequestBudget;
    this.requestTimestamps = [];
    this.tokenRecords = [];
    this.dailyCount = 0;
    this.dailyResetDay = this._dayKey(Date.now());
    this.chapterCounts = new Map();
    this.cooldownUntil = 0;
  }

  _dayKey(ts) {
    return new Date(ts).toISOString().slice(0, 10);
  }

  _prune(now) {
    const oneMinAgo = now - 60_000;
    this.requestTimestamps = this.requestTimestamps.filter((t) => t > oneMinAgo);
    this.tokenRecords = this.tokenRecords.filter((r) => r.ts > oneMinAgo);
    const today = this._dayKey(now);
    if (today !== this.dailyResetDay) {
      this.dailyResetDay = today;
      this.dailyCount = 0;
    }
  }

  updateLimits({ rpm, tpm, rpd, chapterRequestBudget } = {}) {
    if (rpm !== undefined) this.rpm = Math.max(0, Number(rpm) || 0);
    if (tpm !== undefined) this.tpm = Math.max(0, Number(tpm) || 0);
    if (rpd !== undefined) this.rpd = Math.max(0, Number(rpd) || 0);
    if (chapterRequestBudget !== undefined) {
      this.chapterRequestBudget = Math.max(0, Number(chapterRequestBudget) || 0);
    }
  }

  setCooldown(delayMs, now = Date.now()) {
    this.cooldownUntil = Math.max(this.cooldownUntil, now + Math.max(0, delayMs));
  }

  checkAllowance({ chapterKey = '', estimatedTokens = 1500, now = Date.now() } = {}) {
    this._prune(now);

    if (this.chapterRequestBudget > 0 && chapterKey) {
      const used = this.chapterCounts.get(chapterKey) || 0;
      if (used >= this.chapterRequestBudget) {
        return {
          allowed: false,
          reason: 'CHAPTER_BUDGET_EXCEEDED',
          waitMs: 0,
          pauseQueue: true,
          message: `Đã đạt ngân sách tối đa ${this.chapterRequestBudget} request cho chương này.`
        };
      }
    }

    if (this.rpd > 0 && this.dailyCount >= this.rpd) {
      return {
        allowed: false,
        reason: 'RPD_EXCEEDED',
        waitMs: 0,
        pauseQueue: true,
        message: `Đã đạt giới hạn ${this.rpd} request/ngày.`
      };
    }

    if (now < this.cooldownUntil) {
      return {
        allowed: false,
        reason: 'COOLDOWN',
        waitMs: this.cooldownUntil - now,
        pauseQueue: false
      };
    }

    if (this.rpm > 0 && this.requestTimestamps.length >= this.rpm) {
      const oldest = this.requestTimestamps[0];
      return {
        allowed: false,
        reason: 'RPM_WAIT',
        waitMs: Math.max(200, oldest + 60_000 - now),
        pauseQueue: false
      };
    }

    if (this.tpm > 0) {
      const usedTokens = this.tokenRecords.reduce((acc, r) => acc + r.tokens, 0);
      if (usedTokens + estimatedTokens > this.tpm && this.tokenRecords.length > 0) {
        const oldest = this.tokenRecords[0].ts;
        return {
          allowed: false,
          reason: 'TPM_WAIT',
          waitMs: Math.max(500, oldest + 60_000 - now),
          pauseQueue: false
        };
      }
    }

    return { allowed: true, waitMs: 0 };
  }

  recordRequest({ chapterKey = '', tokens = 0, now = Date.now() } = {}) {
    this._prune(now);
    this.requestTimestamps.push(now);
    this.dailyCount++;
    if (tokens > 0) {
      this.tokenRecords.push({ ts: now, tokens });
    }
    if (chapterKey) {
      this.chapterCounts.set(chapterKey, (this.chapterCounts.get(chapterKey) || 0) + 1);
    }
  }

  recordActualTokens(tokens, now = Date.now()) {
    if (tokens > 0) {
      this._prune(now);
      this.tokenRecords.push({ ts: now, tokens });
    }
  }

  getChapterCount(chapterKey) {
    return this.chapterCounts.get(chapterKey) || 0;
  }

  resetChapterBudget(chapterKey) {
    if (chapterKey) this.chapterCounts.delete(chapterKey);
    else this.chapterCounts.clear();
  }
}
