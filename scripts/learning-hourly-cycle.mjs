import { spawnSync } from 'node:child_process';
import { validateShadowRuntimeConfig } from '../src/learning/runtime-config.mjs';
import { createLearningStore } from '../src/learning/storage.mjs';
import { assessNodeRuntimeSecurity } from '../src/learning/node-runtime-security.mjs';
import { publishStatus } from '../src/learning/status-publish-v01.mjs';

const config = validateShadowRuntimeConfig(process.env);
if (!config.ready_for_shadow) {
  console.error(JSON.stringify({
    ok: false,
    stage: 'configuration_preflight',
    errors: config.errors,
    warnings: config.warnings,
    execution_enabled: false
  }, null, 2));
  process.exit(2);
}

// SHADOW_LEAN_MODE=true: run only what feeds decisions (collector snapshot for the
// cycle id, trend ledger v0.7, executor). Research modules stay in the codebase and
// come back by removing the flag. Collector skips the ~18s/asset Bitso WebSocket
// microstructure capture and DefiLlama, which no decision path consumes.
const LEAN = String(process.env.SHADOW_LEAN_MODE || 'false').toLowerCase() === 'true';
const LEAN_ENV = LEAN ? { ...process.env, LEARNING_INCLUDE_MICROSTRUCTURE: 'false', DEFILLAMA_ENABLED: 'false' } : process.env;
const allSteps = [
  ['collector', ['run', 'learning:collector']],
  ['shadow-v2-bootstrap', ['run', 'learning:v2:bootstrap']],
  ['shadow-v2', ['run', 'learning:v2:latest']],
  ['portfolio-seed', ['run', 'learning:portfolio:seed']],
  ['reasoner', ['run', 'learning:reasoner']],
  ['paper-fill', ['run', 'learning:paper:fill']],
  ['portfolio-mark', ['run', 'learning:portfolio:mark']],
  ['outcomes', ['run', 'learning:outcomes']],
  ['watchdog', ['run', 'learning:watchdog']],
  ['report', ['run', 'learning:report']]
];
const steps = LEAN ? allSteps.filter(([name]) => name === 'collector') : allSteps;

const cycleStarted = new Date();
const results = [];
for (const [name, args] of steps) {
  const stepStarted = Date.now();
  const run = spawnSync('npm', args, { encoding: 'utf8', env: LEAN_ENV });
  const durationMs = Date.now() - stepStarted;
  results.push({
    name,
    status: run.status,
    ok: run.status === 0,
    duration_ms: durationMs,
    stdout_tail: String(run.stdout || '').trim().slice(name === 'shadow-v2' ? -9000 : -2000),
    stderr_tail: String(run.stderr || '').trim().slice(-2000)
  });
  if (name === 'collector' && run.status !== 0) break;
}

const cycleCompleted = new Date();
const coreOk = results.every(x => x.ok);
const collectorOk = results.find(x => x.name === 'collector')?.ok === true;
const cycleStatus = coreOk ? 'success' : collectorOk ? 'partial' : 'error';
let telemetrySaved = false;
let telemetryError = null;

try {
  const store = createLearningStore();
  try {
    const row = await store.saveRuntimeCycle({
      cycleKey: `hourly:${cycleStarted.toISOString()}`,
      startedAt: cycleStarted.toISOString(),
      completedAt: cycleCompleted.toISOString(),
      status: cycleStatus,
      durationMs: cycleCompleted.getTime() - cycleStarted.getTime(),
      steps: results.map(x => ({
        name: x.name,
        status: x.status,
        ok: x.ok,
        duration_ms: x.duration_ms
      })),
      configFingerprint: config.config_fingerprint
    });
    telemetrySaved = Boolean(row);
  } finally {
    await store.close();
  }
} catch (error) {
  telemetryError = error?.message || String(error);
}

const ok = coreOk && telemetryError == null;

let v02OneShot = null;
if (String((LEAN?undefined:process.env.LEARNING_V02_RUN_ONCE) || '').toLowerCase() === 'true') {
  const run = spawnSync('npm', ['run', 'learning:v02:outcomes'], {
    encoding: 'utf8',
    env: { ...process.env, LEARNING_V02_OUTCOME_HOURS: process.env.LEARNING_V02_OUTCOME_HOURS || '96' }
  });
  v02OneShot = {
    attempted: true,
    status: run.status,
    ok: run.status === 0,
    stdout_tail: String(run.stdout || '').trim().slice(-12000),
    stderr_tail: String(run.stderr || '').trim().slice(-4000),
    execution_enabled: false
  };
}

/*
 * Lightweight daily research evidence. Runs inside the existing hourly cron
 * only at 00:15 UTC when explicitly enabled; never affects the core cycle,
 * calls external research, or places orders.
 */
let v02DailyReport = null;
if (String((LEAN?undefined:process.env.LEARNING_V02_DAILY_REPORT) || 'false').toLowerCase() === 'true'
    && cycleStarted.getUTCHours() === 0
    && v02OneShot == null) {
  const run = spawnSync('npm', ['run', 'learning:v02:outcomes'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      LEARNING_V02_OUTCOME_HOURS: process.env.LEARNING_V02_OUTCOME_HOURS || '96',
      LEARNING_V02_COMPACT_ONLY: 'true'
    }
  });
  const compactLine = String(run.stdout || '').split(/\r?\n/)
    .find(line => line.startsWith('V02_COMPACT_SUMMARY=')) || null;
  v02DailyReport = {
    attempted: true,
    ok: run.status === 0 && compactLine != null,
    status: run.status,
    compact_summary: compactLine ? compactLine.slice(0, 10500) : null,
    stderr_tail: String(run.stderr || '').trim().slice(-1500),
    execution_enabled: false
  };
}

/*
 * GEO intelligence runs in the existing cron every 3 hours when enabled.
 * It cannot change the core cycle outcome or create a trade. Any fetch/DB
 * failure is reported explicitly as a geo sidecar error.
 */
let geoScan = null;
if (String((LEAN?undefined:process.env.LEARNING_GEO_ENABLED) || 'false').toLowerCase() === 'true'
    && cycleStarted.getUTCHours() % 3 === 0
    && collectorOk) {
  const geo = spawnSync('npm', ['run','learning:geo:scan'],{
    encoding:'utf8',
    env:process.env,
    timeout:45000,
    maxBuffer:2*1024*1024
  });
  const compact = String(geo.stdout || '').split(/\r?\n/).find(x=>x.startsWith('GEO_COMPACT_SUMMARY='));
  geoScan = {
    attempted: true,
    ok:geo.status===0 && Boolean(compact),
    status:geo.status,
    compact_summary:compact ? compact.slice(0, 9000) : null,
    stderr_tail:String(geo.stderr || '').trim().slice(-1500),
    execution_enabled:false
  };
}

/* GEO v0.2 is an optional, read-only companion to the v0.1 scan. */
let geoV02Scan=null;
if (String((LEAN?undefined:process.env.LEARNING_GEO_V02_ENABLED) || 'false').toLowerCase()==='true'
    && geoScan?.attempted === true
    && collectorOk) {
  const run=spawnSync('npm',['run','learning:geo:v02:scan'],{
    encoding:'utf8',
    env:process.env,
    timeout:60000,
    maxBuffer:2*1024*1024
  });
  const line=String(run.stdout || '').split(/\r?\n/).find(x=>x.startsWith('GEO_V02_SUMMARY='))||null;
  geoV02Scan={
    attempted:true,
    ok:run.status===0&&Boolean(line),
    status:run.status,
    summary:line ? line.slice(0,14500) : null,
    stderr_tail:String(run.stderr||'').trim().slice(-1600),
    execution_enabled:false
  };
}

// Fixed 4h walk-forward benchmark, next-day sidecar only, no paid/market calls.
let walkforwardReport=null;
if (String((LEAN?undefined:process.env.LEARNING_WALKFORWARD_REPORT_ENABLED)||'false').toLowerCase()==='true'
    && cycleStarted.getUTCHours()===1 && collectorOk) {
  const r=spawnSync('npm',['run','learning:walkforward:report'],{
    encoding:'utf8',env:process.env,timeout:25000,maxBuffer:1024*1024
  });
  const line=String(r.stdout||'').split(/\r?\n/)
    .find(x=>x.startsWith('SHADOW_WALKFORWARD_SUMMARY='))||null;
  walkforwardReport={
    attempted:true,ok:r.status===0&&!!line,status:r.status,
    summary:line?line.slice(0,13000):null,
    stderr_tail:String(r.stderr||'').trim().slice(-800),
    position_change_allowed:false,execution_enabled:false
  };
}

// Official CMC skills marketplace playbook: once daily, read the stored
// evidence and select research priorities with ZERO additional network calls.
let skillsDaily=null;
if(String((LEAN?undefined:process.env.LEARNING_SKILLS_DAILY_ENABLED)||'false').toLowerCase()==='true'
    && cycleStarted.getUTCHours()===2 && collectorOk){
  const run=spawnSync('npm',['run','learning:skills:daily'],{
    encoding:'utf8',env:process.env,timeout:23000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_SKILLS_DAILY='))||null;
  skillsDaily={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,9000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-450),
    external_calls_made:0,paid_ai_calls_made:0,execution_enabled:false
  };
}

// Research-only capital preservation comparison. Runs once daily using
// already saved snapshots, NOT the production portfolio ledger.
let defensiveResearch=null;
if(String((LEAN?undefined:process.env.LEARNING_DEFENSIVE_REPORT_ENABLED)||'false').toLowerCase()==='true'
  && cycleStarted.getUTCHours()===3 && collectorOk) {
  const run=spawnSync('npm',['run','learning:defensive:paper:report'],{
    encoding:'utf8',env:process.env,timeout:25000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_DEFENSIVE_RESEARCH='))||null;
  defensiveResearch={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    compact_summary:line?line.slice(0,14000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-700),
    external_calls_made:0,paid_ai_calls_made:0,execution_enabled:false
  };
}

// Immutable forward-only research tape: each hourly snapshot is evaluated
// exactly once, with only the prior already-observed snapshot. No positions,
// paper orders, accounts, remote APIs or paid reasoning are accessed.
let forwardRulesV03=null;
if(String((LEAN?undefined:process.env.LEARNING_RULES_V03_FORWARD_ENABLED)||'false').toLowerCase()==='true'
   && collectorOk) {
 const run=spawnSync('npm',['run','learning:rules:v03:forward'],{
   encoding:'utf8',env:process.env,timeout:20000,maxBuffer:1024*1024
 });
 const line=String(run.stdout||'').split(/\r?\n/)
   .find(x=>x.startsWith('SHADOW_RULES_FORWARD='))||null;
 forwardRulesV03={
   attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
   summary:line?line.slice(0,8500):null,
   stderr_tail:String(run.stderr||'').trim().slice(-650),
   orders_created:0,external_calls_made:0,paid_ai_calls_made:0,
   execution_enabled:false
 };
}

// Forward prediction v0.4: frozen one-a-day market hypotheses, 24h/72h/7d
// outcome scoring (append-only). Reads snapshots already captured by this
// cycle; no broker, remote API, AI call, portfolio mutation or cash use.
let prospectiveV04=null;
if(String((LEAN?undefined:process.env.LEARNING_PROSPECTIVE_FORECAST_ENABLED)||'false').toLowerCase()==='true'
    && collectorOk) {
  const run=spawnSync('npm',['run','learning:forecast:forward'],{
    encoding:'utf8',env:process.env,timeout:28000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_PROSPECTIVE_V04='))||null;
  prospectiveV04={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    compact_summary:line?line.slice(0,11000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-950),
    paid_ai_calls_made:0,external_market_calls_made:0,
    orders_created:0,execution_enabled:false
  };
}

// v0.5 AUTONOMY CONTROL PLANE. Integrates already-recorded v2/v3/v4
// observations, mock performance and runtime health. Generates ONLY an
// audit-hashed readiness committee report, never any market orders.
// Runs after v4, so a same-cycle forecast can be included.
let autonomyControlV05=null;
if(String((LEAN?undefined:process.env.LEARNING_AUTONOMY_CONTROL_ENABLED)||'false').toLowerCase()==='true'
    && collectorOk) {
  const run=spawnSync('npm',['run','learning:autonomy:control'],{
    encoding:'utf8',env:process.env,timeout:28000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/)
    .find(x=>x.startsWith('SHADOW_AUTONOMY_V05='))||null;
  autonomyControlV05={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,14000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-1200),
    orders_created:0,portfolio_ledger_modified:false,
    execution_enabled:false,real_money_ready:false
  };
}

// Agent Paper Broker v0.6. Runs AFTER autonomous control v0.5.
// Own independent simulated account, frozen research inputs, next-snapshot
// paper-only fills, fee/spread/slippage proxy and loss-based HALT.
// No access to Bitso private endpoints or real-money routing.
let paperBrokerV06=null;
if(String((LEAN?undefined:process.env.LEARNING_AGENT_PAPER_BROKER_ENABLED)||'false').toLowerCase()==='true'
    && collectorOk && autonomyControlV05?.ok===true){
  const run=spawnSync('npm',['run','learning:agent:paper'],{
    encoding:'utf8',env:process.env,timeout:28000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/)
    .find(x=>x.startsWith('SHADOW_PAPER_BROKER_V06='))||null;
  paperBrokerV06={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,12000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-1000),
    simulated_only:true,real_order_router_connected:false,
    real_orders_created:0,execution_enabled:false
  };
}

// Trend ledger v0.7: independent PAPER account for the SMA200 trend filter
// (BTC/ETH). Hourly; uses closed daily candles only; Bitso public bid/ask;
// risk limits measured, not enforced. Off unless explicitly enabled.
let trendLedgerV07=null;
if(String(process.env.LEARNING_TREND_LEDGER_V07_ENABLED||'false').toLowerCase()==='true' && collectorOk){
  const run=spawnSync('npm',['run','learning:trend:v07:ledger'],{
    encoding:'utf8',env:process.env,timeout:40000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_TREND_LEDGER_V07='))||null;
  trendLedgerV07={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,8000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-1000),
    simulated_only:true,real_order_router_connected:false,real_orders_created:0,execution_enabled:false
  };
}

// Executor DRY_RUN (v0.8 owner mandate): computes the orders it WOULD send to
// Bitso for the holdings the owner assigned (never >= 100% of the portfolio).
// Read-only key only; this build has no order-sending code.
let executorDryRun=null;
if(String(process.env.LEARNING_EXECUTOR_DRYRUN_ENABLED||process.env.LEARNING_EXECUTOR_V07_DRYRUN_ENABLED||'false').toLowerCase()==='true' && collectorOk && trendLedgerV07?.ok===true){
  const run=spawnSync('npm',['run','learning:executor:dryrun'],{
    encoding:'utf8',env:process.env,timeout:40000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_EXECUTOR='))||null;
  executorDryRun={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,8000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-1000),
    mode:'DRY_RUN',real_order_router_connected:false,real_orders_created:0,execution_enabled:false
  };
}

// Unusual-move scan (informational, Kraken hourly, no DB, no positions). Runs in lean mode too.
let unusualMoves=null;
if(String(process.env.LEARNING_UNUSUAL_MOVES_ENABLED||'false').toLowerCase()==='true'){
  const run=spawnSync('npm',['run','learning:unusual'],{encoding:'utf8',env:process.env,timeout:30000,maxBuffer:512*1024});
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_UNUSUAL='))||null;
  unusualMoves={attempted:true,ok:run.status===0&&Boolean(line),summary:line?line.slice(0,4000):null,stderr_tail:String(run.stderr||'').trim().slice(-500),affects_positions:false};
}

// Paper competition (ROTATE_TOP1 vs BTC_TREND), Kraken public data, no orders. Runs in lean mode too.
let rotationPaper=null;
if(String(process.env.LEARNING_ROTATION_PAPER_ENABLED||'false').toLowerCase()==='true' && collectorOk){
  const run=spawnSync('npm',['run','learning:rotation:paper'],{encoding:'utf8',env:process.env,timeout:45000,maxBuffer:512*1024});
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_ROTATION='))||null;
  rotationPaper={attempted:true,ok:run.status===0&&Boolean(line),summary:line?line.slice(0,6000):null,stderr_tail:String(run.stderr||'').trim().slice(-500),real_orders_created:0};
}

// Owner shadow portfolio (paper copy of the owner's real holdings under Shadow's rules vs her HOLD).
// Same flag as the paper competition. No orders.
let ownerShadow=null;
if(String(process.env.LEARNING_ROTATION_PAPER_ENABLED||'false').toLowerCase()==='true' && collectorOk){
  const run=spawnSync('npm',['run','learning:owner:shadow'],{encoding:'utf8',env:process.env,timeout:45000,maxBuffer:512*1024});
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_OWNER='))||null;
  ownerShadow={attempted:true,ok:run.status===0&&Boolean(line),summary:line?line.slice(0,4000):null,stderr_tail:String(run.stderr||'').trim().slice(-500),real_orders_created:0};
}

// Daily evidence-only counterfactual: no trading or queue threshold changes.
let eventNoiseAudit=null;
if (String((LEAN?undefined:process.env.LEARNING_EVENT_NOISE_AUDIT) || 'false').toLowerCase()==='true'
    && cycleStarted.getUTCHours()===0 && collectorOk) {
  const run=spawnSync('npm',['run','learning:event:audit'],{
    encoding:'utf8',env:process.env,timeout:20000,maxBuffer:1024*1024
  });
  const line=String(run.stdout||'').split(/\r?\n/).find(x=>x.startsWith('SHADOW_EVENT_AUDIT='))||null;
  eventNoiseAudit={
    attempted:true,ok:run.status===0&&Boolean(line),status:run.status,
    summary:line?line.slice(0,5000):null,
    stderr_tail:String(run.stderr||'').trim().slice(-600),
    execution_enabled:false
  };
}


// Isolated synthetic Groq canary: explicit opt-in only, at most once per UTC day.
// Never sends portfolio data, affects decisions, or changes cycle status.
let groqCanary=null;
if(String((LEAN?undefined:process.env.LEARNING_GROQ_CANARY_ENABLED)||'false').toLowerCase()==='true'
   && cycleStarted.getUTCHours()===4 && collectorOk){
 const probe=spawnSync('node',['scripts/learning-groq-canary.mjs'],{
   encoding:'utf8',env:process.env,timeout:16000,maxBuffer:256*1024
 });
 const line=String(probe.stdout||'').split(/\r?\n/)
   .find(x=>x.startsWith('SHADOW_GROQ_CANARY='))||null;
 groqCanary={
   attempted:true,ok:probe.status===0&&Boolean(line),
   summary:line?line.slice(0,2000):null,
   error:probe.status===0?null:'groq_canary_failed',
   execution_enabled:false
 };
}

console.log(JSON.stringify({
  ok,
  cycle_status: cycleStatus,
  started_at: cycleStarted.toISOString(),
  completed_at: cycleCompleted.toISOString(),
  duration_ms: cycleCompleted.getTime() - cycleStarted.getTime(),
  config_warnings: config.warnings,
  node_runtime_security: assessNodeRuntimeSecurity(process.version),
  telemetry_saved: telemetrySaved,
  telemetry_error: telemetryError,
  steps: results,
  v02_one_shot: v02OneShot,
  v02_daily_report: v02DailyReport,
  geo_scan: geoScan,
  geo_scan_v02: geoV02Scan,
  event_noise_audit: eventNoiseAudit,
  walkforward_report: walkforwardReport,
  skills_daily: skillsDaily,
  defensive_research: defensiveResearch,
  forward_rules_v03: forwardRulesV03,
  prospective_forecast_v04: prospectiveV04,
  autonomy_control_v05: autonomyControlV05,
  paper_broker_v06: paperBrokerV06,
  trend_ledger_v07: trendLedgerV07,
  executor: executorDryRun,
  unusual_moves: unusualMoves,
  rotation_paper: rotationPaper,
  owner_shadow: ownerShadow,
  groq_canary: groqCanary,
  execution_enabled: false
}, null, 2));
// One compact line with everything a supervisor needs (searchable in logs).
const parseLine = (x, prefix) => { try { return x?.summary ? JSON.parse(x.summary.slice(prefix.length)) : null; } catch { return null; } };
const led = parseLine(trendLedgerV07, 'SHADOW_TREND_LEDGER_V07=');
const exe = parseLine(executorDryRun, 'SHADOW_EXECUTOR=');
const decisionSummary = ({
  at: cycleCompleted.toISOString(), lean: LEAN, cycle: cycleStatus,
  durationS: Math.round((Date.now() - cycleStarted.getTime()) / 1000),
  postures: led?.postures?.map(p => `${p.asset}:${p.posture}:${p.distancePct ?? 'na'}%`) || null,
  paperLedger: led ? { action: led.action, equityUsd: led.marks?.equityUsd ?? null, ddPct: led.marks?.drawdownPct ?? null, wouldHalt: led.wouldHalt, dataErrors: led.dataErrors?.length ?? 0 } : (trendLedgerV07 ? { ok: false } : null),
  executor: exe ? { action: exe.action, why: exe.why, wouldSend: exe.wouldSend, mandateUsd: exe.mandate?.valueUsd ?? null, hold: exe.hold ?? null, quoteDevPct: exe.quoteCheck ? Object.fromEntries(Object.entries(exe.quoteCheck).map(([a, v]) => [a, v.devPct])) : null, mandateDdPct: exe.mandate?.drawdownPct ?? null, capUsd: exe.mandate?.capUsd ?? null, sleeves: exe.sleeves, stopped: exe.stopped, dataErrors: exe.dataErrors, unvalued: exe.unvaluedCurrencies, rehearsal: exe.rehearsal ? { journaled: exe.rehearsal.journaled, duplicates: exe.rehearsal.duplicates, errors: exe.rehearsal.errors, payloads: exe.rehearsal.payloads } : null } : (executorDryRun ? { ok: false, error: (String(executorDryRun.stderr_tail || '').match(/^\s*(?:Uncaught )?\w*Error: .*$/m)?.[0]?.trim().slice(0, 200) ?? null), stderr: executorDryRun.stderr_tail?.slice(-300) } : null),
  unusual: (() => { const u = parseLine(unusualMoves, 'SHADOW_UNUSUAL='); return u ? { extreme: u.flagged, unusual: u.unusual || [], watch: u.watch || [], errors: u.errors?.length || 0 } : null; })(),
  owner: (() => { const o = parseLine(ownerShadow, 'SHADOW_OWNER='); return o ? { started: o.started, since: o.startedAt ?? null, simUsd: o.simUsd ?? null, holdUsd: o.holdUsd ?? null,
    extraUsd: o.extraUsd ?? null, extraPct: o.extraPct ?? null, actions: o.actions || [], decisions: o.decisions || null, missing: o.missing || [], errors: o.dataErrors?.length || 0, why: o.why ?? null }
    : (ownerShadow ? { ok: false, stderr: ownerShadow.stderr_tail?.slice(-200) } : null); })(),
  rotation: (() => { const r = parseLine(rotationPaper, 'SHADOW_ROTATION='); return r ? { since: r.startedAt, startUsd: r.startUsd, holdUsd: r.holdMandateUsd,
    accounts: Object.fromEntries(Object.entries(r.accounts || {}).map(([k, v]) => [k, { since: v.since ?? null, holding: v.holding, equityUsd: v.equityUsd, extraVsHoldUsd: v.extraVsHoldUsd, extraVsHoldPct: v.extraVsHoldPct, action: v.action, why: v.why, decisions: v.decisions ? `${v.decisions.hits}/${v.decisions.graded} graded, ${v.decisions.total} total` : null }])),
    retired: Object.keys(r.retired || {}),
    fearGreed: r.fearGreed?.value ?? null, leaders: (r.signals || []).filter(x => x.posture === 'RISK_ON').map(x => `${x.asset}:${x.mom90Pct}%`), errors: r.dataErrors?.length || 0 } : (rotationPaper ? { ok: false, stderr: rotationPaper.stderr_tail?.slice(-200) } : null); })(),
  realOrders: 0, executionEnabled: false
});
console.log('SHADOW_DECISION_SUMMARY=' + JSON.stringify(decisionSummary));
// Cloud status feed (private repo). Informational: never changes ok/exit code.
const statusFeed = await publishStatus({ summary: decisionSummary });
console.log('SHADOW_STATUS_FEED=' + JSON.stringify(statusFeed));
if (!ok) process.exitCode = 1;
