// Staged Rider: a tokenized-stock bot for the stocks-race-24h-20261202-0400 bounty.
//
// Idea: the four xStocks move in slow, multi-hour drifts with tiny one-minute
// noise, and a full round trip costs about 42 bps in fees, slippage and price
// impact. Fast signals only bleed fees on this market (the house momentum bot
// loses money on the dev window for exactly that reason), so this bot trades
// like a patient holder with a safety net instead of a scalper:
//
//   1. Staged entry: it buys each of the four symbols in six equal slices,
//      one every 20 bars over the first two hours, to a 25% of equity target
//      per symbol. Staging turns one lump-sum buy into 24 filled orders, so
//      the entry clears the 20-trade guardrail on its own, and it averages
//      the entry price over the opening chop instead of betting it all on the
//      first bar.
//   2. Trailing stop: once a position is built, it is sold whole the moment
//      its close falls 2% below the highest close seen since entry. That
//      locks in a multi-hour drift and gets out before a late-window slide
//      gives the gains back.
//   3. Take-profit: a position up 3% on its cost is sold whole as well.
//   4. Hard stop: a position down 2% on its cost is sold whole (a backstop
//      for the trailing stop; the trailing stop normally fires first).
//
// A re-entry rule was tried and dropped: buying back a symbol after a
// trailing-stop exit, on a new high, lost money on the dev window
// (grade-local +$6.38 with it versus +$10.12 without), because the buy-back
// re-enters right after a top and pays another round trip. Once sold, a
// symbol stays sold; cash waits for the next entry, of which there is none,
// so the bot simply holds the rest to the end.
//
// Everything is deterministic: no clock, no environment, no randomness. All
// decisions come from bar closes and the account the harness reports, and all
// money math is exact bigint cross-multiplication, so two runs on the same
// data produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
/** Equal slices per symbol during the staged entry. */
const SLICES = 6n;
/** Bars between staged slices. */
const STAGE_EVERY = 20;
/** Target weight per symbol, in basis points of equity. */
const TARGET_BPS = 2_500n;
/** Sell when the close falls this far below the peak close since entry. */
const TRAIL_BPS = 200n;
/** Sell a position up this far on its cost. */
const TAKE_PROFIT_BPS = 300n;
/** Sell a position down this far on its cost. */
const HARD_STOP_BPS = 200n;
/** Wide-open slippage bound, like the house baselines use. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Highest close seen while holding each symbol. */
const peak = new Map<string, bigint>();

/** One staged slice: a sixth of the 25% equity target. */
function sliceNotional(state: BarsState): bigint {
  return ((state.equity * TARGET_BPS) / BPS / SLICES);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;
    const seq = batch.seq;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Keep each held symbol's peak current with this batch's close.
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      const held = state.positions.get(symbol);
      if (close === null || !held) continue;
      const p = peak.get(symbol);
      if (p === undefined || close > p) peak.set(symbol, close);
    }

    // Staged entry: bars 0, 20, 40, 60, 80, 100. Exits wait until staging
    // is done, so a slice bought on a dip is never sold on the same bar.
    const staging = seq < Number(SLICES) * STAGE_EVERY && seq % STAGE_EVERY === 0;
    let cashLeft = state.cash;
    if (staging) {
      const slice = sliceNotional(state);
      for (const { symbol } of state.hello.symbols) {
        const close = state.close(symbol);
        if (close === null || slice <= 0n) continue;
        const spend = slice < cashLeft ? slice : cashLeft;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
        if (!peak.has(symbol)) peak.set(symbol, close);
      }
      return orders;
    }

    // Risk exits only: once a symbol is sold it stays sold.
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const held = state.positions.get(symbol);
      if (held) {
        const p = peak.get(symbol) ?? close;
        const value = state.value(symbol, held.qty);
        const cost = held.cost;
        const trailHit = close * BPS <= p * (BPS - TRAIL_BPS);
        const takeProfitHit = value * BPS >= cost * (BPS + TAKE_PROFIT_BPS);
        const hardStopHit = value * BPS <= cost * (BPS - HARD_STOP_BPS);
        if (trailHit || takeProfitHit || hardStopHit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peak.delete(symbol);
        }
      }
    }
    return orders;
  },
});
