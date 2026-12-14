// Second-Wave Reclaim — entry point.
//
// The grader runs `node main.ts` and speaks agent-fun/replay/v2 over stdio: a hello line,
// then one batch per slot with events/fills/account, and we reply with orders. The vendored
// SDK shim (vendor/makefun-bot.ts, copied from the kit) handles the wire protocol and keeps
// BotState current; strategy.ts holds every trading decision.
//
// Design summary (details and rationale in strategy.ts):
//   main sleeve  — seasoned curves only (12-60 SOL real reserve, 15min-2h old), buy a >=12%
//                  pullback from the 10-minute high once price reclaims 2-10% off the 4-minute
//                  low on quiet, seller-dominated tape; size ~0.98% of reserve capped at
//                  0.65 SOL; exits at +20% / -11% / trailing / time stops.
//   scalp sleeve — guardrail insurance: if distinct round-tripped coins fall behind the pace
//                  needed for 20+ in 6 hours, tiny fast trades on younger coins fill the gap,
//                  fenced off from main-sleeve coins and slots.
// Deterministic throughout: decisions come only from event data and block times.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
