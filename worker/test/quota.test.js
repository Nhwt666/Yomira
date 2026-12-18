import test from 'node:test';
import assert from 'node:assert/strict';
import { QuotaStore, limitsFromEnv, dayUtc, secondsUntilReset } from '../src/quota.js';
import { fakeStorage } from './helpers.js';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const store = (vars = {}) => new QuotaStore(fakeStorage(), limitsFromEnv(vars));

test('limitsFromEnv defaults and hard 9000 Neuron ceiling', () => {
  assert.deepEqual(limitsFromEnv({}), {
    globalCap: 8500,
    clientDaily: 25,
    clientMinDaily: 5,
    clientMaxDaily: 25,
    rpm: 6,
    conserveThresholdPercent: 75,
    conserveClientDailyCap: 10,
    conserveRpm: 3,
    ttlMs: 90000,
    defaultEstimate: 60
  });
  assert.equal(limitsFromEnv({ GLOBAL_DAILY_NEURON_CAP: '20000' }).globalCap, 9000);
  assert.equal(limitsFromEnv({ CLIENT_RPM_LIMIT: 'abc' }).rpm, 6);
  assert.equal(limitsFromEnv({ CLIENT_MIN_DAILY_LIMIT: '5', CLIENT_MAX_DAILY_LIMIT: '40' }).clientMaxDaily, 40);
  assert.equal(secondsUntilReset(T0), 14 * 3600);
});

test('acquire -> billed reconcile counts request and Neurons once', () => {
  const s = store();
  const a = s.acquire({ clientId: A, requestId: 'req_aaaa_1', estimatedNeurons: 80 }, T0);
  assert.equal(a.allowed, true);
  assert.equal(a.reservedNeurons, 80);
  assert.equal(a.quota.clientRpmUsed, 1);
  const r = s.reconcile({ clientId: A, requestId: 'req_aaaa_1', billedUpstream: true, billedNeurons: 23 }, T0 + 5000);
  assert.equal(r.alreadyFinalized, false);
  assert.equal(r.quota.clientDailyUsed, 1);
  assert.equal(r.quota.globalBudgetPercentUsed, Math.round(2300 / 8500));
  // Idempotent: a second reconcile does not double count.
  const again = s.reconcile({ clientId: A, requestId: 'req_aaaa_1', billedUpstream: true, billedNeurons: 23 }, T0 + 6000);
  assert.equal(again.alreadyFinalized, true);
  assert.equal(again.quota.clientDailyUsed, 1);
});

test('duplicate in-flight: same client or same requestId -> 409', () => {
  const s = store();
  assert.equal(s.acquire({ clientId: A, requestId: 'req_aaaa_1', estimatedNeurons: 60 }, T0).allowed, true);
  const sameClient = s.acquire({ clientId: A, requestId: 'req_aaaa_2', estimatedNeurons: 60 }, T0 + 1);
  assert.equal(sameClient.status, 409);
  assert.equal(sameClient.code, 'DUPLICATE_IN_FLIGHT');
  assert.equal(sameClient.retryAfterSec, 3);
  const sameReq = s.acquire({ clientId: B, requestId: 'req_aaaa_1', estimatedNeurons: 60 }, T0 + 2);
  assert.equal(sameReq.code, 'DUPLICATE_IN_FLIGHT');
});

test('not-invoked reconcile releases without counting', () => {
  const s = store();
  s.acquire({ clientId: A, requestId: 'req_aaaa_1', estimatedNeurons: 60 }, T0);
  const r = s.reconcile({ clientId: A, requestId: 'req_aaaa_1', billedUpstream: false, billedNeurons: 0 }, T0 + 10);
  assert.equal(r.quota.clientDailyUsed, 0);
  assert.equal(r.quota.globalBudgetPercentUsed, 0);
});

test('RPM window -> 429 with Retry-After until oldest slot frees', () => {
  const s = store({ CLIENT_RPM_LIMIT: '2' });
  for (let i = 0; i < 2; i++) {
    const id = `req_rpm_${i}x`;
    assert.equal(s.acquire({ clientId: A, requestId: id, estimatedNeurons: 60 }, T0 + i * 1000).allowed, true);
    s.reconcile({ clientId: A, requestId: id, billedUpstream: true, billedNeurons: 20 }, T0 + i * 1000 + 500);
  }
  const denied = s.acquire({ clientId: A, requestId: 'req_rpm_2x', estimatedNeurons: 60 }, T0 + 10_000);
  assert.equal(denied.code, 'RPM_LIMIT_EXCEEDED');
  assert.equal(denied.status, 429);
  assert.equal(denied.retryAfterSec, 50);
  assert.equal(s.acquire({ clientId: A, requestId: 'req_rpm_3x', estimatedNeurons: 60 }, T0 + 60_001).allowed, true);
});

test('client daily limit -> QUOTA_EXCEEDED until next UTC day', () => {
  const s = store({ CLIENT_DAILY_REQUEST_LIMIT: '1' });
  s.acquire({ clientId: A, requestId: 'req_day_1x', estimatedNeurons: 60 }, T0);
  s.reconcile({ clientId: A, requestId: 'req_day_1x', billedUpstream: true, billedNeurons: 20 }, T0 + 1);
  const denied = s.acquire({ clientId: A, requestId: 'req_day_2x', estimatedNeurons: 60 }, T0 + 120_000);
  assert.equal(denied.code, 'QUOTA_EXCEEDED');
  assert.equal(denied.retryAfterSec, secondsUntilReset(T0 + 120_000));
  assert.equal(denied.quota.clientDailyRemaining, 0);
  const tomorrow = T0 + 86_400_000;
  assert.notEqual(dayUtc(tomorrow), dayUtc(T0));
  assert.equal(s.acquire({ clientId: A, requestId: 'req_day_3x', estimatedNeurons: 60 }, tomorrow).allowed, true);
});

test('global Neuron cap counts reservations and blocks every client', () => {
  const s = store({ GLOBAL_DAILY_NEURON_CAP: '100', DEFAULT_ESTIMATED_NEURONS: '40' });
  assert.equal(s.acquire({ clientId: A, requestId: 'req_cap_1x', estimatedNeurons: 70 }, T0).allowed, true);
  const denied = s.acquire({ clientId: B, requestId: 'req_cap_2x', estimatedNeurons: 40 }, T0 + 1);
  assert.equal(denied.code, 'DAILY_BUDGET_CAP');
  assert.equal(denied.quota.globalBudgetAvailable, false);
  assert.equal(denied.quota.globalBudgetPercentUsed, 100);
  assert.equal(s.status(null, T0 + 2).quota.globalBudgetAvailable, false);
});

test('expired lease is committed (never refunded) and late reconcile is a no-op', () => {
  const s = store({ IN_FLIGHT_TTL_MS: '90000' });
  s.acquire({ clientId: A, requestId: 'req_exp_1x', estimatedNeurons: 85 }, T0);
  const before = s.status(A, T0 + 89_999).quota;
  assert.equal(before.clientDailyUsed, 0);
  const after = s.status(A, T0 + 90_000).quota;
  assert.equal(after.clientDailyUsed, 1);
  assert.equal(after.globalBudgetPercentUsed, Math.round(8500 / 8500));
  // Client is free again (lease gone) and the late reconcile does not count twice.
  const late = s.reconcile({ clientId: A, requestId: 'req_exp_1x', billedUpstream: true, billedNeurons: 500 }, T0 + 95_000);
  assert.equal(late.alreadyFinalized, true);
  assert.equal(late.quota.clientDailyUsed, 1);
  assert.equal(s.acquire({ clientId: A, requestId: 'req_exp_2x', estimatedNeurons: 60 }, T0 + 96_000).allowed, true);
});

test('dynamic quota scales by activeClientsToday, avgNeuronsPerReq, and tightens in conserve mode (>=75%)', () => {
  const s = store({
    GLOBAL_DAILY_NEURON_CAP: '8500',
    CLIENT_MIN_DAILY_LIMIT: '5',
    CLIENT_MAX_DAILY_LIMIT: '40',
    CLIENT_RPM_LIMIT: '6',
    CONSERVE_THRESHOLD_PERCENT: '75',
    CONSERVE_CLIENT_DAILY_CAP: '10',
    CONSERVE_RPM_LIMIT: '3',
    DEFAULT_ESTIMATED_NEURONS: '35'
  });

  // 1 active user -> gets full clientMaxDaily (40), normal mode, prefetchRecommended=true
  const solo = s.status(A, T0).quota;
  assert.equal(solo.clientDailyLimit, 40);
  assert.equal(solo.quotaMode, 'normal');
  assert.equal(solo.prefetchRecommended, true);

  // Simulate 20 distinct active clients today (each billed 28 Neurons => rolling avg = 28, ~303 total pages / 20 = 15/user)
  for (let i = 1; i <= 20; i++) {
    const cid = `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`;
    const rid = `req_dyn_${String(i).padStart(3, '0')}`;
    assert.equal(s.acquire({ clientId: cid, requestId: rid, estimatedNeurons: 35 }, T0 + i * 100).allowed, true);
    s.reconcile({ clientId: cid, requestId: rid, billedUpstream: true, billedNeurons: 28 }, T0 + i * 100 + 50);
  }
  const shared = s.status('00000001-1111-4111-8111-111111111111', T0 + 5000).quota;
  assert.equal(shared.activeClientsToday, 20);
  assert.equal(shared.avgNeuronsPerReq, 28);
  assert.equal(shared.clientDailyLimit, 15);
  assert.equal(shared.quotaMode, 'shared');
  assert.equal(shared.prefetchRecommended, true);

  // Simulate 80 more clients (100 active total) -> floors cleanly at clientMinDaily (5)
  for (let i = 21; i <= 100; i++) {
    const cid = `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`;
    const rid = `req_dyn_${String(i).padStart(3, '0')}`;
    assert.equal(s.acquire({ clientId: cid, requestId: rid, estimatedNeurons: 35 }, T0 + i * 100).allowed, true);
    s.reconcile({ clientId: cid, requestId: rid, billedUpstream: true, billedNeurons: 28 }, T0 + i * 100 + 50);
  }
  const crowded = s.status('00000001-1111-4111-8111-111111111111', T0 + 20_000).quota;
  assert.equal(crowded.activeClientsToday, 100);
  assert.equal(crowded.clientDailyLimit, 5);
  assert.equal(crowded.clientDailyRemaining, 4);

  // Push global spent >= 75% (6500/8500 = 76%) -> conserve mode tightens daily cap <= 10, RPM <= 3, prefetchRecommended = false
  const sConserve = store({
    GLOBAL_DAILY_NEURON_CAP: '8500',
    CLIENT_MIN_DAILY_LIMIT: '5',
    CLIENT_MAX_DAILY_LIMIT: '40',
    CLIENT_RPM_LIMIT: '6',
    CONSERVE_THRESHOLD_PERCENT: '75',
    CONSERVE_CLIENT_DAILY_CAP: '10',
    CONSERVE_RPM_LIMIT: '3',
    DEFAULT_ESTIMATED_NEURONS: '35'
  });
  sConserve.acquire({ clientId: B, requestId: 'req_big_1x', estimatedNeurons: 6500 }, T0);
  sConserve.reconcile({ clientId: B, requestId: 'req_big_1x', billedUpstream: true, billedNeurons: 6500 }, T0 + 10);
  const cons = sConserve.status(A, T0 + 100).quota;
  assert.equal(cons.quotaMode, 'conserve');
  assert.equal(cons.clientDailyLimit, 10);
  assert.equal(cons.rpmLimit, 3);
  assert.equal(cons.prefetchRecommended, false);
});
