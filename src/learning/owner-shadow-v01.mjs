// Owner shadow portfolio v0.1 — PAPER ONLY. Pure: no network, no DB, no orders.
//
// The owner keeps her real portfolio on HOLD until Shadow is autonomous (decision of
// 2026-12-04). This module runs Shadow's rules on a PAPER copy of that same portfolio and
// compares it, every hour, with her untouched HOLD. Rules declared 2026-12-04 00:40 CDMX,
// before the 4-dic close, and never changed after seeing results:
//
//  Crypto (BTC, ADA, AAVE) — "mitad" (BTC_TREND_HALF, current certainty leader, C3 pass):
//    each asset has its own sleeve. Closed daily candle below SMA200 (RISK_OFF) -> sell all of
//    that asset into the sleeve's USD. Above SMA200 (RISK_ON) and holding nothing -> buy back
//    with 50% of the sleeve's USD. Decided once per closed day. Cost 0.42% per side.
//  Stocks (ANT ref 83, ANTW ref 18.45) — "HALF30": a daily close >= ref x 1.30 sells half of
//    the original shares; if a later close is <= 85% of that sale price, the half is bought back
//    and the reference moves to the buy-back price. Cost 0.10% per side.
//  Fail closed: a missing or stale price for an asset means no decision for that asset and no
//    portfolio total for that run.
//  Every decision is graded 30 days later against not acting (after costs).
export const OWNER_SHADOW_VERSION = 'shadow_owner_portfolio_v0.1';
export const OWNER_HOLDINGS = Object.freeze({ AAVE: 61, ADA: 12000, BTC: 0.01249, ANT: 23, ANTW: 20 });
export const OWNER_RULES = Object.freeze({
  crypto: Object.freeze(['BTC', 'ADA', 'AAVE']), stocks: Object.freeze({ ANT: 83, ANTW: 18.45 }),
  reenterFraction: 0.5, takeProfit: 1.30, rebuyAt: 0.85,
  cost: Object.freeze({ crypto: 0.0042, stock: 0.001 }), gradeDays: 30
});
const DAY = 86_400_000;
const r2 = x => { const v = Math.round(x * 100) / 100; return v === 0 ? 0 : v; };
const r6 = x => Math.round(x * 1e6) / 1e6;

function grade(d, px, now) {
  if (d.result || !(px > 0) || +now - Date.parse(d.at) < OWNER_RULES.gradeDays * DAY) return;
  const c = d.cost, edge = d.side === 'sell' ? (d.px * (1 - c)) / px - 1 : (px * (1 - c)) / (d.px * (1 + c)) - 1;
  d.result = { gradedAt: new Date(+now).toISOString(), pxAfter: px, edgePct: r2(100 * edge), hit: edge > 0 };
}

/**
 * @param previous   prior state or null (starts the paper copy at today's prices)
 * @param crypto     { BTC: {posture, lastCloseDay}, ... } from assetSignal on closed daily candles
 * @param stocks     { ANT: {close, day}, ANTW: {...} } last CLOSED daily close
 * @param px         { BTC, ADA, AAVE, ANT, ANTW } latest price for marking (crypto last, stock last)
 */
export function stepOwnerShadow({ previous, crypto = {}, stocks = {}, px = {}, now = new Date() }) {
  const at = new Date(+now).toISOString();
  const s = previous ? structuredClone(previous) : null;
  const assets = Object.keys(OWNER_HOLDINGS);
  const priced = assets.filter(a => px[a] > 0);
  if (!s) {
    if (priced.length !== assets.length) return { state: null, report: { version: OWNER_SHADOW_VERSION, at, started: false, why: 'missing_prices:' + assets.filter(a => !(px[a] > 0)).join(',') } };
  }
  const st = s || { version: OWNER_SHADOW_VERSION, startedAt: at,
    startPx: Object.fromEntries(assets.map(a => [a, px[a]])),
    pos: Object.fromEntries(assets.map(a => [a, { units: OWNER_HOLDINGS[a], cashUsd: 0, lastDay: null,
      ...(OWNER_RULES.stocks[a] ? { ref: OWNER_RULES.stocks[a], soldUnits: 0, soldPx: null } : {}) }])),
    decisions: [] };
  const actions = [];
  for (const a of OWNER_RULES.crypto) {
    const sig = crypto[a], p = st.pos[a], c = OWNER_RULES.cost.crypto;
    if (!sig || !(px[a] > 0) || !sig.lastCloseDay || sig.lastCloseDay === p.lastDay) continue;
    if (sig.posture === 'RISK_OFF' && p.units > 0) {
      const usd = p.units * px[a] * (1 - c);
      st.decisions.push({ at, asset: a, side: 'sell', units: r6(p.units), px: px[a], cost: c, why: 'below_sma200', result: null });
      actions.push(`${a}:SELL_ALL`); p.cashUsd += usd; p.units = 0;
    } else if (sig.posture === 'RISK_ON' && p.units === 0 && p.cashUsd > 0) {
      const spend = p.cashUsd * OWNER_RULES.reenterFraction, units = spend / (px[a] * (1 + c));
      st.decisions.push({ at, asset: a, side: 'buy', units: r6(units), px: px[a], cost: c, why: 'above_sma200_half', result: null });
      actions.push(`${a}:BUY_HALF`); p.cashUsd -= spend; p.units = units;
    }
    if (sig.posture === 'RISK_ON' || sig.posture === 'RISK_OFF') p.lastDay = sig.lastCloseDay;
  }
  for (const [a] of Object.entries(OWNER_RULES.stocks)) {
    const k = stocks[a], p = st.pos[a], c = OWNER_RULES.cost.stock;
    if (!k || !(k.close > 0) || !k.day || k.day === p.lastDay) continue;
    p.lastDay = k.day;
    if (p.soldUnits === 0 && k.close >= p.ref * OWNER_RULES.takeProfit) {
      const units = OWNER_HOLDINGS[a] / 2;
      st.decisions.push({ at, asset: a, side: 'sell', units, px: k.close, cost: c, why: `close_${k.close}>=ref_${p.ref}x1.30`, result: null });
      actions.push(`${a}:SELL_HALF`); p.cashUsd += units * k.close * (1 - c); p.units -= units; p.soldUnits = units; p.soldPx = k.close;
    } else if (p.soldUnits > 0 && k.close <= p.soldPx * OWNER_RULES.rebuyAt) {
      const units = (p.cashUsd) / (k.close * (1 + c));
      st.decisions.push({ at, asset: a, side: 'buy', units: r6(units), px: k.close, cost: c, why: `close_${k.close}<=sold_${p.soldPx}x0.85`, result: null });
      actions.push(`${a}:REBUY_HALF`); p.units += units; p.cashUsd = 0; p.soldUnits = 0; p.soldPx = null; p.ref = k.close;
    }
  }
  for (const d of st.decisions) grade(d, px[d.asset], now);
  const allPriced = priced.length === assets.length;
  const simUsd = allPriced ? assets.reduce((x, a) => x + st.pos[a].cashUsd + st.pos[a].units * px[a], 0) : null;
  const holdUsd = allPriced ? assets.reduce((x, a) => x + OWNER_HOLDINGS[a] * px[a], 0) : null;
  const graded = st.decisions.filter(d => d.result), hits = graded.filter(d => d.result.hit).length;
  return { state: st, report: { version: OWNER_SHADOW_VERSION, at, started: true, startedAt: st.startedAt, actions,
    simUsd: simUsd == null ? null : r2(simUsd), holdUsd: holdUsd == null ? null : r2(holdUsd),
    extraUsd: simUsd == null ? null : r2(simUsd - holdUsd), extraPct: simUsd == null ? null : r2(100 * (simUsd / holdUsd - 1)),
    positions: Object.fromEntries(assets.map(a => [a, { units: r6(st.pos[a].units), cashUsd: r2(st.pos[a].cashUsd) }])),
    decisions: { total: st.decisions.length, graded: graded.length, hits, hitPct: graded.length ? r2(100 * hits / graded.length) : null },
    missing: assets.filter(a => !(px[a] > 0)), realOrders: 0 } };
}
