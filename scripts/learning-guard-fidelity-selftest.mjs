// Self-test: live runner guard (fake DB) + execution fidelity (C6). No network, no keys.
import assert from 'node:assert/strict';
import { preflightLiveCycle, acquireLiveRunnerLock, LIVE_RUNNER_LOCK } from '../src/learning/live-runner-guard-v01.mjs';
import { gradeExecution, scoreFidelity, FIDELITY_RULES } from '../src/learning/execution-fidelity-v01.mjs';

// ---- fake pg with advisory-lock semantics shared between "connections"
const locks = new Set();
const mkDb = () => { const mine = new Set(); return { mine, async query(sql, p) {
  const k = p.join(':');
  if (/pg_try_advisory_lock/.test(sql)) { if (locks.has(k) && !mine.has(k)) return { rows: [{ acquired: false }] }; locks.add(k); mine.add(k); return { rows: [{ acquired: true }] }; }
  if (/pg_advisory_unlock/.test(sql)) { if (mine.delete(k)) locks.delete(k); return { rows: [{ pg_advisory_unlock: true }] }; }
  throw new Error('unexpected_sql');
} }; };
const journal = (n = 0, mode = 'LIVE') => ({ mode, unresolvedCount: async () => n });
const armed = () => true, disarmed = () => { throw new Error('live_lock:execution_not_enabled'); };
assert.deepEqual([...LIVE_RUNNER_LOCK], [60017, 99]);

const a = mkDb(), b = mkDb();
let g = await preflightLiveCycle({ db: a, journal: journal(), armCheck: armed });
assert.equal(g.ok, true);
const g2 = await preflightLiveCycle({ db: b, journal: journal(), armCheck: armed });
assert.deepEqual([g2.ok, g2.reason], [false, 'another_live_runner_holds_the_lock'], 'second runner never trades');
await g.lock.release(); await g.lock.release(); // idempotent
g = await preflightLiveCycle({ db: b, journal: journal(), armCheck: armed }); assert.equal(g.ok, true, 'lock reusable after release'); await g.lock.release();

for (const [args, re] of [
  [{ journal: journal(0, 'REHEARSAL'), armCheck: armed }, /journal_must_be_live_mode/],
  [{ journal: journal(), armCheck: disarmed }, /execution_not_enabled/],
  [{ journal: journal(2), armCheck: armed }, /unknown_orders_need_reconciliation:2/],
  [{ journal: { mode: 'LIVE', unresolvedCount: async () => { throw new Error('db down'); } }, armCheck: armed }, /journal_unavailable/],
  [{ journal: journal(), armCheck: armed, executorState: { stopped: true } }, /account_stop_latched/],
  [{ journal: journal(), armCheck: armed, executorState: { throttled: true } }, /execution_throttle_latched/]]) {
  const r = await preflightLiveCycle({ db: a, ...args });
  assert.equal(r.ok, false); assert.match(r.reason, re);
  assert.equal(locks.size, 0, 'a failed preflight always releases the lock: ' + r.reason);
}
// Default armCheck is the real live lock: before go-live it must refuse.
const real = await preflightLiveCycle({ db: a, journal: journal() });
assert.equal(real.ok, false); assert.match(real.reason, /live_lock/);
const l = await acquireLiveRunnerLock(a); assert.equal(l.held, true); await l.release();

// ---- C6 execution fidelity (rules declared 2026-11-29)
assert.deepEqual(FIDELITY_RULES.maxAdversePct, { crypto: 0.5, stock: 1.0 });
const base = { id: 'T1', assetClass: 'stock', side: 'buy', refPx: 100, fillPx: 100.8, instructedMxn: 6250, executedMxn: 6250,
  instructedAt: '2026-11-27T00:39:00Z', executedAt: '2026-11-27T15:00:00Z' };
let r = gradeExecution(base); assert.equal(r.pass, true); assert.equal(r.adversePct, 0.8);
assert.equal(gradeExecution({ ...base, fillPx: 101.2 }).checks.price, false, 'stock buy 1.2% above reference fails');
assert.equal(gradeExecution({ ...base, assetClass: 'crypto', fillPx: 100.6 }).checks.price, false, 'crypto limit is 0.5%');
assert.equal(gradeExecution({ ...base, side: 'sell', fillPx: 101 }).checks.price, true, 'selling above reference is favourable');
assert.equal(gradeExecution({ ...base, executedMxn: 6000 }).checks.size, false);
assert.equal(gradeExecution({ ...base, executedAt: '2026-11-29T15:00:00Z' }).checks.delay, false);
assert.equal(gradeExecution({ ...base, refPx: null }).graded, false);
let s = scoreFidelity([base, { ...base, id: 'T2' }, { ...base, id: 'T3' }]);
assert.deepEqual([s.graded, s.c6Pass, s.c6Points], [3, false, 0], 'needs >= 4 executions');
s = scoreFidelity([base, { ...base, id: 'T2' }, { ...base, id: 'T3' }, { ...base, id: 'T4', fillPx: 99.5 }]);
assert.deepEqual([s.graded, s.passed, s.c6Pass, s.c6Points, s.worstAdversePct], [4, 4, true, 10, 0.8]);
s = scoreFidelity([base, { ...base, id: 'T2' }, { ...base, id: 'T3' }, { ...base, id: 'T4', fillPx: 102 }]);
assert.equal(s.c6Pass, false, 'one bad execution fails C6');
console.log('SHADOW_GUARD_FIDELITY_SELFTEST=' + JSON.stringify({ ok: true, realOrders: 0 }));
