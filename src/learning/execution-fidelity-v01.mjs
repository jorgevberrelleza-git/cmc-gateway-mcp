// Execution fidelity (certainty criterion C6), pure. Declared 2026-11-29 BEFORE any
// execution was measured; thresholds are not changed after seeing results.
//
// Grades how faithfully an instruction was executed on Bitso (by the owner during the
// real-capital exercise, or by Shadow after go-live):
//   - price: adverse deviation of the fill vs an INDEPENDENT reference price at fill time
//            (buy: fill above reference; sell: fill below) <= maxAdversePct for the asset class;
//   - size:  executed amount within sizeTolPct of the instructed amount;
//   - delay: executed within maxDelayHours of the instruction.
// C6 passes when >= minExecutions graded executions exist and ALL of them pass.
export const FIDELITY_VERSION = 'shadow_execution_fidelity_v0.1';
export const FIDELITY_RULES = Object.freeze({
  maxAdversePct: Object.freeze({ crypto: 0.5, stock: 1.0 }),
  sizeTolPct: 2, maxDelayHours: 24, minExecutions: 4
});
const r2 = x => { const v = Math.round(x * 100) / 100; return v === 0 ? 0 : v; };

export function gradeExecution(x, rules = FIDELITY_RULES) {
  const issues = [];
  const cls = x.assetClass === 'stock' ? 'stock' : x.assetClass === 'crypto' ? 'crypto' : null;
  if (!cls) issues.push('unknown_asset_class');
  if (x.side !== 'buy' && x.side !== 'sell') issues.push('bad_side');
  const fill = Number(x.fillPx), ref = Number(x.refPx), want = Number(x.instructedMxn), got = Number(x.executedMxn);
  if (!(fill > 0) || !(ref > 0)) issues.push('missing_prices');
  if (!(want > 0) || !(got > 0)) issues.push('missing_amounts');
  const delayH = (Date.parse(x.executedAt) - Date.parse(x.instructedAt)) / 3_600_000;
  if (!Number.isFinite(delayH) || delayH < 0) issues.push('bad_times');
  if (issues.length) return { id: x.id, graded: false, pass: false, issues };
  const adverse = 100 * (x.side === 'buy' ? fill / ref - 1 : 1 - fill / ref);
  const sizeDev = 100 * Math.abs(got / want - 1);
  const pricePass = adverse <= rules.maxAdversePct[cls], sizePass = sizeDev <= rules.sizeTolPct, delayPass = delayH <= rules.maxDelayHours;
  return { id: x.id, graded: true, pass: pricePass && sizePass && delayPass, adversePct: r2(adverse), sizeDevPct: r2(sizeDev), delayHours: r2(delayH),
    checks: { price: pricePass, size: sizePass, delay: delayPass }, issues: [] };
}

export function scoreFidelity(list = [], rules = FIDELITY_RULES) {
  const rows = list.map(x => gradeExecution(x, rules));
  const graded = rows.filter(r => r.graded), passed = graded.filter(r => r.pass).length;
  const c6Pass = graded.length >= rules.minExecutions && passed === graded.length;
  return { version: FIDELITY_VERSION, graded: graded.length, passed, c6Pass, c6Points: c6Pass ? 10 : 0,
    worstAdversePct: graded.length ? Math.max(...graded.map(r => r.adversePct)) : null, rows };
}
