// Defensive dispersed-crowd momentum bot for a 6-hour pump.fun replay.
//
// Idea, learned the expensive way from earlier sprints: a dev window's
// biggest winners are usually one-wallet pumps that do not repeat in an
// unseen final window. So this bot only buys when the buying itself is
// spread out -- many distinct non-creator wallets across more than one
// slot (a one-slot burst is a bundle, not a crowd), no dominant buyer,
// several buyers of real size, and net inflow that is large compared with
// the selling in the same short window. Buy slippage is kept very tight
// so fills that would chase a price that already moved during the
// latency reject instead. It adds only into strength, takes profit,
// cuts losses, exits if the creator sells, retries failed sells, and
// never re-enters a coin. One round trip per coin, at most the harness's
// five open positions, deterministic: the hello/batch/orders/slot stream
// is the only input, no clock and no randomness.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Every tunable in one place so variants differ by exactly these numbers.
const CFG = {
  windowSlots: 6, // look-back for the crowd signal
  minBuyers: 8, // distinct non-creator buyers in the window
  minBuySlots: 2, // distinct slots containing non-creator buys (anti-bundle)
  minNetSol: 5.5, // net non-creator inflow (SOL) in the window
  maxTop1: 0.35, // largest buyer share of gross non-creator buying
  maxTop2: 0.55, // two largest buyers' share
  minBigBuyers: 3, // buyers spending at least bigBuySol in the window
  bigBuySol: 0.1,
  maxSellRatio: 0.35, // gross sells / gross buys in the window
  minPriceRatio: 1.25, // price vs create price, lower bound
  maxPriceRatio: 8, // price vs create price, upper bound (no late chase)
  maxAgeSlots: 400, // only young coins
  minRealSol: 5, // real SOL reserve floor before buying
  stakeSol: 0.4, // first buy target (still capped by the harness)
  addSol: 0.4, // confirming add target
  maxAdds: 2, // confirming adds, each only into strength
  maxCoinSol: 1.0, // hard per-coin spend cap
  minOrderSol: 0.02, // do not bother below this (guardrail is 0.01)
  addAfterSlots: 8, // earliest confirming add
  addMinGain: 0.02, // add only if mark is at least this far above cost
  takeProfit: 0.1, // exit at +10% mark vs cost
  stopLoss: 0.3, // exit at -30% mark vs cost
  trailArm: 0.14, // trailing stop arms once peak gain reaches this
  trailGiveback: 0.09, // exit if gain falls this far below the peak
  timeStopSlots: 220, // exit a position held this long regardless
  creatorSellSol: 0.05, // creator sell of this size while held -> exit
  // Tight buy slippage is the main defence: in the 2-slot latency a bundle
  // dump or a runaway pump moves the price far more than 0.7%, and those
  // are exactly the fills that lose. Let them reject instead.
  buySlippageBps: 70,
  sellSlippageBps: 10000, // exits must fill; price protection is the signal
};

const LAMPORTS = 1_000_000_000;

interface Flow {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  creator: string;
  createdSlot: number;
  createPrice: number; // virtual quote per virtual token at creation
  flows: Flow[];
  creatorSoldAt: number; // slot of a qualifying creator sell, -1 if none
}

interface Held {
  firstSlot: number;
  spentSol: number;
  adds: number;
  peakGain: number;
  exiting: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const traded = new Set<string>(); // one round trip per coin, ever
const pendingSell = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    // Fold this batch's events into per-coin flow history.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          creator: e.creator,
          createdSlot: e.slot,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          flows: [],
          creatorSoldAt: -1,
        });
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          // First seen through a trade: age/price baseline unknown, so it
          // can be tracked for exits but never qualifies for entry.
          coin = { creator: e.creator, createdSlot: -1_000_000, createPrice: 0, flows: [], creatorSoldAt: -1 };
          coins.set(e.mint, coin);
        }
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        coin.flows.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol });
        if (!e.is_buy && e.user === coin.creator && sol >= CFG.creatorSellSol) {
          coin.creatorSoldAt = e.slot;
        }
        touched.add(e.mint);
      }
    }

    // Reconcile held bookkeeping with fills/account: a coin we bought is
    // held; a coin whose position vanished is done for good.
    for (const mint of [...held.keys()]) {
      const pending = [...state.pending.values()].filter((p) => p.order.mint === mint);
      if (!state.positions.has(mint) && pending.length === 0) {
        held.delete(mint);
        pendingSell.delete(mint);
        continue;
      }
      // A sell that failed or was rejected leaves the position in place with
      // nothing pending: clear the exiting flag so the exit is retried on
      // this batch instead of the position being stuck for the whole run.
      if (pendingSell.has(mint) && !pending.some((p) => p.order.side === 'sell')) {
        pendingSell.delete(mint);
        const h = held.get(mint);
        if (h) h.exiting = false;
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

    // --- exits first: freeing a slot matters more than a new entry ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || curve.complete || !h) continue;
      const markSol = (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / LAMPORTS;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const gain = costSol > 0 ? markSol / costSol - 1 : 0;
      if (gain > h.peakGain) h.peakGain = gain;
      const coin = coins.get(mint);
      const creatorDumped = coin !== undefined && coin.creatorSoldAt >= h.firstSlot;
      const reason =
        gain >= CFG.takeProfit ||
        gain <= -CFG.stopLoss ||
        (h.peakGain >= CFG.trailArm && gain <= h.peakGain - CFG.trailGiveback) ||
        slot - h.firstSlot >= CFG.timeStopSlots ||
        creatorDumped;
      if (!reason) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlippageBps });
      pendingSell.add(mint);
      h.exiting = true;
      freeSol -= txSol;
    }

    // --- confirming adds: one, only into strength ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || curve.complete || h.exiting || pendingSell.has(mint)) continue;
      if (h.adds >= CFG.maxAdds || slot - h.firstSlot < CFG.addAfterSlots) continue;
      if (h.spentSol >= CFG.maxCoinSol) continue;
      const markSol = (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / LAMPORTS;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      if (costSol <= 0 || markSol / costSol - 1 < CFG.addMinGain) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const want = Math.min(CFG.addSol, CFG.maxCoinSol - h.spentSol, capSol, freeSol - txSol);
      if (want < CFG.minOrderSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
        max_slippage_bps: CFG.buySlippageBps,
      });
      h.adds += 1;
      h.spentSol += want;
      freeSol -= want + txSol;
    }

    // --- entries: only coins touched this batch can newly qualify ---
    if (slotsFree > 0) {
      // Rank qualifying coins by net inflow so the strongest crowd wins a
      // scarce slot, rather than whichever event came first in the batch.
      const candidates: { mint: string; net: number }[] = [];
      for (const mint of touched) {
        if (traded.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete || coin.createPrice <= 0) continue;
        const age = slot - coin.createdSlot;
        if (age < 0 || age > CFG.maxAgeSlots) continue;
        if (coin.creatorSoldAt >= coin.createdSlot) continue; // creator already sold
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < CFG.minRealSol) continue;
        const ratio = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / coin.createPrice;
        if (ratio < CFG.minPriceRatio || ratio > CFG.maxPriceRatio) continue;

        // Crowd statistics over the look-back window, creator excluded.
        const since = slot - CFG.windowSlots;
        coin.flows = coin.flows.filter((f) => f.slot > since - 64);
        const byBuyer = new Map<string, number>();
        const buySlots = new Set<number>();
        let grossBuy = 0;
        let grossSell = 0;
        for (const f of coin.flows) {
          if (f.slot <= since || f.user === coin.creator) continue;
          if (f.buy) {
            grossBuy += f.sol;
            byBuyer.set(f.user, (byBuyer.get(f.user) ?? 0) + f.sol);
            buySlots.add(f.slot);
          } else {
            grossSell += f.sol;
          }
        }
        if (buySlots.size < CFG.minBuySlots) continue;
        const net = grossBuy - grossSell;
        if (net < CFG.minNetSol) continue;
        if (byBuyer.size < CFG.minBuyers) continue;
        if (grossBuy <= 0 || grossSell / grossBuy > CFG.maxSellRatio) continue;
        const sizes = [...byBuyer.values()].sort((a, b) => b - a);
        if (sizes[0] / grossBuy > CFG.maxTop1) continue;
        if ((sizes[0] + (sizes[1] ?? 0)) / grossBuy > CFG.maxTop2) continue;
        let big = 0;
        for (const s of sizes) if (s >= CFG.bigBuySol) big += 1;
        if (big < CFG.minBigBuyers) continue;
        candidates.push({ mint, net });
      }
      candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));

      for (const { mint } of candidates) {
        if (orders.length >= cap || slotsFree <= 0) break;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const want = Math.min(CFG.stakeSol, CFG.maxCoinSol, capSol, freeSol - txSol);
        if (want < CFG.minOrderSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
          max_slippage_bps: CFG.buySlippageBps,
        });
        traded.add(mint);
        held.set(mint, { firstSlot: slot, spentSol: want, adds: 0, peakGain: 0, exiting: false });
        freeSol -= want + txSol;
        slotsFree -= 1;
      }
    }

    return orders;
  },
});
