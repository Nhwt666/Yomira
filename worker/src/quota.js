// QuotaManager: SQLite-backed Durable Object (Workers Free). Every handler is synchronous SQL inside
// transactionSync, so each acquire/reconcile is atomic and finishes in a few ms (never spans env.AI.run).

const DAY_MS = 86_400_000;
const RPM_WINDOW_MS = 60_000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS global_daily (
    day_utc TEXT PRIMARY KEY,
    reserved_neurons INTEGER NOT NULL DEFAULT 0,
    committed_neurons INTEGER NOT NULL DEFAULT 0,
    total_requests INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS client_daily (
    day_utc TEXT NOT NULL,
    client_id TEXT NOT NULL,
    requests_used INTEGER NOT NULL DEFAULT 0,
    rpm_window_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (day_utc, client_id))`,
  `CREATE TABLE IF NOT EXISTS in_flight (
    request_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    day_utc TEXT NOT NULL,
    reserved_neurons INTEGER NOT NULL,
    expires_at INTEGER NOT NULL)`
];

export const dayUtc = (now) => new Date(now).toISOString().slice(0, 10);
export const resetAtMs = (now) => (Math.floor(now / DAY_MS) + 1) * DAY_MS;
export const secondsUntilReset = (now) => Math.max(1, Math.ceil((resetAtMs(now) - now) / 1000));

function posInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function limitsFromEnv(env = {}) {
  const clientDaily = posInt(env.CLIENT_DAILY_REQUEST_LIMIT, 25);
  const clientMaxDaily = posInt(env.CLIENT_MAX_DAILY_LIMIT, clientDaily);
  const clientMinDaily = Math.min(posInt(env.CLIENT_MIN_DAILY_LIMIT, 5), clientMaxDaily);
  const rpm = posInt(env.CLIENT_RPM_LIMIT, 6);
  const conserveThresholdPercent = Math.min(95, Math.max(50, posInt(env.CONSERVE_THRESHOLD_PERCENT, 75)));
  const conserveClientDailyCap = Math.min(posInt(env.CONSERVE_CLIENT_DAILY_CAP, 10), clientMaxDaily);
  const conserveRpm = Math.min(posInt(env.CONSERVE_RPM_LIMIT, 3), rpm);
  return {
    // Never above 9000 of the 10,000 free Neurons/day, whatever the var says.
    globalCap: Math.min(posInt(env.GLOBAL_DAILY_NEURON_CAP, 8500), 9000),
    clientDaily,
    clientMinDaily,
    clientMaxDaily,
    rpm,
    conserveThresholdPercent,
    conserveClientDailyCap,
    conserveRpm,
    ttlMs: posInt(env.IN_FLIGHT_TTL_MS, 90_000),
    defaultEstimate: posInt(env.DEFAULT_ESTIMATED_NEURONS, 60)
  };
}

export class QuotaStore {
  constructor(storage, limits) {
    this.sql = storage.sql;
    this.tx = (fn) => storage.transactionSync(fn);
    this.limits = limits;
    for (const stmt of SCHEMA) this.sql.exec(stmt);
  }

  #rows(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }

  #addGlobal(day, { reserved = 0, committed = 0, requests = 0 }, now) {
    this.sql.exec(
      `INSERT INTO global_daily (day_utc, reserved_neurons, committed_neurons, total_requests, updated_at)
       VALUES (?, MAX(0, ?), ?, ?, ?)
       ON CONFLICT(day_utc) DO UPDATE SET
         reserved_neurons = MAX(0, reserved_neurons + ?),
         committed_neurons = committed_neurons + excluded.committed_neurons,
         total_requests = total_requests + excluded.total_requests,
         updated_at = excluded.updated_at`,
      day, reserved, committed, requests, now, reserved
    );
  }

  #addClient(day, clientId, { requests = 0, rpmJson = null }, now) {
    this.sql.exec(
      `INSERT INTO client_daily (day_utc, client_id, requests_used, rpm_window_json, updated_at)
       VALUES (?, ?, ?, COALESCE(?, '[]'), ?)
       ON CONFLICT(day_utc, client_id) DO UPDATE SET
         requests_used = requests_used + excluded.requests_used,
         rpm_window_json = COALESCE(?, rpm_window_json),
         updated_at = excluded.updated_at`,
      day, clientId, requests, rpmJson, now, rpmJson
    );
  }

  // Expired leases are COMMITTED, never refunded: the isolate may have died after upstream billed.
  #commitExpired(now) {
    for (const row of this.#rows('SELECT * FROM in_flight WHERE expires_at <= ?', now)) {
      this.#addGlobal(row.day_utc, { reserved: -row.reserved_neurons, committed: row.reserved_neurons, requests: 1 }, now);
      this.#addClient(row.day_utc, row.client_id, { requests: 1 }, now);
      this.sql.exec('DELETE FROM in_flight WHERE request_id = ?', row.request_id);
    }
  }

  #global(day) {
    return this.#rows('SELECT reserved_neurons, committed_neurons, total_requests FROM global_daily WHERE day_utc = ?', day)[0]
      || { reserved_neurons: 0, committed_neurons: 0, total_requests: 0 };
  }

  #activeClients(day) {
    const row = this.#rows('SELECT COUNT(*) AS cnt FROM client_daily WHERE day_utc = ? AND requests_used > 0', day)[0];
    return Number(row?.cnt) || 0;
  }

  #client(day, clientId) {
    const row = this.#rows('SELECT requests_used, rpm_window_json FROM client_daily WHERE day_utc = ? AND client_id = ?', day, clientId)[0];
    let window = [];
    try {
      window = row ? JSON.parse(row.rpm_window_json) : [];
    } catch {
      window = [];
    }
    return { used: row?.requests_used || 0, window: Array.isArray(window) ? window : [] };
  }

  // Dynamic fair-share policy: scales per-client daily limit by active users today & observed
  // Neurons/request, and tightens automatically in conserve mode (>= 75% daily pool spent).
  #policy(day, g, c, clientId) {
    const {
      globalCap,
      clientMinDaily,
      clientMaxDaily,
      rpm,
      conserveThresholdPercent,
      conserveClientDailyCap,
      conserveRpm,
      defaultEstimate
    } = this.limits;
    const spent = g.committed_neurons + g.reserved_neurons;
    const available = spent + defaultEstimate <= globalCap;
    const percentUsed = available ? Math.min(99, Math.round((spent * 100) / globalCap)) : 100;
    const activeClientsToday = this.#activeClients(day);
    const effectiveActive = Math.max(1, activeClientsToday + (clientId && (!c || c.used === 0) ? 1 : 0));
    const avgNeuronsPerReq =
      g.total_requests >= 3 && g.committed_neurons > 0
        ? Math.max(15, Math.min(120, Math.round(g.committed_neurons / g.total_requests)))
        : defaultEstimate;

    const totalAffordablePages = Math.max(1, Math.floor(globalCap / avgNeuronsPerReq));
    const fairShare = Math.floor(totalAffordablePages / effectiveActive);
    let effectiveDailyLimit = Math.max(clientMinDaily, Math.min(clientMaxDaily, fairShare));
    let effectiveRpm = rpm;
    let quotaMode = 'normal';

    if (!available) {
      quotaMode = 'exhausted';
    } else if (percentUsed >= conserveThresholdPercent) {
      quotaMode = 'conserve';
      effectiveDailyLimit = Math.max(clientMinDaily, Math.min(effectiveDailyLimit, conserveClientDailyCap));
      effectiveRpm = Math.min(rpm, conserveRpm);
    } else if (effectiveDailyLimit < clientMaxDaily) {
      quotaMode = 'shared';
    }

    const clientRemaining = c ? Math.max(0, effectiveDailyLimit - c.used) : null;
    const prefetchRecommended = available && percentUsed < 65 && (clientRemaining === null || clientRemaining > 3);

    return {
      available,
      percentUsed,
      activeClientsToday,
      avgNeuronsPerReq,
      effectiveDailyLimit,
      effectiveRpm,
      quotaMode,
      prefetchRecommended
    };
  }

  #snapshot(clientId, now) {
    const day = dayUtc(now);
    const g = this.#global(day);
    const c = clientId ? this.#client(day, clientId) : null;
    const p = this.#policy(day, g, c, clientId);
    const quota = {
      globalBudgetAvailable: p.available,
      globalBudgetPercentUsed: p.percentUsed,
      activeClientsToday: p.activeClientsToday,
      avgNeuronsPerReq: p.avgNeuronsPerReq,
      quotaMode: p.quotaMode,
      prefetchRecommended: p.prefetchRecommended,
      resetAt: new Date(resetAtMs(now)).toISOString()
    };
    if (!clientId) return quota;
    return {
      clientDailyUsed: c.used,
      clientDailyLimit: p.effectiveDailyLimit,
      clientDailyMaxLimit: this.limits.clientMaxDaily,
      clientDailyRemaining: Math.max(0, p.effectiveDailyLimit - c.used),
      clientRpmUsed: c.window.filter((t) => t > now - RPM_WINDOW_MS).length,
      rpmLimit: p.effectiveRpm,
      maxConcurrent: 1,
      ...quota
    };
  }

  acquire({ clientId, requestId, estimatedNeurons }, now) {
    return this.tx(() => {
      const { globalCap, ttlMs } = this.limits;
      const day = dayUtc(now);
      const est = Math.max(1, Math.ceil(Number(estimatedNeurons) || this.limits.defaultEstimate));
      this.#commitExpired(now);
      // Old client rows are only needed for today's fair-share; keep 2 days for the midnight edge.
      this.sql.exec('DELETE FROM client_daily WHERE day_utc < ?', dayUtc(now - 2 * DAY_MS));

      const deny = (status, code, retryAfterSec) => ({ allowed: false, status, code, retryAfterSec, quota: this.#snapshot(clientId, now) });

      if (this.#rows('SELECT 1 FROM in_flight WHERE request_id = ? OR client_id = ? LIMIT 1', requestId, clientId).length) {
        return deny(409, 'DUPLICATE_IN_FLIGHT', 3);
      }
      const g = this.#global(day);
      if (g.committed_neurons + g.reserved_neurons + est > globalCap) {
        return deny(429, 'DAILY_BUDGET_CAP', secondsUntilReset(now));
      }
      const c = this.#client(day, clientId);
      const p = this.#policy(day, g, c, clientId);
      if (c.used >= p.effectiveDailyLimit) return deny(429, 'QUOTA_EXCEEDED', secondsUntilReset(now));
      // shortcut: the RPM window lives in the per-day row, so it resets at 00:00 UTC; fine for fair-share.
      const window = c.window.filter((t) => t > now - RPM_WINDOW_MS).sort((a, b) => a - b);
      if (window.length >= p.effectiveRpm) {
        return deny(429, 'RPM_LIMIT_EXCEEDED', Math.max(1, Math.ceil((window[0] + RPM_WINDOW_MS - now) / 1000)));
      }

      this.sql.exec(
        'INSERT INTO in_flight (request_id, client_id, day_utc, reserved_neurons, expires_at) VALUES (?, ?, ?, ?, ?)',
        requestId, clientId, day, est, now + ttlMs
      );
      this.#addGlobal(day, { reserved: est }, now);
      window.push(now);
      this.#addClient(day, clientId, { rpmJson: JSON.stringify(window) }, now);
      return { allowed: true, leaseId: requestId, reservedNeurons: est, quota: this.#snapshot(clientId, now) };
    });
  }

  reconcile({ clientId, requestId, billedUpstream, billedNeurons }, now) {
    return this.tx(() => {
      const row = this.#rows('SELECT * FROM in_flight WHERE request_id = ?', requestId)[0];
      if (!row) return { ok: true, alreadyFinalized: true, quota: this.#snapshot(clientId, now) };
      this.sql.exec('DELETE FROM in_flight WHERE request_id = ?', requestId);
      const billed = billedUpstream === true;
      this.#addGlobal(row.day_utc, {
        reserved: -row.reserved_neurons,
        committed: billed ? Math.max(1, Math.ceil(Number(billedNeurons) || 0)) : 0,
        requests: billed ? 1 : 0
      }, now);
      if (billed) this.#addClient(row.day_utc, row.client_id, { requests: 1 }, now);
      return { ok: true, alreadyFinalized: false, quota: this.#snapshot(row.client_id, now) };
    });
  }

  status(clientId, now) {
    return this.tx(() => {
      this.#commitExpired(now);
      return { quota: this.#snapshot(clientId || null, now) };
    });
  }
}

// Fetch-style DO (no `cloudflare:workers` import) so the module also loads under plain Node for tests.
export class QuotaManager {
  constructor(state, env) {
    this.store = new QuotaStore(state.storage, limitsFromEnv(env));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === 'POST' ? await request.json() : {};
    const now = Number.isFinite(body.nowMs) ? body.nowMs : Date.now();
    let out;
    if (url.pathname === '/internal/acquire') out = this.store.acquire(body, now);
    else if (url.pathname === '/internal/reconcile') out = this.store.reconcile(body, now);
    else if (url.pathname === '/internal/status') out = this.store.status(url.searchParams.get('clientId'), now);
    else return Response.json({ error: 'not found' }, { status: 404 });
    return Response.json(out);
  }
}
