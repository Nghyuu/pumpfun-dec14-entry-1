// Second-Wave Reclaim, Dec 14 edition.
//
// Idea in one paragraph: most pump.fun curves die young and the vertical part of a move is
// untradeable after fees and 2-slot latency, so the main sleeve only touches curves that are
// seasoned in both senses that mattered on the dev window — a real SOL reserve already gathered
// and at least ~15 minutes of survival — then waits for a sharp pullback from the recent high
// and buys the early reclaim off the local low while tape is still quiet and sellers, not
// buyers, dominate recent flow (exhaustion, not chasing). Exits are mechanical: take-profit,
// stop-loss, a trailing stop once a trade is meaningfully green, and time stops so slots in the
// 5-position book keep turning over. A second "scalp" sleeve exists purely for the guardrail:
// if the pace of distinct round-tripped coins projects below the 20-coin minimum for the 6-hour
// window, tiny (~0.011 SOL) fast trades on younger coins fill the gap. Scalps are deliberately
// fenced off from main-sleeve territory (aged, reserve-rich coins) and from the last two book
// slots, because on the dev window unfenced scalps stole the main sleeve's coins and slots and
// erased its edge.
//
// Everything is deterministic: decisions use only event data (reserves, block times, fills).
// Time is measured in block_time seconds, not slots, so pacing survives slot-rate changes.
// The 6-hour window is treated as a repeating cycle, which makes the same code behave sensibly
// on the 24-hour dev window and the 6-hour final window.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // seasoned band, in SOL of real quote reserve
  minReserveSol: number;
  maxReserveSol: number;
  minTrades: number;
  minAgeSec: number;
  maxAgeSec: number;
  // pullback-reclaim shape
  dipFrac: number; // price must be at most (1-dipFrac) of the lookback high
  reclaimFrac: number; // price must be at least (1+reclaimFrac) of the recent low
  highWindowSec: number;
  lowWindowSec: number;
  minVolumeSol: number; // traded SOL inside volumeWindowSec
  volumeWindowSec: number;
  flowWindowSec: number;
  maxBuyShare: number; // buy SOL / total SOL in flow window (seller exhaustion, not chasing)
  maxReclaimFrac: number; // a bounce already this big is a chase, not a reclaim
  maxVolumeSol: number; // hot tape on a dip is distribution, not accumulation
  // sizing
  sizeCapSol: number;
  sizeReserveFrac: number; // fraction of real reserve (harness cap is 1%)
  // exits (fractions of cost, net of estimated sell fees)
  takeProfit: number;
  stopLoss: number;
  trailArm: number; // peak pnl that arms the trailing stop
  trailGiveback: number; // exit when pnl falls this far below peak
  maxHoldSec: number;
  staleHoldSec: number; // exit a flat trade after this long
  cooldownSec: number;
  maxEntriesPerMint: number;
  // scalp sleeve / guardrail pacing
  cycleSec: number;
  targetCoins: number;
  scalpMinReserveSol: number;
  scalpMinAgeSec: number;
  scalpStartSec: number; // no guardrail churn before this point in the cycle
  scalpDipFrac: number;
  scalpReclaimFrac: number;
  scalpSizeSol: number;
  scalpTakeProfit: number;
  scalpStopLoss: number;
  scalpMaxHoldSec: number;
  maxMainPositions: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minReserveSol: 12,
  maxReserveSol: 60,
  minTrades: 10,
  minAgeSec: 900,
  maxAgeSec: 7200,
  dipFrac: 0.12,
  reclaimFrac: 0.02,
  highWindowSec: 600,
  lowWindowSec: 240,
  minVolumeSol: 0.2,
  volumeWindowSec: 180,
  flowWindowSec: 180,
  maxBuyShare: 0.65,
  maxReclaimFrac: 0.1,
  maxVolumeSol: 25,
  sizeCapSol: 0.65,
  sizeReserveFrac: 0.0098,
  takeProfit: 0.2,
  stopLoss: 0.11,
  trailArm: 0.1,
  trailGiveback: 0.07,
  maxHoldSec: 1800,
  staleHoldSec: 900,
  cooldownSec: 900,
  maxEntriesPerMint: 3,
  cycleSec: 21600,
  targetCoins: 25,
  scalpMinReserveSol: 4,
  scalpMinAgeSec: 60,
  scalpStartSec: 1800,
  scalpDipFrac: 0,
  scalpReclaimFrac: 0,
  scalpSizeSol: 0.0115,
  scalpTakeProfit: 0.02,
  scalpStopLoss: 0.02,
  scalpMaxHoldSec: 90,
  maxMainPositions: 3,
  buySlippageBps: 600,
  sellSlippageBps: 800,
};

const LAMPORTS = 1e9;
const FEE_FRAC = 0.0125; // 95 + 30 bps, the fallback curve fee on each side

interface Sample {
  t: number; // block time, seconds
  price: number; // virtual quote / virtual token, scaled; only ratios matter
}
interface TradeMark {
  t: number;
  sol: number;
  buy: boolean;
}
interface Coin {
  firstSeen: number;
  trades: number;
  lastTradeT: number;
  samples: Sample[];
  flow: TradeMark[];
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}
interface Held {
  kind: 'main' | 'scalp';
  entryT: number;
  peakPnl: number;
  boughtLamports: bigint;
}

export function createStrategy(params: Params): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingKind = new Map<string, 'main' | 'scalp'>(); // mint -> kind of pending buy
  let startT = -1;
  let cycle = -1;
  let cycleStartT = 0;
  const roundTripped = new Set<string>(); // distinct coins closed this cycle
  const boughtThisCycle = new Map<string, bigint>();

  const coinOf = (mint: string, t: number): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = { firstSeen: t, trades: 0, lastTradeT: t, samples: [], flow: [], entries: 0, cooldownUntil: 0, complete: false };
      coins.set(mint, c);
    }
    return c;
  };

  // Highest/lowest sampled price inside [t-window, t]. Partial history is fine (most coins are
  // young), but the samples in the window must span at least minSpan seconds so a two-trade
  // blip cannot fake a pullback.
  const extreme = (c: Coin, t: number, window: number, wantMax: boolean, minSpan: number): number | null => {
    let best: number | null = null;
    let oldest = t;
    for (let i = c.samples.length - 1; i >= 0; i--) {
      const s = c.samples[i]!;
      if (s.t < t - window) break;
      oldest = s.t;
      if (best === null || (wantMax ? s.price > best : s.price < best)) best = s.price;
    }
    return best !== null && t - oldest >= minSpan ? best : null;
  };

  const priceAgo = (c: Coin, t: number, ago: number): number | null => {
    for (let i = c.samples.length - 1; i >= 0; i--) {
      if (c.samples[i]!.t <= t - ago) return c.samples[i]!.price;
    }
    return null;
  };

  const flowStats = (c: Coin, t: number, window: number): { vol: number; buyShare: number } => {
    let vol = 0;
    let buys = 0;
    for (let i = c.flow.length - 1; i >= 0; i--) {
      const f = c.flow[i]!;
      if (f.t < t - window) break;
      vol += f.sol;
      if (f.buy) buys += f.sol;
    }
    return { vol, buyShare: vol > 0 ? buys / vol : 0 };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      // Clock: newest block time in this batch (events always carry one in practice).
      let now = startT < 0 ? 0 : cycleStartT;
      for (const e of batch.events) if (e.block_time !== null && e.block_time > now) now = e.block_time;
      if (startT < 0) {
        startT = now;
        cycleStartT = now;
        cycle = 0;
      }
      const elapsed = now - startT;
      const cyc = Math.floor(elapsed / params.cycleSec);
      if (cyc !== cycle) {
        cycle = cyc;
        cycleStartT = startT + cyc * params.cycleSec;
        roundTripped.clear();
        boughtThisCycle.clear();
      }
      const cycleElapsed = now - cycleStartT;
      const cycleLeft = params.cycleSec - cycleElapsed;

      // Fold fills into our own bookkeeping (guardrail pace + held metadata).
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'buy') pendingKind.delete(f.mint);
          continue;
        }
        if (f.side === 'buy') {
          const kind = pendingKind.get(f.mint) ?? 'main';
          pendingKind.delete(f.mint);
          const prev = held.get(f.mint);
          held.set(f.mint, {
            kind: prev?.kind ?? kind,
            entryT: prev?.entryT ?? now,
            peakPnl: prev?.peakPnl ?? -1,
            boughtLamports: (prev?.boughtLamports ?? 0n) + BigInt(f.quote_lamports),
          });
          boughtThisCycle.set(f.mint, (boughtThisCycle.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        } else {
          if ((boughtThisCycle.get(f.mint) ?? 0n) >= 10_000_000n) roundTripped.add(f.mint);
          if (!state.positions.has(f.mint)) {
            const kind = held.get(f.mint)?.kind;
            held.delete(f.mint);
            const c = coins.get(f.mint);
            if (c) c.cooldownUntil = now + (kind === 'scalp' ? 300 : params.cooldownSec);
          }
        }
      }

      // Fold events into per-coin history; remember which coins traded this batch.
      const traded: string[] = [];
      for (const e of batch.events) {
        const t = e.block_time ?? now;
        if (e.event === 'CreateEvent') {
          coinOf(e.mint, t);
        } else if (e.event === 'CompleteEvent') {
          coinOf(e.mint, t).complete = true;
        } else {
          const c = coinOf(e.mint, t);
          c.trades++;
          c.lastTradeT = t;
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const vt = Number(BigInt(e.virtual_token_reserves));
          if (vt > 0) c.samples.push({ t, price: (vq / vt) * 1e12 });
          c.flow.push({ t, sol: Number(BigInt(e.quote_amount)) / LAMPORTS, buy: e.is_buy });
          // Prune history older than the longest lookback we use, with slack.
          const horizon = Math.max(params.highWindowSec, params.volumeWindowSec) + 300;
          while (c.samples.length > 0 && c.samples[0]!.t < t - horizon) c.samples.shift();
          while (c.flow.length > 0 && c.flow[0]!.t < t - horizon) c.flow.shift();
          traded.push(e.mint);
        }
      }

      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
        else pendingBuy.add(p.order.mint);
      }

      // ---- exits -------------------------------------------------------------
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const h = held.get(mint) ?? { kind: 'main' as const, entryT: now, peakPnl: -1, boughtLamports: pos.cost_lamports };
        held.set(mint, h);
        // What a full sell would net right now, against what the tokens cost.
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const gross = (tokens * vq) / (vt + tokens);
        const net = gross * (1 - FEE_FRAC);
        const pnl = pos.cost_lamports > 0n ? net / Number(pos.cost_lamports) - 1 : 0;
        if (pnl > h.peakPnl) h.peakPnl = pnl;
        const age = now - h.entryT;
        const scalp = h.kind === 'scalp';
        const tp = scalp ? params.scalpTakeProfit : params.takeProfit;
        const sl = scalp ? params.scalpStopLoss : params.stopLoss;
        const maxHold = scalp ? params.scalpMaxHoldSec : params.maxHoldSec;
        let exit = false;
        if (pnl >= tp) exit = true;
        else if (pnl <= -sl) exit = true;
        else if (!scalp && h.peakPnl >= params.trailArm && pnl <= h.peakPnl - params.trailGiveback) exit = true;
        else if (age >= maxHold) exit = true;
        else if (!scalp && age >= params.staleHoldSec && pnl > -0.02 && pnl < 0.03) exit = true;
        else if (cycleLeft <= 240) exit = true; // flatten into the cycle close ourselves
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: cycleLeft <= 240 ? 4000 : params.sellSlippageBps,
          });
          pendingSell.add(mint);
        }
      }

      // ---- entries -----------------------------------------------------------
      // Guardrail pace: distinct coins already closed, plus distinct coins currently open or
      // pending, against a linear path to the target. Behind pace -> scalp sleeve opens.
      const committed = new Set<string>([...roundTripped, ...state.positions.keys(), ...pendingBuy]);
      const paceTarget = (params.targetCoins * cycleElapsed) / params.cycleSec;
      const behind = cycleElapsed >= params.scalpStartSec && committed.size < paceTarget;
      const desperate = cycleLeft < 10800 && committed.size < 26;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (freeSlots <= 0 || cycleLeft <= 300) return orders;

      interface Cand {
        mint: string;
        score: number;
        sizeSol: number;
        kind: 'main' | 'scalp';
      }
      const cands: Cand[] = [];
      const seen = new Set<string>();
      for (const mint of traded) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.complete) continue;
        if (c.entries >= params.maxEntriesPerMint || now < c.cooldownUntil) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        if (vt <= 0) continue;
        const price = (vq / vt) * 1e12;
        const high = extreme(c, now, params.highWindowSec, true, 120);
        const low = extreme(c, now, params.lowWindowSec, false, 30);
        if (high === null || low === null || high <= 0 || low <= 0) continue;
        const dip = 1 - price / high;
        const reclaim = price / low - 1;
        const vol = flowStats(c, now, params.volumeWindowSec).vol;
        const flow = flowStats(c, now, params.flowWindowSec);
        const mom = priceAgo(c, now, 60);
        const notFalling = mom === null || price >= mom * 0.99;

        const mainOk =
          now - c.firstSeen >= params.minAgeSec &&
          now - c.firstSeen <= params.maxAgeSec &&
          c.trades >= params.minTrades &&
          rqSol >= params.minReserveSol &&
          rqSol <= params.maxReserveSol &&
          dip >= params.dipFrac &&
          dip <= 0.55 &&
          reclaim >= params.reclaimFrac &&
          reclaim <= params.maxReclaimFrac &&
          vol >= params.minVolumeSol &&
          vol <= params.maxVolumeSol &&
          flow.buyShare <= params.maxBuyShare &&
          notFalling &&
          cycleLeft > 1500;
        if (mainOk) {
          const sizeSol = Math.min(params.sizeCapSol, rqSol * params.sizeReserveFrac);
          if (sizeSol >= 0.05) {
            cands.push({ mint, score: dip * 2 - reclaim + Math.min(now - c.firstSeen, 7200) / 7200, sizeSol, kind: 'main' });
            continue;
          }
        }
        if (behind || desperate) {
          const scalpOk =
            !(now - c.firstSeen >= 600 && rqSol >= 10) &&
            now - c.firstSeen >= params.scalpMinAgeSec &&
            now - c.firstSeen <= params.maxAgeSec &&
            c.trades >= 5 &&
            rqSol >= params.scalpMinReserveSol &&
            rqSol <= 60 &&
            dip >= (desperate ? 0 : params.scalpDipFrac) &&
            reclaim >= params.scalpReclaimFrac &&
            vol >= 0.2 &&
            flow.buyShare <= 0.7;
          if (scalpOk) {
            const sizeSol = Math.min(params.scalpSizeSol, rqSol * params.sizeReserveFrac);
            if (sizeSol >= 0.011) cands.push({ mint, score: dip + reclaim, sizeSol, kind: 'scalp' });
          }
        }
      }
      // Best setups first; mint name breaks ties so the order is fully deterministic.
      cands.sort((a, b) => (a.kind === b.kind ? b.score - a.score : a.kind === 'main' ? -1 : 1) || (a.mint < b.mint ? -1 : 1));
      let mainOpen = 0;
      for (const h of held.values()) if (h.kind === 'main') mainOpen++;
      for (const k of pendingKind.values()) if (k === 'main') mainOpen++;
      let freeCash = state.freeCashLamports();
      for (const cand of cands) {
        if (freeSlots <= 0) break;
        if (cand.kind === 'scalp' && !behind && !desperate) continue;
        if (cand.kind === 'scalp' && !desperate && freeSlots <= 2) continue;
        if (cand.kind === 'main' && mainOpen >= params.maxMainPositions) continue;
        const lamports = BigInt(Math.floor(cand.sizeSol * LAMPORTS));
        if (lamports + state.txFeeLamports() > freeCash) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: lamports, max_slippage_bps: params.buySlippageBps });
        pendingKind.set(cand.mint, cand.kind);
        const c = coins.get(cand.mint)!;
        c.entries++;
        freeCash -= lamports + state.txFeeLamports();
        freeSlots--;
        if (cand.kind === 'main') mainOpen++;
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
