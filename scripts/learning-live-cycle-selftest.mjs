// Self-test: live cycle orchestrator with fakes (no network, no key, no real planner live mode).
import assert from 'node:assert/strict';
import { runLiveCycle } from '../src/learning/live-cycle-v01.mjs';
import { planMandate, parseMandate } from '../src/learning/executor-v08.mjs';

const locks = new Set();
const mkDb = () => { const mine = new Set(); return { async query(sql, p) { const k = p.join(':');
  if (/pg_try_advisory_lock/.test(sql)) { if (locks.has(k) && !mine.has(k)) return { rows: [{ acquired: false }] }; locks.add(k); mine.add(k); return { rows: [{ acquired: true }] }; }
  if (/pg_advisory_unlock/.test(sql)) { if (mine.delete(k)) locks.delete(k); return { rows: [{}] }; } throw new Error('sql'); } }; };
const journal = { mode: 'LIVE', unresolvedCount: async () => 0 };
const armed = () => true;
const quotes = { BTC: { bid: 59990, ask: 60010 }, ADA: { bid: 0.1499, ask: 0.1501 } };
const orders = [
  { book: 'btc_usd', asset: 'BTC', side: 'sell', major: 0.01, clientOrderId: 'shadow-' + 'a'.repeat(24) },
  { book: 'ada_usd', asset: 'ADA', side: 'sell', major: 1000, clientOrderId: 'shadow-' + 'b'.repeat(24) }];
const plan = async () => ({ report: { orders } });
const client = (behaviour = []) => { const calls = []; let i = 0; return { calls, make: () => ({ async placeLimitIoc(o) {
  calls.push(o); const b = behaviour[i++]; if (b) throw Object.assign(new Error(b.code), b); return { oid: 'x' + i }; } }) }; };

// 1. Not armed (the real state today): stops at preflight, never plans, lock released.
let c = client();
let r = await runLiveCycle({ db: mkDb(), journal, plan: async () => { throw new Error('must_not_plan'); }, quotes, makeTradeClient: c.make });
assert.equal(r.stage, 'preflight'); assert.match(r.reason, /live_lock/); assert.equal(c.calls.length, 0); assert.equal(locks.size, 0);

// 2. Armed (fakes) but the real planner refuses live mode in this build.
const realPlan = async () => planMandate({ mandate: parseMandate('{"BTC":0.01}'), postures: {}, postureAt: new Date().toISOString(), balances: {}, portfolioUsd: 1, quotes, dryRun: false });
r = await runLiveCycle({ db: mkDb(), journal, plan: realPlan, quotes, makeTradeClient: c.make, armCheck: armed });
assert.equal(r.stage, 'plan'); assert.match(r.reason, /live_mode_not_available_in_this_build/); assert.equal(c.calls.length, 0); assert.equal(locks.size, 0);

// 3. Fully armed with fakes: sends both orders in order, as collared limit-IOC, then releases.
c = client();
r = await runLiveCycle({ db: mkDb(), journal, plan, quotes, makeTradeClient: c.make, armCheck: armed });
assert.equal(r.stage, 'sent'); assert.equal(r.realOrders, 2); assert.deepEqual(c.calls.map(x => x.originId), orders.map(o => o.clientOrderId));
assert.ok(c.calls[0].price < 59990, 'sell limit is below the bid (collar), never a market order');
assert.equal(locks.size, 0);

// 4. First order outcome UNKNOWN: stops, does not send the second, reports it.
c = client([{ state: 'UNKNOWN', code: 'network' }]);
r = await runLiveCycle({ db: mkDb(), journal, plan, quotes, makeTradeClient: c.make, armCheck: armed });
assert.equal(r.ok, false); assert.equal(r.stage, 'send'); assert.match(r.reason, /UNKNOWN/); assert.equal(c.calls.length, 1); assert.equal(locks.size, 0);

// 5. Second rejected: first stays recorded, no retry.
c = client([null, { state: 'REJECTED', code: '0201' }]);
r = await runLiveCycle({ db: mkDb(), journal, plan, quotes, makeTradeClient: c.make, armCheck: armed });
assert.equal(r.realOrders, 1); assert.equal(c.calls.length, 2); assert.match(r.reason, /REJECTED:0201/);

// 6. Another runner holds the lock: nothing happens.
const holder = mkDb(); await holder.query('select pg_try_advisory_lock($1::integer,$2::integer)', [60017, 99]);
c = client();
r = await runLiveCycle({ db: mkDb(), journal, plan, quotes, makeTradeClient: c.make, armCheck: armed });
assert.equal(r.reason, 'another_live_runner_holds_the_lock'); assert.equal(c.calls.length, 0);
await holder.query('select pg_advisory_unlock($1::integer,$2::integer)', [60017, 99]);

// 7. Client refuses to build (e.g. key missing): no orders, lock released.
r = await runLiveCycle({ db: mkDb(), journal, plan, quotes, makeTradeClient: () => { throw new Error('trade:trade_key_missing'); }, armCheck: armed });
assert.equal(r.stage, 'client'); assert.equal(locks.size, 0);
console.log('SHADOW_LIVE_CYCLE_SELFTEST=' + JSON.stringify({ ok: true, realOrders: 0 }));
