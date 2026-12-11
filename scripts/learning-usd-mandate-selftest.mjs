// Self-test: USD mandate (objective 15). DRY_RUN only, no network.
import assert from 'node:assert/strict';
import { planMandate, parseMandate, canonicalMandate, mandateAssets, EXECUTOR_POLICY } from '../src/learning/executor-v08.mjs';

const t0 = new Date('2027-01-10T12:20:00Z'), at = i => new Date(+t0 + i * 3600e3);
const q = (btc, eth) => ({ BTC: { bid: btc * 0.9998, ask: btc * 1.0002 }, ETH: { bid: eth * 0.9998, ask: eth * 1.0002 } });
const ref = qs => Object.fromEntries(Object.entries(qs).map(([a, x]) => [a, (x.bid + x.ask) / 2]));
const DEEP = { BTC: { bid: 1e6, ask: 1e6 }, ETH: { bid: 1e6, ask: 1e6 } };
const bal = { usd: { available: 0, total: 0 }, btc: { total: 0 }, eth: { total: 0 } };
const m = parseMandate('{"USD":{"BTC":600,"ETH":400}}');
const step = (prev, postures, qs, i) => planMandate({ previous: prev, mandate: m, postures, postureAt: at(i).toISOString(), balances: bal,
  portfolioUsd: 10000, quotes: qs, refPrices: ref(qs), depthUsd: DEEP, now: at(i) });

// Parsing
assert.deepEqual(m, { kind: 'usd', usd: { BTC: 600, ETH: 400 }, fraction: 0.5 });
assert.deepEqual(mandateAssets(m), ['BTC', 'ETH']);
assert.equal(parseMandate({ usd: { btc: 100 }, fraction: 1 }).fraction, 1);
assert.throws(() => parseMandate('{"USD":{"BTC":600},"ETH":1}'), /mixed_with_units/);
assert.throws(() => parseMandate('{"USD":{"SOL":600}}'), /not_supported:SOL/);
assert.throws(() => parseMandate('{"USD":{"BTC":10}}'), /too_small/);
assert.throws(() => parseMandate('{"USD":{"BTC":600},"fraction":1.5}'), /bad_fraction/);
assert.notEqual(canonicalMandate(m), canonicalMandate(parseMandate('{"USD":{"BTC":600,"ETH":400},"fraction":1}')));
assert.equal(canonicalMandate(m), canonicalMandate({ fraction: 0.5, usd: { ETH: 400, BTC: 600 }, kind: 'usd' }), 'key order is irrelevant');

// RISK_OFF from the start: stays in USD, no orders, virtual (no balance needed in DRY_RUN).
let r = step(null, { BTC: 'RISK_OFF', ETH: 'RISK_OFF' }, q(50000, 1500), 0);
assert.equal(r.report.action, 'NO_CHANGE'); assert.equal(r.report.mandateKind, 'usd'); assert.equal(r.report.funded, false);
assert.equal(r.report.mandate.valueUsd, 1000);
assert.ok(Math.abs(r.report.holdUnits.BTC - 600 / 50000) < 1e-9, 'HOLD benchmark fixed at the first hour');

// BTC regains trend: buys with HALF of its sleeve, keeps the other half as reserve, ETH untouched.
r = step(r.state, { BTC: 'RISK_ON', ETH: 'RISK_OFF' }, q(52000, 1500), 1);
const buy = r.report.orders.find(o => o.asset === 'BTC');
assert.equal(r.report.orders.length, 1); assert.equal(buy.side, 'buy'); assert.equal(buy.book, 'btc_usd');
assert.ok(Math.abs(buy.notionalUsd - 300 / (1 + EXECUTOR_POLICY.takerFee)) < 0.05, 'spends ~50%');
assert.equal(r.report.sleeves.BTC.reserveUsd, 300); assert.equal(r.report.sleeves.BTC.phase, 'FULL');

// Next hour, still RISK_ON: the reserve is never spent.
r = step(r.state, { BTC: 'RISK_ON', ETH: 'RISK_OFF' }, q(52500, 1500), 2);
assert.equal(r.report.orders.length, 0, 'no second buy with the reserve');

// RISK_OFF: sells the units, reserve resets; the next RISK_ON again buys half of the (new) total.
r = step(r.state, { BTC: 'RISK_OFF', ETH: 'RISK_OFF' }, q(51000, 1500), 30);
assert.equal(r.report.orders[0].side, 'sell'); assert.equal(r.report.sleeves.BTC.reserveUsd, 0); assert.equal(r.report.sleeves.BTC.units, 0);
const usdAfter = r.report.sleeves.BTC.usd;
r = step(r.state, { BTC: 'RISK_ON', ETH: 'RISK_OFF' }, q(53000, 1500), 60);
assert.ok(Math.abs(r.report.sleeves.BTC.reserveUsd - usdAfter / 2) < 0.01);

// Units mandates are untouched by this change.
const legacy = parseMandate('{"BTC":0.01249,"ADA":12000}');
assert.deepEqual(legacy, { BTC: 0.01249, ADA: 12000 }); assert.deepEqual(mandateAssets(legacy), ['BTC', 'ADA']);
assert.equal(canonicalMandate(legacy), JSON.stringify([['ADA', 12000], ['BTC', 0.01249]]));

// Live mode stays unavailable.
assert.throws(() => planMandate({ mandate: m, postures: {}, postureAt: t0.toISOString(), balances: bal, portfolioUsd: 1, quotes: q(1, 1), now: t0, dryRun: false }), /live_mode_not_available/);
console.log('SHADOW_USD_MANDATE_SELFTEST=' + JSON.stringify({ ok: true, realOrders: 0 }));
