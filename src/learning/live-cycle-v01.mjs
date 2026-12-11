// Live cycle orchestrator (objective 16). Wires the pieces that already exist, in the only
// order that is allowed, with every dependency injected so it can be tested without a key:
//
//   1. preflightLiveCycle   single-process lock + live lock + zero UNKNOWN + no latched halt
//   2. plan()               the executor planner in LIVE mode (still refused by this build)
//   3. translatePlannedOrder limit-IOC spec with a price collar, per order
//   4. tradeClient.placeLimitIoc  sequential; the first failure stops the rest of the cycle
//   5. lock released in every path
//
// Nothing here retries an order. An UNKNOWN outcome is journaled by the trade client and blocks
// every later cycle until reconciliation resolves it. Live mode is still impossible: the planner
// throws `live_mode_not_available_in_this_build`, the trade client refuses before go-live, and the
// runner script only runs with SHADOW_LIVE_RUNNER_ENABLED=true.
import { preflightLiveCycle } from './live-runner-guard-v01.mjs';
import { translatePlannedOrder } from './bitso-order-spec.mjs';

export const LIVE_CYCLE_VERSION = 'shadow_live_cycle_v0.1';

export async function runLiveCycle({ db, journal, executorState = null, plan, quotes, makeTradeClient, armCheck, now = new Date() }) {
  const base = { version: LIVE_CYCLE_VERSION, at: new Date(+now).toISOString() };
  const pre = await preflightLiveCycle({ db, journal, executorState, ...(armCheck ? { armCheck } : {}) });
  if (!pre.ok) return { ...base, ok: true, traded: false, stage: 'preflight', reason: pre.reason, sent: [], realOrders: 0 };
  const sent = [];
  try {
    let planned;
    try { planned = await plan(); } catch (e) { return { ...base, ok: true, traded: false, stage: 'plan', reason: String(e.message || e), sent, realOrders: 0 }; }
    const orders = planned?.report?.orders || [];
    if (!orders.length) return { ...base, ok: true, traded: false, stage: 'plan', reason: planned?.report?.why || 'no_orders', sent, realOrders: 0 };
    let client;
    try { client = makeTradeClient({ journal }); } catch (e) { return { ...base, ok: true, traded: false, stage: 'client', reason: String(e.message || e), sent, realOrders: 0 }; }
    for (const o of orders) {
      let spec;
      try { spec = translatePlannedOrder(o, quotes[o.asset]); }
      catch (e) { return { ...base, ok: false, traded: sent.length > 0, stage: 'translate', reason: String(e.message || e), sent, realOrders: sent.length }; }
      try {
        const res = await client.placeLimitIoc({ book: spec.book, side: spec.side, major: Number(spec.major), price: Number(spec.price), originId: spec.originId });
        sent.push({ originId: spec.originId, book: spec.book, side: spec.side, major: spec.major, price: spec.price, oid: res?.oid ?? null });
      } catch (e) {
        // UNKNOWN is already journaled by the client; REJECTED is not retried. Stop the cycle either way.
        return { ...base, ok: false, traded: sent.length > 0, stage: 'send', reason: `${e.state || 'ERROR'}:${e.code || e.message}`, failedOriginId: spec.originId, sent, realOrders: sent.length };
      }
    }
    return { ...base, ok: true, traded: true, stage: 'sent', reason: null, sent, realOrders: sent.length };
  } finally { await pre.lock.release(); }
}
