// Parameter sweep: each JSON object on argv is merged over DEFAULT_PARAMS and scored on the
// four 6h slices plus the full 24h. Objective printed for eyeballing: slice PnL sum, worst
// slice, and distinct round-trip coins per slice (guardrail needs >= 20 in the final 6h).
//
//   node tools/sweep.ts <kit dir> '{"dipFrac":0.2}' '{"dipFrac":0.25}'

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, simulate } from './sim.ts';

const kit = process.argv[2];
if (!kit) {
  console.error('usage: node tools/sweep.ts <kit dir> <params json>...');
  process.exit(2);
}
const ds = loadDataset(kit);
const hello = makeHello();
const sol = (x: bigint) => Number(x) / 1e9;

for (const arg of process.argv.slice(3)) {
  const overrides = JSON.parse(arg) as Partial<Params>;
  const params = { ...DEFAULT_PARAMS, ...overrides };
  const full = simulate(ds, hello, createStrategy(params));
  const slices = [0, 1, 2, 3].map((i) => {
    const from = ds.firstBlockTime + i * 21600;
    return simulate(ds, hello, createStrategy(params), { fromBlockTime: from, toBlockTime: from + 21600 });
  });
  const sliceSum = slices.reduce((a, r) => a + sol(r.netPnl), 0);
  const worst = Math.min(...slices.map((r) => sol(r.netPnl)));
  const coins = slices.map((r) => r.distinctRoundTrips).join('/');
  console.log(
    `${arg}\n  24h ${sol(full.netPnl).toFixed(4)} trips ${full.trips.length} | slices sum ${sliceSum.toFixed(4)} worst ${worst.toFixed(4)} ` +
      `pnl [${slices.map((r) => sol(r.netPnl).toFixed(3)).join(', ')}] coins ${coins}`,
  );
}
