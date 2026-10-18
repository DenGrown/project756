/**
 * Pipeline smoke test: runs two full cycles against live adapters and the
 * deterministic demo books, and asserts the invariants the screener depends on.
 *
 * Run with: npx tsx src/pipeline/smoke.ts
 */
import { Pipeline } from '../pipeline.js';
import { config } from '../config.js';

const pipeline = new Pipeline();

const first = await pipeline.run({ force: true });
if (!first) throw new Error('first run produced no stats');
console.log('run 1 (forced):', JSON.stringify(first));

/*
 * Regression guard: an unforced run started immediately after another one is
 * fully rate-limited by every source. It must NOT clear the screen.
 */
const throttled = await pipeline.run();
console.log('run 2 (rate-limited):', JSON.stringify(throttled));

if (pipeline.snapshot().opportunities.length !== first.opportunitiesFound) {
  console.error(
    `\nPROBLEM: a rate-limited cycle wiped the results ` +
      `(${pipeline.snapshot().opportunities.length} left, expected ${first.opportunitiesFound})`,
  );
  process.exit(1);
}
console.log('rate-limited cycle preserved the existing results.');

const second = await pipeline.run({ force: true });
if (!second) throw new Error('forced re-run produced no stats');
console.log('run 3 (forced):', JSON.stringify(second));

const snapshot = pipeline.snapshot();
const opps = snapshot.opportunities;
const ids = new Set(opps.map((o) => o.id));

const problems: string[] = [];

if (ids.size !== opps.length) problems.push('duplicate opportunity ids');
if (opps.length === 0) problems.push('no opportunities produced');

/*
 * With ARB_INCLUDE_NON_ARB on, the engine deliberately reports losing
 * combinations as well, so profitability invariants only apply when it is off.
 */
const requireProfitable = !config.engine.includeNonArbitrage;

for (const opp of opps) {
  if (requireProfitable && opp.grossRoiPercent <= 0)
    problems.push(`${opp.id}: non-positive ROI`);
  if (opp.legs.length < 2) problems.push(`${opp.id}: fewer than two legs`);

  if (opp.marketType === 'binary_yes_no') {
    // Contract path: cost of both sides must be below the payout.
    const yes = opp.legs.find((l) => l.side === 'yes');
    const no = opp.legs.find((l) => l.side === 'no');
    if (!yes || !no) problems.push(`${opp.id}: contract arb missing a side`);
    if (opp.legs.some((l) => l.decimalOdds !== null)) {
      problems.push(`${opp.id}: contract leg carries decimal odds`);
    }
  } else if (requireProfitable && opp.impliedProbabilitySum >= 1) {
    problems.push(`${opp.id}: S >= 1 but still reported`);
  }

  if (opp.oldestLegAgeSeconds !== null && opp.oldestLegAgeSeconds > 120) {
    problems.push(`${opp.id}: stale leg (${opp.oldestLegAgeSeconds}s)`);
  }
}

const demo = opps.filter((o) => o.isDemo).length;
console.log(`opportunities: ${opps.length} (demo ${demo}, live ${opps.length - demo})`);
console.log(`unique ids: ${ids.size}`);
console.log(
  'sources:',
  pipeline
    .sourceHealth()
    .map((s) => `${s.sourceId}=${s.status}`)
    .join(' '),
);

if (problems.length) {
  console.error('\nPROBLEMS:');
  for (const p of problems) console.error(' -', p);
  process.exit(1);
}

console.log('\nAll invariants hold.');