// Offline replay simulator for local backtesting (not imported by the bot).
//
// It replays the kit's dev dataset through the same market rules the competition yaml states:
// 10 SOL capital, at most 5 open positions, a buy may spend at most 100 bps of the coin's real
// reserve, orders fill 2 slots after the batch they were decided on, curve fees come from the
// landing trade when there is one (else the 95+30 bps fallback), every order pays base+priority
// tx fees, and about 200 bps of orders fail (tx fee paid, nothing traded). Our own trades move
// the curve: fills apply an offset on top of the recorded reserves, scaled down if the recorded
// curve later shrinks past what our offset implies. Positions left at the end, or on a curve
// that completes, are closed by the house at the prevailing curve price.

import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { BotState, type Batch, type Bot, type Fill, type Hello, type Mark, type Order } from '../vendor/makefun-bot.ts';

const BPS = 10_000n;

interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const feeOn = (amount: bigint, bps: bigint) => ceilDiv(amount * bps, BPS);

// Constant-product quotes on virtual reserves, matching pump.fun's integer rounding.
function tokensForQuote(q: bigint, r: Reserves): bigint {
  return q <= 1n ? 0n : ((q - 1n) * r.vt) / (r.vq + q - 1n);
}
function quoteForTokens(t: bigint, r: Reserves): bigint {
  return (t * r.vq) / (r.vt - t) + 1n;
}
function sellGross(t: bigint, r: Reserves): bigint {
  return (t * r.vq) / (r.vt + t);
}

interface FeeBps {
  protocol: bigint;
  creator: bigint;
}

function quoteBuy(spend: bigint, r: Reserves, bps: FeeBps): { intoCurve: bigint; tokens: bigint; paid: bigint } {
  // `spend` includes curve fees: back out the net amount that reaches the curve.
  let net = (spend * BPS) / (BPS + bps.protocol + bps.creator);
  const fees = feeOn(net, bps.protocol) + feeOn(net, bps.creator);
  if (net + fees > spend) net -= net + fees - spend;
  const tokens = tokensForQuote(net, r);
  if (tokens > r.rt) {
    if (r.rt === 0n) return { intoCurve: 0n, tokens: 0n, paid: 0n };
    const q = quoteForTokens(r.rt, r);
    return { intoCurve: q, tokens: r.rt, paid: q + feeOn(q, bps.protocol) + feeOn(q, bps.creator) };
  }
  return { intoCurve: net, tokens, paid: net + feeOn(net, bps.protocol) + feeOn(net, bps.creator) };
}

function quoteSell(t: bigint, r: Reserves, bps: FeeBps): { gross: bigint; proceeds: bigint } {
  const gross = sellGross(t, r);
  return { gross, proceeds: gross - feeOn(gross, bps.protocol) - feeOn(gross, bps.creator) };
}

// Splitmix-style keyed hash for the failed-transaction draw (deterministic per seed/order).
const MASK = (1n << 64n) - 1n;
function mix(z0: bigint): bigint {
  let z = z0 & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}
function keyed(seed: bigint, a: bigint, b: bigint): bigint {
  return mix(mix(seed + 0x9e3779b97f4a7c15n) ^ mix(a + b * 0x2545f4914f6cdd1dn));
}

export interface Dataset {
  batches: { slot: number; events: any[] }[];
  endSlot: number;
  firstBlockTime: number;
}

export function loadDataset(kit: string): Dataset {
  const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
  const names = readdirSync(`${kit}/dataset/events`).filter((n) => n.endsWith('.ndjson.gz')).sort();
  const { modulus, residue } = manifest.universe.sample;
  const excluded = new Set<string>(manifest.excluded_mints ?? []);
  const members = new Set<string>();
  const batches: { slot: number; events: any[] }[] = [];
  let firstBlockTime = 0;
  for (const name of names) {
    const text = gunzipSync(readFileSync(`${kit}/dataset/events/${name}`)).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.event === 'CreateEvent' && !members.has(e.mint)) {
        const h = BigInt('0x' + createHash('sha256').update(e.mint, 'utf8').digest('hex'));
        if (
          e.quote_mint === '11111111111111111111111111111111' &&
          !e.is_mayhem_mode &&
          !e.is_cashback_enabled &&
          !excluded.has(e.mint) &&
          h % BigInt(modulus) === BigInt(residue)
        ) {
          members.add(e.mint);
        }
      }
      if (!members.has(e.mint)) continue;
      if (firstBlockTime === 0 && e.block_time) firstBlockTime = e.block_time;
      const tail = batches[batches.length - 1];
      if (tail && tail.slot === e.slot) tail.events.push(e);
      else batches.push({ slot: e.slot, events: [e] });
    }
  }
  return { batches, endSlot: manifest.window.end_slot, firstBlockTime };
}

export function makeHello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '20261214',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

export interface SimResult {
  netPnl: bigint;
  fills: number;
  rejected: number;
  failed: number;
  maxDrawdown: number;
  trips: { mint: string; pnl: bigint }[];
  distinctRoundTrips: number;
  rejectReasons: Record<string, number>;
}

interface MintRt {
  recorded: Reserves;
  stateSlot: number;
  lastTrade: any | null;
  lastTradeSlot: number;
  complete: boolean;
  offQuote: bigint; // our cumulative impact on the curve
  offTokens: bigint;
}
interface Pending {
  order: Order;
  seq: number;
  index: number;
  decidedSlot: number;
  fillSlot: number;
  decision: Reserves | null;
  reject: string | null;
}

export function simulate(
  ds: Dataset,
  hello: Hello,
  bot: Bot,
  opts: { feeMultiplier?: bigint; fromBlockTime?: number; toBlockTime?: number } = {},
): SimResult {
  const mult = opts.feeMultiplier ?? 1n;
  const txFee = (BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports)) * mult;
  const seed = BigInt(hello.seed);
  const mints = new Map<string, MintRt>();
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const pending: Pending[] = [];
  const usedIds = new Set<string>();
  const startCash = BigInt(hello.capital.lamports);
  let cash = startCash;
  let undelivered: Fill[] = [];
  let seq = 0;
  let closeCounter = 0;
  let fills = 0;
  let rejected = 0;
  let failed = 0;
  const rejectReasons: Record<string, number> = {};
  const trips: { mint: string; pnl: bigint }[] = [];
  const openPnl = new Map<string, bigint>();
  const boughtTotal = new Map<string, bigint>();
  const roundTripped = new Set<string>();
  let peak = startCash;
  let maxDd = 0;
  const spentThisSeq = { seq: -1, byMint: new Map<string, bigint>() };

  const effective = (m: MintRt): Reserves => {
    // Scale our offset down if the recorded curve can no longer support it.
    let num = 1n;
    let den = 1n;
    if (m.offTokens > m.recorded.rt) {
      num = m.recorded.rt;
      den = m.offTokens;
    }
    if (m.offQuote < 0n && m.recorded.rq * den < num * -m.offQuote) {
      num = m.recorded.rq;
      den = -m.offQuote;
    }
    const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
    const q = scale(m.offQuote);
    const t = scale(m.offTokens);
    return { vq: m.recorded.vq + q, rq: m.recorded.rq + q, vt: m.recorded.vt - t, rt: m.recorded.rt - t };
  };
  const feesFor = (landing: any | null): FeeBps =>
    landing && BigInt(landing.fee_basis_points) > 0n
      ? { protocol: BigInt(landing.fee_basis_points) * mult, creator: BigInt(landing.creator_fee_basis_points) * mult }
      : { protocol: BigInt(hello.fees.protocol_bps_fallback) * mult, creator: BigInt(hello.fees.creator_bps_fallback) * mult };
  const flow = (mint: string, d: bigint) => openPnl.set(mint, (openPnl.get(mint) ?? 0n) + d);
  const closeTrip = (mint: string) => {
    if (!openPnl.has(mint)) return;
    trips.push({ mint, pnl: openPnl.get(mint)! });
    openPnl.delete(mint);
    if ((boughtTotal.get(mint) ?? 0n) >= 10_000_000n) roundTripped.add(mint);
  };
  const pushFill = (p: Pending, status: Fill['status'], reason: string | null, quote: bigint, tokens: bigint) => {
    if (status === 'rejected') {
      rejected++;
      rejectReasons[reason!] = (rejectReasons[reason!] ?? 0) + 1;
    }
    if (status === 'failed') failed++;
    if (status === 'filled') fills++;
    undelivered.push({
      client_id: p.order.client_id,
      mint: p.order.mint,
      side: p.order.side,
      status,
      reason: reason as Fill['reason'],
      decided_slot: p.decidedSlot,
      slot: p.fillSlot,
      quote_lamports: quote.toString(),
      token_amount: tokens.toString(),
      fee_lamports: '0',
      tx_fee_lamports: status === 'rejected' ? '0' : txFee.toString(),
      fee_fallback: false,
    });
  };
  const txFails = (p: Pending) => keyed(seed, BigInt(p.seq), BigInt(p.index)) % 10_000n < BigInt(hello.fees.failed_tx_bps);

  const resolve = (p: Pending): void => {
    if (p.reject) return pushFill(p, 'rejected', p.reject, 0n, 0n);
    const m = mints.get(p.order.mint)!;
    if (m.complete) return pushFill(p, 'rejected', 'token_complete', 0n, 0n);
    const bps = feesFor(m.lastTradeSlot === p.fillSlot ? m.lastTrade : null);
    const slip = BigInt(p.order.max_slippage_bps);
    const now = effective(m);
    const decision = p.decision!;
    if (p.order.side === 'sell') {
      const pos = positions.get(p.order.mint);
      const t = BigInt(p.order.token_amount);
      if (!pos || pos.tokens < t) return pushFill(p, 'rejected', 'insufficient_tokens', 0n, 0n);
      const q = quoteSell(t, now, bps);
      if (q.gross > now.rq) return pushFill(p, 'rejected', 'max_order_size', 0n, 0n);
      if (q.proceeds <= 0n) return pushFill(p, 'rejected', 'zero_amount', 0n, 0n);
      const expected = quoteSell(t, decision, bps).proceeds;
      if (q.proceeds * BPS < expected * (BPS - slip)) return pushFill(p, 'rejected', 'max_slippage', 0n, 0n);
      if (cash < txFee) return pushFill(p, 'rejected', 'insufficient_cash', 0n, 0n);
      if (txFails(p)) {
        cash -= txFee;
        flow(p.order.mint, -txFee);
        return pushFill(p, 'failed', null, 0n, 0n);
      }
      cash += q.proceeds - txFee;
      flow(p.order.mint, q.proceeds - txFee);
      const removedCost = pos.tokens === t ? pos.cost : (pos.cost * t) / pos.tokens;
      pos.tokens -= t;
      pos.cost -= removedCost;
      m.offQuote -= q.gross;
      m.offTokens -= t;
      if (pos.tokens === 0n) {
        positions.delete(p.order.mint);
        closeTrip(p.order.mint);
      }
      return pushFill(p, 'filled', null, q.proceeds, t);
    }
    const spend = BigInt(p.order.quote_lamports);
    const held = positions.get(p.order.mint);
    const openCount = [...positions.values()].filter((x) => x.tokens > 0n).length;
    if ((!held || held.tokens === 0n) && openCount >= hello.caps.max_open_positions)
      return pushFill(p, 'rejected', 'max_open_positions', 0n, 0n);
    if (spentThisSeq.seq !== p.seq) {
      spentThisSeq.seq = p.seq;
      spentThisSeq.byMint.clear();
    }
    const total = (spentThisSeq.byMint.get(p.order.mint) ?? 0n) + spend;
    if (total * BPS > decision.rq * BigInt(hello.caps.max_order_bps_of_real_reserve))
      return pushFill(p, 'rejected', 'max_order_size', 0n, 0n);
    spentThisSeq.byMint.set(p.order.mint, total);
    const b = quoteBuy(spend, now, bps);
    if (b.tokens === 0n) return pushFill(p, 'rejected', 'zero_amount', 0n, 0n);
    const expected = quoteBuy(spend, decision, bps).tokens;
    if (b.tokens * BPS < expected * (BPS - slip)) return pushFill(p, 'rejected', 'max_slippage', 0n, 0n);
    if (cash < spend + txFee) return pushFill(p, 'rejected', 'insufficient_cash', 0n, 0n);
    if (txFails(p)) {
      cash -= txFee;
      flow(p.order.mint, -txFee);
      return pushFill(p, 'failed', null, 0n, 0n);
    }
    cash -= b.paid + txFee;
    if (!held) positions.set(p.order.mint, { tokens: 0n, cost: 0n });
    const pos = positions.get(p.order.mint)!;
    if (pos.tokens === 0n && !openPnl.has(p.order.mint)) openPnl.set(p.order.mint, 0n);
    flow(p.order.mint, -(b.paid + txFee));
    boughtTotal.set(p.order.mint, (boughtTotal.get(p.order.mint) ?? 0n) + b.paid);
    pos.tokens += b.tokens;
    pos.cost += b.paid;
    m.offQuote += b.intoCurve;
    m.offTokens += b.tokens;
    return pushFill(p, 'filled', null, b.paid, b.tokens);
  };

  const forceClose = (mint: string, why: string, slot: number) => {
    const pos = positions.get(mint)!;
    const m = mints.get(mint)!;
    const r = effective(m);
    const bps = feesFor(m.lastTrade);
    let { gross, proceeds } = quoteSell(pos.tokens, r, bps);
    if (gross > r.rq) {
      gross = r.rq;
      proceeds = gross - feeOn(gross, bps.protocol) - feeOn(gross, bps.creator);
    }
    const abandon = proceeds - txFee <= 0n;
    if (!abandon) {
      cash += proceeds - txFee;
      flow(mint, proceeds - txFee);
      m.offQuote -= gross;
      m.offTokens -= pos.tokens;
    }
    undelivered.push({
      client_id: `_${abandon ? 'writeoff' : why}_${closeCounter++}`,
      mint,
      side: 'sell',
      status: 'filled',
      reason: null,
      decided_slot: slot,
      slot,
      quote_lamports: abandon ? '0' : proceeds.toString(),
      token_amount: pos.tokens.toString(),
      fee_lamports: '0',
      tx_fee_lamports: abandon ? '0' : txFee.toString(),
      fee_fallback: false,
    });
    positions.delete(mint);
    closeTrip(mint);
  };

  const equity = (): bigint => {
    let e = cash;
    for (const [mint, pos] of positions) {
      const m = mints.get(mint)!;
      const r = effective(m);
      const { gross, proceeds } = quoteSell(pos.tokens, r, feesFor(m.lastTrade));
      const capped = gross > r.rq ? r.rq - feeOn(r.rq, 125n * mult) : proceeds;
      if (capped - txFee > 0n) e += capped - txFee;
    }
    return e;
  };

  const state = new BotState(hello);
  bot.onHello?.(state);
  const from = opts.fromBlockTime ?? 0;
  const to = opts.toBlockTime ?? Number.POSITIVE_INFINITY;
  // A sliced run mimics a fresh window: only coins created inside the slice exist.
  const preExisting = new Set<string>();
  if (from > 0) {
    for (const b of ds.batches) {
      const bt = b.events[0]?.block_time ?? 0;
      if (bt >= from) break;
      for (const e of b.events) if (e.event === 'CreateEvent') preExisting.add(e.mint);
    }
  }
  let lastSlot = 0;
  for (const b0 of ds.batches) {
    const bt = b0.events[0]?.block_time ?? 0;
    if (bt < from || bt >= to) continue;
    const b = preExisting.size ? { slot: b0.slot, events: b0.events.filter((e) => !preExisting.has(e.mint)) } : b0;
    if (b.events.length === 0) continue;
    lastSlot = b.slot;
    while (pending.length > 0 && pending[0]!.fillSlot < b.slot) resolve(pending.shift()!);
    const completed: string[] = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          recorded: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          stateSlot: b.slot,
          lastTrade: null,
          lastTradeSlot: -1,
          complete: false,
          offQuote: 0n,
          offTokens: 0n,
        });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint);
        if (!m) continue;
        m.recorded = {
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          rq: BigInt(e.real_quote_reserves),
          rt: BigInt(e.real_token_reserves),
        };
        m.stateSlot = b.slot;
        m.lastTrade = e;
        m.lastTradeSlot = b.slot;
      } else {
        const m = mints.get(e.mint);
        if (m) {
          m.complete = true;
          completed.push(e.mint);
        }
      }
    }
    for (const mint of completed) if (positions.has(mint)) forceClose(mint, 'complete', b.slot);
    while (pending.length > 0 && pending[0]!.fillSlot === b.slot) resolve(pending.shift()!);
    const want = new Set<string>(positions.keys());
    for (const p of pending) if (mints.has(p.order.mint)) want.add(p.order.mint);
    const marks: Mark[] = [...want].sort().map((mint) => {
      const m = mints.get(mint)!;
      const r = effective(m);
      return {
        mint,
        slot: m.stateSlot,
        virtual_token_reserves: r.vt.toString(),
        virtual_quote_reserves: r.vq.toString(),
        real_token_reserves: r.rt.toString(),
        real_quote_reserves: r.rq.toString(),
      };
    });
    const batch: Batch = {
      type: 'batch',
      seq,
      slot: b.slot,
      events: b.events,
      marks,
      fills: undelivered,
      account: {
        cash_lamports: cash.toString(),
        positions: [...positions.entries()]
          .sort(([a], [c]) => (a < c ? -1 : 1))
          .map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
      },
    };
    undelivered = [];
    const eq = equity();
    if (eq > peak) peak = eq;
    const dd = Number(peak - eq) / Number(peak);
    if (dd > maxDd) maxDd = dd;
    state.applyBatch(batch);
    const orders = state.toOrders(bot.onBatch(state, batch));
    state.recordOrders(orders);
    orders.forEach((order, index) => {
      const amount = order.side === 'buy' ? order.quote_lamports : order.token_amount;
      let reject: string | null = null;
      if (index >= hello.caps.max_orders_per_batch) reject = 'max_orders_per_batch';
      else if (usedIds.has(order.client_id)) reject = 'duplicate_client_id';
      else if (amount === '0') reject = 'zero_amount';
      else if (!mints.has(order.mint)) reject = 'not_in_universe';
      usedIds.add(order.client_id);
      const m = mints.get(order.mint);
      pending.push({
        order,
        seq,
        index,
        decidedSlot: b.slot,
        fillSlot: b.slot + hello.latency_slots,
        decision: m ? effective(m) : null,
        reject,
      });
    });
    seq++;
  }
  while (pending.length > 0) {
    const p = pending.shift()!;
    if (p.fillSlot > lastSlot + hello.latency_slots) pushFill(p, 'rejected', 'after_end', 0n, 0n);
    else resolve(p);
  }
  for (const mint of [...positions.keys()].sort()) forceClose(mint, 'flatten', lastSlot);
  return { netPnl: cash - startCash, fills, rejected, failed, maxDrawdown: maxDd, trips, distinctRoundTrips: roundTripped.size, rejectReasons };
}
