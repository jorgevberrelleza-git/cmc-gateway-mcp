// Live runner guard (objective 16, review finding M2). Pure orchestration of the
// checks that MUST pass before a live cycle may even build the trade client:
//   1. single process: a session-level Postgres advisory lock on its own key,
//      held for the whole live cycle (a second runner exits without trading);
//   2. live lock: assertLiveArmed() (enable flag, bounded arm window, go-live date, separate key);
//   3. no unknown outcomes: the LIVE journal has zero UNKNOWN rows;
//   4. no latched halt: executor state not stopped / throttled.
// Any failure returns { ok:false, reason } and the caller must not trade. Never throws
// past the caller with the lock held: release() is idempotent and always safe.
import { assertLiveArmed } from './bitso-trade-client.mjs';

export const LIVE_RUNNER_LOCK = Object.freeze([60017, 99]);
export const LIVE_GUARD_VERSION = 'shadow_live_guard_v0.1';

export async function acquireLiveRunnerLock(db) {
  const r = await db.query('select pg_try_advisory_lock($1::integer,$2::integer) as acquired', LIVE_RUNNER_LOCK);
  const held = r.rows?.[0]?.acquired === true;
  let released = !held;
  return { held, async release() {
    if (released) return; released = true;
    await db.query('select pg_advisory_unlock($1::integer,$2::integer)', LIVE_RUNNER_LOCK);
  } };
}

/**
 * @param db      pg client (dedicated connection for the whole live cycle)
 * @param journal LIVE order journal (makePgOrderJournal(db,{mode:'LIVE'}))
 * @param executorState latest executor state (or null)
 * @param armCheck injectable only for tests; defaults to the real assertLiveArmed
 */
export async function preflightLiveCycle({ db, journal, executorState = null, armCheck = assertLiveArmed }) {
  const base = { version: LIVE_GUARD_VERSION, at: new Date().toISOString() };
  if (journal?.mode !== 'LIVE') return { ...base, ok: false, reason: 'journal_must_be_live_mode', lock: null };
  const lock = await acquireLiveRunnerLock(db);
  const fail = async reason => { await lock.release(); return { ...base, ok: false, reason, lock: null }; };
  if (!lock.held) return { ...base, ok: false, reason: 'another_live_runner_holds_the_lock', lock: null };
  try { armCheck(); } catch (e) { return fail(String(e.message || e)); }
  let unknown;
  try { unknown = await journal.unresolvedCount(); } catch { return fail('journal_unavailable'); }
  if (unknown !== 0) return fail('unknown_orders_need_reconciliation:' + unknown);
  if (executorState?.stopped) return fail('account_stop_latched');
  if (executorState?.throttled) return fail('execution_throttle_latched');
  return { ...base, ok: true, reason: null, lock };
}
