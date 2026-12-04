import assert from 'node:assert/strict';
import { stepOwnerShadow, OWNER_HOLDINGS } from '../src/learning/owner-shadow-v01.mjs';

const t0 = new Date('2026-12-04T22:15:00Z'), day = n => new Date(+t0 + n * 86_400_000);
const px0 = { BTC: 52000, ADA: 0.13, AAVE: 80, ANT: 121, ANTW: 19 };
const off = d => ({ BTC: { posture: 'RISK_OFF', lastCloseDay: d }, ADA: { posture: 'RISK_OFF', lastCloseDay: d }, AAVE: { posture: 'RISK_OFF', lastCloseDay: d } });

// Missing price -> does not start.
assert.equal(stepOwnerShadow({ previous: null, px: { ...px0, ANTW: null }, now: t0 }).report.started, false);

// Start: crypto below SMA200 -> sell all; ANT closed at 121 >= 83*1.3 -> sell half; ANTW 19 < 23.99 -> keep.
let o = stepOwnerShadow({ previous: null, crypto: off('2026-12-04'), stocks: { ANT: { close: 121, day: '2026-12-04' }, ANTW: { close: 19, day: '2026-12-04' } }, px: px0, now: t0 });
assert.deepEqual(o.report.actions.sort(), ['AAVE:SELL_ALL', 'ADA:SELL_ALL', 'ANT:SELL_HALF', 'BTC:SELL_ALL']);
assert.equal(o.state.pos.ANT.units, 11.5); assert.equal(o.state.pos.ANTW.units, 20);
const hold0 = Object.entries(OWNER_HOLDINGS).reduce((x, [a, u]) => x + u * px0[a], 0);
assert.equal(o.report.holdUsd, Math.round(hold0 * 100) / 100);
assert.ok(o.report.extraUsd < 0 && o.report.extraUsd > -40, 'only costs on day 1');
assert.equal(o.report.realOrders, 0);

// Same closed day again -> idempotent.
const again = stepOwnerShadow({ previous: o.state, crypto: off('2026-12-04'), stocks: { ANT: { close: 121, day: '2026-12-04' } }, px: px0, now: new Date(+t0 + 3600e3) });
assert.deepEqual(again.report.actions, []); assert.equal(again.state.decisions.length, 4);

// Crypto keeps falling, ANT falls 20% -> sim beats HOLD; ANT rebuy (<= 121*0.85 = 102.85).
const px1 = { BTC: 45000, ADA: 0.11, AAVE: 70, ANT: 100, ANTW: 18 };
o = stepOwnerShadow({ previous: o.state, crypto: off('2026-12-10'), stocks: { ANT: { close: 100, day: '2026-12-10' }, ANTW: { close: 18, day: '2026-12-10' } }, px: px1, now: day(6) });
assert.deepEqual(o.report.actions, ['ANT:REBUY_HALF']); assert.ok(o.state.pos.ANT.units > 23, 'rebuys more shares than sold');
assert.equal(o.state.pos.ANT.ref, 100);
assert.ok(o.report.extraUsd > 0, 'cash avoided the crypto drop');

// Crypto regains trend -> buys back with half of the sleeve cash.
const on = { BTC: { posture: 'RISK_ON', lastCloseDay: '2027-01-20' }, ADA: { posture: 'RISK_OFF', lastCloseDay: '2027-01-20' }, AAVE: { posture: 'ABSTAIN', lastCloseDay: null } };
const cashBefore = o.state.pos.BTC.cashUsd;
o = stepOwnerShadow({ previous: o.state, crypto: on, stocks: {}, px: { ...px1, BTC: 60000 }, now: day(47) });
assert.deepEqual(o.report.actions, ['BTC:BUY_HALF']); assert.ok(Math.abs(o.state.pos.BTC.cashUsd - cashBefore / 2) < 0.01);

// 30-day grading happens at the first run after 30 days, at that run's price:
// BTC sold at 52000 and was 60000 on day 47 -> miss; ADA sold at 0.13, 0.11 on day 47 -> hit.
const btcSell = o.state.decisions.find(d => d.asset === 'BTC' && d.side === 'sell');
assert.equal(btcSell.result.hit, false); assert.equal(btcSell.result.pxAfter, 60000);
assert.equal(o.state.decisions.find(d => d.asset === 'ADA').result.hit, true);
o = stepOwnerShadow({ previous: o.state, crypto: {}, stocks: {}, px: { ...px1, BTC: 45000 }, now: day(48) });
assert.equal(o.state.decisions.find(d => d.asset === 'BTC' && d.side === 'sell').result.pxAfter, 60000, 'graded once');
assert.ok(o.report.decisions.graded >= 4);

// Missing price later -> no total, no crash.
const m = stepOwnerShadow({ previous: o.state, px: { ...px1, ANT: null }, now: day(49) });
assert.equal(m.report.simUsd, null); assert.deepEqual(m.report.missing, ['ANT']);
console.log('SHADOW_OWNER_SELFTEST=' + JSON.stringify({ ok: true, realOrders: 0 }));
