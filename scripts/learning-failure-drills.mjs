// Shadow failure drills (objective 17). Run with SHADOW_TEST_MODE=1 (npm script sets it).
// Each drill reproduces a real failure end to end through the production modules
// (planner -> order spec -> locked trade client -> journal -> reconciliation) and
// asserts the SAFE outcome: no order, HOLD, HALT or a refused call. Nothing here
// touches the network or a real key. The DB drills run in the postgres CI job
// (scripts/learning-failure-drills-db.mjs).
import assert from 'node:assert/strict';
import { planMandate, parseMandate, EXECUTOR_POLICY } from '../src/learning/executor-v08.mjs';
import { translatePlannedOrder } from '../src/learning/bitso-order-spec.mjs';
import { makeBitsoTradeClient, __installTestHooks, TradeError } from '../src/learning/bitso-trade-client.mjs';
import { reconcileAll } from '../src/learning/fill-reconciliation-v01.mjs';
import { stepRotationPaper, assetSignal, ROTATION_UNIVERSE } from '../src/learning/rotation-paper-v01.mjs';

if (process.env.SHADOW_TEST_MODE !== '1') { console.error('run with SHADOW_TEST_MODE=1'); process.exit(2); }
const results = [];
async function drill(name, fn) { await fn(); results.push(name); }

// ---------- shared fixtures ----------
const after = new Date('2027-02-01T12:20:00Z');
const ARMED = { SHADOW_EXECUTION_ENABLED: 'true', SHADOW_LIVE_ARMED_UNTIL: '2027-02-15T00:00:00Z', BITSO_TRADE_API_KEY: 'tk', BITSO_TRADE_API_SECRET: 'ts', BITSO_READONLY_API_KEY: 'rk' };
const env = { ...ARMED };
const arm = (patch = {}, now = after) => { for (const k of Object.keys(env)) delete env[k]; Object.assign(env, ARMED, patch); __installTestHooks({ now, env }); };
const mandate = parseMandate('{"BTC":0.01249,"ADA":12000}');
const q = (btc, ada) => ({ BTC: { bid: btc * 0.9998, ask: btc * 1.0002 }, ADA: { bid: ada * 0.999, ask: ada * 1.001 } });
const refOf = qs => Object.fromEntries(Object.entries(qs).map(([a, x]) => [a, (x.bid + x.ask) / 2]));
const DEEP = { BTC: { bid: 1e6, ask: 1e6 }, ADA: { bid: 1e6, ask: 1e6 } };
const bal = () => ({ usd: { available: 0, total: 0 }, btc: { total: 0.01249 }, ada: { total: 12000 } });
const plan = (extra = {}) => planMandate({ previous: null, mandate, postures: { BTC: 'RISK_OFF', ADA: 'RISK_OFF' }, postureAt: after.toISOString(),
  balances: bal(), portfolioUsd: 10500, quotes: q(60000, 0.15), refPrices: refOf(q(60000, 0.15)), depthUsd: DEEP, now: after, ...extra });
const mkJournal = () => { const rows = new Map(), unknown = new Set(); return { rows, unknown,
  appendIfAbsent: async (id, m) => { if (rows.has(id)) return false; rows.set(id, m); return true; },
  markUnknown: async id => { unknown.add(id); }, unresolvedCount: async () => unknown.size }; };
const res = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const firstOrder = () => { const o = plan().report.orders.find(x => x.asset === 'BTC'); return translatePlannedOrder(o, q(60000, 0.15).BTC); };
const place = (c, spec) => c.placeLimitIoc({ book: spec.book, side: spec.side, major: Number(spec.major), price: Number(spec.price), originId: spec.originId });

// ---------- 1. Bitso down (network error / timeout / 5xx): outcome UNKNOWN, journaled, everything blocked ----------
await drill('bitso_down_network', async () => {
  arm(); const j = mkJournal(); let calls = 0;
  const c = makeBitsoTradeClient({ journal: j, fetchImpl: async () => { calls++; throw new Error('ECONNRESET'); } });
  const spec = firstOrder();
  await assert.rejects(place(c, spec), e => e instanceof TradeError && e.state === 'UNKNOWN');
  assert.equal(j.unknown.has(spec.originId), true, 'unknown outcome is journaled');
  await assert.rejects(place(c, { ...spec, originId: 'shadow-' + 'b'.repeat(24) }), /blocked_until_unknown_orders_reconciled/);
  assert.equal(calls, 1, 'no automatic retry and no second order while an outcome is unknown');
});
await drill('bitso_down_timeout', async () => {
  arm(); const j = mkJournal();
  const c = makeBitsoTradeClient({ journal: j, timeoutMs: 50, fetchImpl: () => new Promise(() => {}) });
  await assert.rejects(place(c, firstOrder()), e => e.state === 'UNKNOWN');
  assert.equal(await j.unresolvedCount(), 1);
});
await drill('bitso_down_http_503', async () => {
  arm(); const j = mkJournal();
  const c = makeBitsoTradeClient({ journal: j, fetchImpl: res(503, { success: false }) });
  await assert.rejects(place(c, firstOrder()), e => e.state === 'UNKNOWN' && /http_503/.test(e.code));
  assert.equal(await j.unresolvedCount(), 1);
});
await drill('bitso_unknown_then_reconcile_halts_on_surprise_fill', async () => {
  // After an UNKNOWN, reconciliation finds the order filled above the buy limit -> HALT.
  const now = new Date(+after + 15 * 60_000);
  const entry = { originId: 'shadow-' + 'c'.repeat(24), book: 'btc_usd', side: 'buy', major: '0.01000000', price: '60300', createdAt: after.toISOString() };
  const v = reconcileAll({ entries: [entry], venueOrders: [{ origin_id: entry.originId, book: 'btc_usd', side: 'buy', status: 'completed' }],
    tradesByOrigin: { [entry.originId]: [{ origin_id: entry.originId, book: 'btc_usd', side: 'buy', major: '0.01', price: '61000', fees_amount: '-0.2', fees_currency: 'usd' }] }, now });
  assert.equal(v.halt, true); assert.match(v.anomalies.join(), /fill_above_buy_limit/);
});

// ---------- 2. Corrupt / inconsistent price data: planner holds, nothing is planned ----------
await drill('corrupt_price_collar_breach', async () => {
  const qs = q(60000, 0.15); const ref = { ...refOf(qs), BTC: 66000 }; // venue 9% away from Kraken
  const r = plan({ refPrices: ref }); assert.equal(r.report.action, 'HOLD'); assert.match(r.report.why, /price_collar_breach:BTC/); assert.equal(r.report.orders.length, 0);
});
await drill('corrupt_price_nan_and_crossed_book', async () => {
  const bad = { BTC: { bid: NaN, ask: 60000 }, ADA: { bid: 0.15, ask: 0.15 } };
  assert.equal(plan({ quotes: bad, refPrices: { BTC: 60000, ADA: 0.15 } }).report.why, 'invalid_quote');
  const crossed = { BTC: { bid: 60100, ask: 60000 }, ADA: { bid: 0.15, ask: 0.1502 } };
  assert.equal(plan({ quotes: crossed, refPrices: { BTC: 60050, ADA: 0.1501 } }).report.why, 'invalid_quote');
  const wide = { BTC: { bid: 59000, ask: 61000 }, ADA: { bid: 0.15, ask: 0.1502 } };
  assert.equal(plan({ quotes: wide, refPrices: { BTC: 60000, ADA: 0.1501 } }).report.why, 'invalid_quote', 'spread > 1% is refused');
});
await drill('corrupt_price_missing_reference', async () => {
  assert.match(plan({ refPrices: { ADA: 0.15 } }).report.why, /reference_price_missing:BTC/);
});
await drill('stale_postures', async () => {
  assert.equal(plan({ postureAt: new Date(+after - 4 * 3600e3).toISOString() }).report.why, 'stale_or_missing_postures');
});
await drill('order_spec_rejects_out_of_band_values', async () => {
  const o = plan().report.orders.find(x => x.asset === 'BTC');
  assert.throws(() => translatePlannedOrder({ ...o, major: 1e3 }, q(60000, 0.15).BTC), /above_max_order_usd/);
  assert.throws(() => translatePlannedOrder({ ...o, major: -1 }, q(60000, 0.15).BTC), /bad_major/);
  assert.throws(() => translatePlannedOrder({ ...o, book: 'eth_mxn' }, q(60000, 0.15).BTC), /book_not_allowed/);
});

// ---------- 3. Double run: the same order can never be sent twice ----------
await drill('double_run_same_origin_id', async () => {
  arm(); const j = mkJournal(); let calls = 0;
  const ok = async () => { calls++; return { ok: true, status: 200, json: async () => ({ success: true, payload: { oid: 'x' } }) }; };
  const a = makeBitsoTradeClient({ journal: j, fetchImpl: ok }), b = makeBitsoTradeClient({ journal: j, fetchImpl: ok });
  const spec = firstOrder();
  const [r1, r2] = await Promise.allSettled([place(a, spec), place(b, spec)]);
  assert.equal([r1, r2].filter(r => r.status === 'fulfilled').length, 1, 'exactly one of two concurrent runs sends');
  assert.equal(calls, 1);
  await assert.rejects(place(a, spec), /duplicate_origin_id/);
});
await drill('double_run_planner_ids_are_deterministic', async () => {
  const a = plan().report.orders.map(o => o.clientOrderId), b = plan().report.orders.map(o => o.clientOrderId);
  assert.deepEqual(a, b, 'a re-run of the same hour plans the same ids (so the journal dedupes it)');
});
await drill('double_run_paper_competition_idempotent', async () => {
  const DAY = 86_400_000, start = Date.UTC(2026, 0, 1), d = 306, now = new Date(start + d * DAY + 3600e3);
  const sig = ROTATION_UNIVERSE.map(a => assetSignal({ asset: a, candles: Array.from({ length: d }, (_, i) => ({ t: start + i * DAY, close: 100 * 1.001 ** i })), now }));
  const px = Object.fromEntries(ROTATION_UNIVERSE.map(a => [a, 100 * 1.001 ** (d - 1)]));
  const s1 = stepRotationPaper({ previous: null, signals: sig, lastPx: { ...px, BTC: 60000, ADA: 0.15 }, now }).state;
  const s2 = stepRotationPaper({ previous: s1, signals: sig, lastPx: { ...px, BTC: 60000, ADA: 0.15 }, now: new Date(+now + 60_000) }).state;
  for (const p of Object.keys(s1.accounts)) assert.equal(s2.accounts[p].trades.length, s1.accounts[p].trades.length, p + ' trades once per closed day');
});

// ---------- 4. Database / balances unavailable: hold, never trade blind ----------
await drill('balances_unavailable', async () => {
  assert.equal(plan({ balances: null }).report.why, 'balances_unavailable');
});
await drill('position_shortfall_halts', async () => {
  assert.match(plan({ balances: { ...bal(), btc: { total: 0.005 } } }).report.why, /mandate_units_exceed_balance_reconcile:BTC/);
  const v = reconcileAll({ expectedUnits: { BTC: 0.01249 }, balances: { btc: { total: 0.01 } } });
  assert.equal(v.halt, true);
});
await drill('portfolio_unknown_or_cap_exceeded', async () => {
  assert.equal(plan({ portfolioUsd: 0 }).report.why, 'portfolio_value_unknown');
  assert.equal(plan({ portfolioUsd: 2000 }).report.why, 'mandate_exceeds_portfolio_cap', 'never manage more than 50% of the portfolio');
});

// ---------- 5. Account stop: latched at -20%, sells and stays stopped after a rebound ----------
await drill('account_stop_latches', async () => {
  const t = i => new Date(+after + i * 3600e3);
  const st = (prev, btc, ada, i) => planMandate({ previous: prev, mandate, postures: { BTC: 'RISK_ON', ADA: 'RISK_ON' }, postureAt: t(i).toISOString(), balances: bal(),
    portfolioUsd: 1e5, quotes: q(btc, ada), refPrices: refOf(q(btc, ada)), depthUsd: DEEP, now: t(i) });
  let r = st(null, 60000, 0.15, 0); assert.equal(r.report.action, 'NO_CHANGE');
  r = st(r.state, 45000, 0.11, 1); assert.equal(r.state.stopped, true); assert.match(r.state.stopReason, /mandate_drawdown/);
  assert.ok(r.report.orders.every(o => o.side === 'sell' && /account_stop/.test(o.reason)), 'stop sells');
  r = st(r.state, 70000, 0.2, 30); assert.equal(r.state.stopped, true, 'still stopped after a rebound'); assert.ok(r.report.orders.every(o => o.side !== 'buy'));
});
await drill('execution_throttle_latches', async () => {
  const s = plan().state; s.executions = Array.from({ length: 9 }, (_, i) => new Date(+after - i * 3600e3).toISOString()); s.throttled = true;
  assert.equal(plan({ previous: s }).report.why, 'execution_throttle_latched_requires_owner_reset');
});

// ---------- 6. Revoked / wrong key: rejected, never treated as filled, never retried ----------
await drill('revoked_key_rejected', async () => {
  arm(); const j = mkJournal(); let calls = 0;
  const c = makeBitsoTradeClient({ journal: j, fetchImpl: async () => { calls++; return res(401, { success: false, error: { code: '0201', message: 'invalid key' } })(); } });
  await assert.rejects(place(c, firstOrder()), e => e.state === 'REJECTED' && e.code === '0201');
  assert.equal(await j.unresolvedCount(), 0, 'a clean rejection is not an unknown outcome'); assert.equal(calls, 1);
});
await drill('missing_or_reused_key_refused', async () => {
  arm({ BITSO_TRADE_API_SECRET: '' }); assert.throws(() => makeBitsoTradeClient({ journal: mkJournal() }), /trade_key_missing/);
  arm({ BITSO_TRADE_API_KEY: 'rk' }); assert.throws(() => makeBitsoTradeClient({ journal: mkJournal() }), /must_differ_from_readonly/);
});

// ---------- 7. Shutdown / kill switch: disarming mid-session blocks the very next request ----------
await drill('kill_switch_mid_session', async () => {
  arm(); let calls = 0;
  const c = makeBitsoTradeClient({ journal: mkJournal(), fetchImpl: async () => { calls++; return res(200, { success: true, payload: {} })(); } });
  env.SHADOW_EXECUTION_ENABLED = 'false';
  await assert.rejects(place(c, firstOrder()), /execution_not_enabled/);
  await assert.rejects(c.cancelShadowOrders(['shadow-' + 'd'.repeat(24)]), /execution_not_enabled/);
  assert.equal(calls, 0, 'nothing reaches Bitso after the switch is off');
});
await drill('arm_expiry_and_go_live_date', async () => {
  arm({}, new Date('2027-02-15T00:00:01Z')); assert.throws(() => makeBitsoTradeClient({ journal: mkJournal() }), /arm_expired/);
  arm({ SHADOW_LIVE_ARMED_UNTIL: '2026-12-31T00:00:00Z' }, new Date('2026-12-15T00:00:00Z'));
  assert.throws(() => makeBitsoTradeClient({ journal: mkJournal() }), /before_go_live_date/);
});
await drill('planner_has_no_live_mode', async () => {
  assert.throws(() => plan({ dryRun: false }), /live_mode_not_available/);
  assert.equal(EXECUTOR_POLICY.maxPortfolioFraction < 1, true);
});

console.log('SHADOW_FAILURE_DRILLS=' + JSON.stringify({ ok: true, passed: results.length, drills: results, realOrders: 0 }));
