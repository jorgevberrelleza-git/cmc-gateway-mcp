#!/usr/bin/env node
// Owner shadow portfolio runner — PAPER ONLY, hourly. Public data only (Kraken for crypto,
// Yahoo chart API for ANT/ANTW). No keys, no order endpoints, no real money.
// One row per snapshot in learning_shadow_v2_evaluations (strategy_version = OWNER_SHADOW_VERSION),
// inside one advisory-locked transaction (60017/11).
import pg from 'pg';
import { assetSignal } from '../src/learning/rotation-paper-v01.mjs';
import { stepOwnerShadow, OWNER_SHADOW_VERSION, OWNER_RULES } from '../src/learning/owner-shadow-v01.mjs';

const KRAKEN = { BTC: 'XBTUSD', ADA: 'ADAUSD', AAVE: 'AAVEUSD' };
const fail = m => { throw Error('owner_shadow:' + m); };
if (!process.env.DATABASE_URL) fail('DATABASE_URL_required');
async function getJson(url, ms = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 shadow-research/owner-0.1' } }); if (!r.ok) throw Error('HTTP' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
const now = new Date(), crypto = {}, stocks = {}, px = {}, dataErrors = [];
for (const a of OWNER_RULES.crypto) {
  try {
    const j = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${KRAKEN[a]}&interval=1440`);
    if (j.error?.length) throw Error(j.error.join(','));
    const rows = Object.entries(j.result).find(([k]) => k !== 'last')?.[1];
    crypto[a] = assetSignal({ asset: a, candles: rows.map(k => ({ t: k[0] * 1000, close: +k[4] })), now });
  } catch (e) { dataErrors.push(`${a}:candles:${e.message}`); }
  try {
    const j = await getJson(`https://api.kraken.com/0/public/Ticker?pair=${KRAKEN[a]}`);
    if (j.error?.length) throw Error(j.error.join(','));
    const v = Number(Object.values(j.result)[0]?.c?.[0]); if (!(v > 0)) throw Error('bad_last'); px[a] = v;
  } catch (e) { dataErrors.push(`${a}:last:${e.message}`); }
}
for (const a of Object.keys(OWNER_RULES.stocks)) {
  try {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${a}?range=10d&interval=1d`);
    const r = j?.chart?.result?.[0]; if (!r) throw Error('no_result');
    const ts = r.timestamp || [], closes = r.indicators?.quote?.[0]?.close || [];
    const sessionEnd = Number(r.meta?.currentTradingPeriod?.regular?.end) * 1000;
    const sessionStart = Number(r.meta?.currentTradingPeriod?.regular?.start) * 1000;
    // Last CLOSED daily candle: drop today's candle while today's regular session has not ended.
    const rows = ts.map((t, i) => ({ t: t * 1000, close: closes[i] })).filter(x => x.close > 0)
      .filter(x => !(x.t >= sessionStart && +now < sessionEnd));
    const last = rows[rows.length - 1];
    if (!last) throw Error('no_closed_candle');
    if (+now - last.t > 5 * 86_400_000) throw Error('stale_close');
    stocks[a] = { close: last.close, day: new Date(last.t).toISOString().slice(0, 10) };
    const m = Number(r.meta?.regularMarketPrice); px[a] = m > 0 ? m : last.close;
  } catch (e) { dataErrors.push(`${a}:yahoo:${e.message}`); }
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'disable' ? false : undefined });
let report = null, saved = false, duplicate = false;
await db.connect();
try {
  await db.query('begin');
  const lock = await db.query('select pg_try_advisory_xact_lock($1::integer,$2::integer) as acquired', [60017, 11]);
  if (lock.rows[0]?.acquired !== true) fail('concurrent_owner_shadow_locked');
  const snap = (await db.query('select id from learning_snapshots order by generated_at desc,id desc limit 1')).rows[0];
  if (!snap) fail('latest_snapshot_missing');
  const prevRow = (await db.query('select snapshot_id,asset_assessments from learning_shadow_v2_evaluations where strategy_version=$1 order by id desc limit 1', [OWNER_SHADOW_VERSION])).rows[0];
  if (prevRow && String(prevRow.snapshot_id) === String(snap.id)) { duplicate = true; report = prevRow.asset_assessments.owner.report; }
  else {
    const out = stepOwnerShadow({ previous: prevRow?.asset_assessments?.owner?.state || null, crypto, stocks, px, now });
    report = { ...out.report, dataErrors };
    if (out.state) {
      const ins = await db.query(
        'insert into learning_shadow_v2_evaluations (snapshot_id,generated_at,strategy_version,regime,consistency,asset_assessments,external_research_trigger,execution_enabled) values ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,false) on conflict (snapshot_id,strategy_version) do nothing returning id',
        [snap.id, report.at, OWNER_SHADOW_VERSION, JSON.stringify({ kind: 'OWNER_SHADOW_PORTFOLIO', realOrders: 0, executionEnabled: false }),
          JSON.stringify({ simOnly: true, pricing: 'kraken_last_and_yahoo_last_plus_costs', closedDailyCandlesOnly: true }),
          JSON.stringify({ owner: { report, state: out.state } }), JSON.stringify({ required: false, mode: 'PAPER', realOrders: 0 })]);
      if (ins.rowCount !== 1) fail('unexpected_snapshot_conflict_rollback');
      saved = true;
    }
  }
  await db.query('commit');
} catch (e) { try { await db.query('rollback'); } catch { /* keep original */ } throw e; }
finally { await db.end(); }
console.log('SHADOW_OWNER=' + JSON.stringify({ ok: true, saved, duplicate, ...report, realOrders: 0 }));
