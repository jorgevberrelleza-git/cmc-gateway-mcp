// Shadow failure drills that need a real Postgres (postgres CI job, after migrations).
//  - double run: two live runners -> only one gets the advisory lock;
//  - journal on Postgres: same origin_id twice -> second is refused; UNKNOWN blocks;
//  - database down: the paper runner exits non-zero and writes/sends nothing.
// No keys, no order endpoints.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { preflightLiveCycle } from '../src/learning/live-runner-guard-v01.mjs';
import { makePgOrderJournal } from '../src/learning/order-journal-pg.mjs';

const url = process.env.DATABASE_URL; if (!url) throw new Error('DATABASE_URL_required');
const ssl = process.env.PGSSL === 'disable' ? false : undefined;
const a = new pg.Client({ connectionString: url, ssl }), b = new pg.Client({ connectionString: url, ssl });
await a.connect(); await b.connect();
const done = [];
try {
  // 1. double live runner
  const armed = () => true;
  const ga = await preflightLiveCycle({ db: a, journal: { mode: 'LIVE', unresolvedCount: async () => 0 }, armCheck: armed });
  const gb = await preflightLiveCycle({ db: b, journal: { mode: 'LIVE', unresolvedCount: async () => 0 }, armCheck: armed });
  assert.equal(ga.ok, true); assert.equal(gb.ok, false); assert.equal(gb.reason, 'another_live_runner_holds_the_lock');
  await ga.lock.release();
  const gc = await preflightLiveCycle({ db: b, journal: { mode: 'LIVE', unresolvedCount: async () => 0 }, armCheck: armed });
  assert.equal(gc.ok, true); await gc.lock.release();
  done.push('db_double_live_runner_lock');

  // 2. journal dedupe + UNKNOWN blocking on the real table (REHEARSAL mode rows are cleaned up)
  const j = makePgOrderJournal(a, { mode: 'REHEARSAL' }), id = 'shadow-' + 'e'.repeat(24);
  await a.query('delete from shadow_order_journal where origin_id=$1', [id]);
  const meta = { book: 'btc_usd', side: 'sell', major: '0.01000000', price: '60000' };
  const [x, y] = await Promise.all([j.appendIfAbsent(id, meta), makePgOrderJournal(b, { mode: 'REHEARSAL' }).appendIfAbsent(id, meta)]);
  assert.equal([x, y].filter(Boolean).length, 1, 'only one concurrent insert wins');
  const before = await j.unresolvedCount(); await j.markUnknown(id);
  assert.equal(await j.unresolvedCount(), before + 1);
  await a.query('delete from shadow_order_journal where origin_id=$1', [id]);
  done.push('db_journal_dedupe_and_unknown');
} finally { await a.end(); await b.end(); }

// 3. database down: paper runner against an unreachable DB fails closed
const run = spawnSync('node', ['scripts/learning-rotation-paper.mjs'], { encoding: 'utf8', timeout: 150000,
  env: { ...process.env, DATABASE_URL: 'postgresql://postgres:x@127.0.0.1:1/none', PGSSL: 'disable' } });
assert.notEqual(run.status, 0, 'runner must fail when the DB is down');
assert.equal(/SHADOW_ROTATION=.*"ok":true/.test(run.stdout || ''), false, 'no success line');
done.push('db_down_runner_fails_closed');
console.log('SHADOW_FAILURE_DRILLS_DB=' + JSON.stringify({ ok: true, passed: done.length, drills: done, realOrders: 0 }));
