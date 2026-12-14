// Backtest the strategy on the kit dev window: full 24h, four 6h slices, and 2x fees.
//
//   node tools/backtest.ts <kit dir> ['{"sizeCapSol":0.4}']

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, simulate, type SimResult } from './sim.ts';

const kit = process.argv[2];
if (!kit) {
  console.error('usage: node tools/backtest.ts <kit dir> [params json]');
  process.exit(2);
}
const overrides = process.argv[3]?.startsWith('{') ? (JSON.parse(process.argv[3]) as Partial<Params>) : {};
const params = { ...DEFAULT_PARAMS, ...overrides };
const ds = loadDataset(kit);
const hello = makeHello();
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(6);
const line = (label: string, r: SimResult) => {
  const wins = r.trips.filter((t) => t.pnl > 0n).length;
  const losses = r.trips.filter((t) => t.pnl < 0n).length;
  console.log(
    `${label}: net ${sol(r.netPnl)} SOL  distinctRT ${r.distinctRoundTrips}  trips ${r.trips.length}  W/L ${wins}/${losses}` +
      `  dd ${(r.maxDrawdown * 100).toFixed(2)}%  fills ${r.fills}  rejected ${r.rejected} ${JSON.stringify(r.rejectReasons)}  failed ${r.failed}`,
  );
};

line('24h      ', simulate(ds, hello, createStrategy(params)));
line('24h 2xfee', simulate(ds, hello, createStrategy(params), { feeMultiplier: 2n }));
for (let i = 0; i < 4; i++) {
  const from = ds.firstBlockTime + i * 21600;
  const r = simulate(ds, hello, createStrategy(params), { fromBlockTime: from, toBlockTime: from + 21600 });
  line(`6h slice${i} `, r);
  const r2 = simulate(ds, hello, createStrategy(params), { fromBlockTime: from, toBlockTime: from + 21600, feeMultiplier: 2n });
  console.log(`         slice${i} 2x fees net ${sol(r2.netPnl)} SOL  distinctRT ${r2.distinctRoundTrips}`);
}
