// Momentum-filter sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Written from scratch for this competition: stdlib only, no network, no clock, no
// randomness. Fully deterministic: the same batches always produce the same orders.
//
// Idea: most new pump.fun coins dump within minutes, but a small share runs hard. So buy
// only launches that already show real organic demand shortly after creation (several
// distinct non-creator buyers, net SOL flowing in, price holding near its recent high,
// creator not selling), size small, take profit fast, cut losers faster, and never hold
// long enough to ride a slow bleed to zero. A completed curve is closed by the replay.
//
// Tuning (dev window, ~250 local replay sweeps against a bit-for-bit replica of the
// grader, including its exact failed-tx draws): the entry bars that matter most are
// the run-up and the creator's own buy — flat coins (0–20% above creation) never
// produced a +50% runner, while the 20–80% band holds all of them, and launches
// where the creator bought more than ~1 SOL at creation dump on buyers far more
// often. Short holds win: a 300-slot cap beats 1200, and a +15–20% take-profit beats
// +40% or wider (wide targets just collect stop losses). Partial take-profits,
// trailing stops and fade exits were all tried and all lost money on dev, so they
// stay off by default. Honest caveat: the dev edge is thin (about breakeven) and
// regime-dependent — the first 12h of dev lost ~0.08 SOL for every config tried
// while the second 12h gained ~0.10 — so these settings are the least-bad
// flat region of the grid, not a sharp optimum.
//
// Protocol (see protocol.schema.json): the harness sends NDJSON lines on stdin -- a
// `hello`, then one `batch` per slot carrying events, then `done`. We answer each batch
// with one `reply` line carrying our orders. Orders resolve 2 slots later at the
// then-current reserves, capped at 1% of a curve's real SOL reserve per reply.

export interface Params {
  /** Slots since CreateEvent before a first buy may be decided. */
  minAge: number;
  /** Slots since CreateEvent after which a first buy is no longer considered. */
  maxAge: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Trades and distinct non-creator buyers seen before entry, at least. */
  minTrades: number;
  minBuyers: number;
  /** Lamports sold by others / lamports bought, at most (bps). */
  maxSellRatioBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowSol: number;
  minFlowBuyers: number;
  /** Price now must be at least this share (bps) of the flow window's high. */
  nearHighBps: number;
  /** SOL to aim for per coin in total. */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** First take-profit: sell tp1PartBps of the position once it is worth tp1Bps over its cost. 0 = off. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out at this much under its cost (bps; 0 = breakeven). */
  slAfterTp1Bps: number;
  /** Trailing stop: once up at least this much (bps), exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Fade exit: exit when net flow over fadeWindow slots falls below -fadeSol (SOL). 0 = off. */
  fadeWindow: number;
  fadeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 150,
  minRqSol: 0.5,
  maxRqSol: 40,
  maxDevBuySol: 1.0,
  minTrades: 8,
  minBuyers: 5,
  maxSellRatioBps: 1500,
  minRunupBps: 2000,
  maxRunupBps: 8000,
  flowWindow: 20,
  minFlowSol: 0.02,
  minFlowBuyers: 3,
  nearHighBps: 8500,
  stakeSol: 0.08,
  minBuySol: 0.01,
  tpBps: 1500,
  slBps: 1000,
  tp1Bps: 0,
  tp1PartBps: 5000,
  slAfterTp1Bps: 0,
  trailArmBps: 2000,
  trailBps: 1500,
  maxHold: 300,
  exitOnDevSell: true,
  staleSlots: 400,
  fadeWindow: 0,
  fadeSol: 0,
};

const BPS = 10000n;
const LAMPORTS = 1_000_000_000n;
/** Curve fee on a trade: 95 bps protocol + 30 bps creator. */
const FEE_BPS = 125n;

export interface OrderInput {
  side: "buy" | "sell";
  mint: string;
  quote_lamports?: bigint;
  token_amount?: bigint;
  max_slippage_bps: number;
}

export interface Position {
  tokens: bigint;
  cost: bigint;
}

export interface Ctx {
  slot: number;
  cash: bigint;
  positions: Map<string, Position>;
  /** Orders sent whose fill has not been reported yet. */
  pending: Map<string, OrderInput>;
  caps: { maxOpen: number; maxOrderBps: number; maxOrdersPerBatch: number };
  txFee: bigint;
}

export interface Batch {
  slot: number;
  events: any[];
  marks: any[];
  fills: any[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}

/** Bonding-curve sell: quote out for `tokens` against (vq, vt), after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  if (q <= 0n) return 0n;
  const fee = (q * 95n + 9999n) / BPS;
  const creatorFee = (q * 30n + 9999n) / BPS;
  const p = q - fee - creatorFee;
  return p > 0n ? p : 0n;
}

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  priceNum: bigint;
  priceDen: bigint;
}

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  /** Latest reserves per mint, from events (marks override with offset-adjusted values). */
  const reserves = new Map<string, { vq: bigint; vt: bigint; rq: bigint; rt: bigint }>();
  /** Rejection counters per filter (diagnostics only; never affects decisions). */
  const debug = { age: 0, rq: 0, devBuy: 0, devSold: 0, trades: 0, sellRatio: 0, runup: 0, flow: 0, flowBuyers: 0, nearHigh: 0, size: 0, cash: 0, entered: 0, openCap: 0 };

  function coinOf(mint: string): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot: -1,
        creator: "",
        vq0: 0n,
        vt0: 1n,
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        devSold: false,
        lastTradeSlot: -1,
        recent: [],
        done: false,
        complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  /** Price of a tick as a fraction; compare a/b < c/d via cross-multiplication. */
  function priceOf(vq: bigint, vt: bigint): { n: bigint; d: bigint } {
    return { n: vq, d: vt };
  }

  /** Net flow (buys minus sells, lamports) and distinct buyers over the last `w` slots. */
  function flow(c: Coin, now: number, w: number): { net: bigint; buyers: number; highN: bigint; highD: bigint; lastN: bigint; lastD: bigint } {
    const from = now - w;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<string>();
    let highN = 0n;
    let highD = 1n;
    let lastN = 0n;
    let lastD = 1n;
    for (const t of c.recent) {
      if (t.buy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
      // high = max price; compare n1/d1 vs n2/d2 by cross-multiplying.
      if (t.priceNum * highD > highN * t.priceDen) {
        highN = t.priceNum;
        highD = t.priceDen;
      }
      lastN = t.priceNum;
      lastD = t.priceDen;
    }
    return { net, buyers: buyers.size, highN, highD, lastN, lastD };
  }

  function hasPending(ctx: Ctx, mint: string, side: "buy" | "sell"): boolean {
    for (const o of ctx.pending.values()) {
      if (o.mint === mint && o.side === side) return true;
    }
    return false;
  }

  function onBatch(ctx: Ctx, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const cap = ctx.caps.maxOrdersPerBatch;
    const tx = ctx.txFee;

    // 1. Fills: track tx fees paid and newly opened positions.
    for (const f of batch.fills) {
      if (typeof f.client_id === "string" && f.client_id.startsWith("_")) {
        // Harness close (complete / flatten / writeoff): position is gone.
        held.delete(f.mint);
        continue;
      }
      if (f.status !== "filled") continue;
      if (f.side === "buy") {
        let h = held.get(f.mint);
        if (h === undefined) {
          h = { openedSlot: f.slot, txPaid: 0n, best: 0n, devSoldAtOpen: coins.get(f.mint)?.devSold ?? false, tookTp1: false };
          held.set(f.mint, h);
        }
        h.txPaid += BigInt(f.tx_fee_lamports);
      } else if (f.side === "sell") {
        const h = held.get(f.mint);
        if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      }
    }

    // 2. Events: build the tape.
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const c = coinOf(e.mint);
        c.createSlot = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        c.lastTradeSlot = e.slot;
        reserves.set(e.mint, {
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          rq: BigInt(e.real_quote_reserves ?? 0),
          rt: BigInt(e.real_token_reserves),
        });
      } else if (e.event === "TradeEvent") {
        const c = coinOf(e.mint);
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, priceNum: vq, priceDen: vt });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
        reserves.set(e.mint, {
          vq,
          vt,
          rq: BigInt(e.real_quote_reserves),
          rt: BigInt(e.real_token_reserves),
        });
        traded.add(e.mint);
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
    // Marks carry offset-adjusted reserves for held / pending mints: prefer them.
    for (const m of batch.marks) {
      reserves.set(m.mint, {
        vq: BigInt(m.virtual_quote_reserves),
        vt: BigInt(m.virtual_token_reserves),
        rq: BigInt(m.real_quote_reserves),
        rt: BigInt(m.real_token_reserves),
      });
    }

    // 3. Drop held records whose position is gone and nothing is in flight.
    for (const mint of [...held.keys()]) {
      if (!ctx.positions.has(mint) && !hasPending(ctx, mint, "buy") && !hasPending(ctx, mint, "sell")) {
        held.delete(mint);
      }
    }

    // 4. Exits first.
    for (const [mint, pos] of ctx.positions) {
      if (orders.length >= cap) break;
      if (hasPending(ctx, mint, "sell")) continue;
      const r = reserves.get(mint);
      if (r === undefined) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: now, txPaid: tx, best: 0n, devSoldAtOpen: coins.get(mint)?.devSold ?? false, tookTp1: false };
        held.set(mint, h);
      }
      const value = sellProceeds(pos.tokens, r.vq, r.vt) - tx;
      const basis = pos.cost + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        // Partial take-profit first: bank part of the position, let the rest ride.
        if (p.tp1Bps > 0 && !h.tookTp1 && value * BPS >= basis * (BPS + BigInt(p.tp1Bps))) {
          const sellTokens = (pos.tokens * BigInt(p.tp1PartBps)) / BPS;
          if (sellTokens > 0n && sellTokens < pos.tokens) {
            orders.push({ side: "sell", mint, token_amount: sellTokens, max_slippage_bps: 10000 });
            h.tookTp1 = true;
            h.best = 0n;
            continue;
          }
        }
        if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
        const sl = h.tookTp1 ? BigInt(p.slAfterTp1Bps) : BigInt(p.slBps);
        if (value * BPS <= basis * (BPS - sl)) exit = true;
        if (h.best * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(p.trailBps))) exit = true;
      }
      if (now - h.openedSlot >= p.maxHold) exit = true;
      const c = coins.get(mint);
      if (c !== undefined) {
        if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (p.fadeWindow > 0 && p.fadeSol > 0 && flow(c, now, p.fadeWindow).net < -BigInt(Math.floor(p.fadeSol * 1e9))) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: "sell", mint, token_amount: pos.tokens, max_slippage_bps: 10000 });
      if (c !== undefined) c.done = true;
    }

    // 5. Entries.
    let free = ctx.cash - tx * BigInt(orders.length);
    let open = ctx.positions.size;
    for (const po of ctx.pending.values()) {
      if (po.side === "buy" && !ctx.positions.has(po.mint)) open += 1;
    }
    const stake = BigInt(Math.floor(p.stakeSol * 1e9));
    const minBuy = BigInt(Math.floor(p.minBuySol * 1e9));
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      if (c === undefined || c.done || c.complete) continue;
      if (ctx.positions.has(mint) || hasPending(ctx, mint, "buy")) continue;
      const age = now - c.createSlot;
      if (age < p.minAge || age > p.maxAge) {
        if (age > p.maxAge) c.done = true;
        else debug.age++;
        continue;
      }
      if (open >= ctx.caps.maxOpen) { debug.openCap++; break; }
      const r = reserves.get(mint);
      if (r === undefined) continue;
      // Rug / quality filters.
      const rqSol = Number(r.rq) / 1e9;
      if (rqSol < p.minRqSol || rqSol > p.maxRqSol) { debug.rq++; continue; }
      if (Number(c.devBuy) / 1e9 > p.maxDevBuySol) { debug.devBuy++; continue; }
      if (c.devSold) {
        debug.devSold++;
        c.done = true;
        continue;
      }
      if (c.trades < p.minTrades || c.buyers.size < p.minBuyers) { debug.trades++; continue; }
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(p.maxSellRatioBps)) { debug.sellRatio++; continue; }
      // Price run-up vs create price, in bps (cross-multiplied, no floats).
      const runup = (r.vq * c.vt0 * BPS) / (r.vt * c.vq0) - BPS;
      if (runup < BigInt(p.minRunupBps) || runup > BigInt(p.maxRunupBps)) { debug.runup++; continue; }
      // Recent flow: net inflow, enough distinct buyers, price near the window high.
      const fl = flow(c, now, p.flowWindow);
      if (fl.net < BigInt(Math.floor(p.minFlowSol * 1e9))) { debug.flow++; continue; }
      if (fl.buyers < p.minFlowBuyers) { debug.flowBuyers++; continue; }
      if (fl.lastN * fl.highD * BPS < fl.highN * fl.lastD * BigInt(p.nearHighBps)) { debug.nearHigh++; continue; }
      // Size: at most the 1%-of-real-reserve cap, at least minBuy.
      const maxBuy = (r.rq * BigInt(ctx.caps.maxOrderBps)) / BPS;
      let amount = stake < maxBuy ? stake : maxBuy;
      if (amount > free - tx) { amount = free - tx; debug.cash++; }
      if (amount < minBuy) { debug.size++; continue; }
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: 10000 });
      debug.entered++;
      free -= amount + tx;
      open += 1;
    }
    return orders;
  }

  return { onBatch, debug };
}

// ---------------------------------------------------------------------------
// Protocol loop: stdin NDJSON in, one reply line per batch on stdout.
// Runs only when this file is executed directly (the simulator imports the
// strategy above instead).
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const strategy = createStrategy(DEFAULT_PARAMS);
  let hello: any = null;
  let seq = 0;
  const pending = new Map<string, OrderInput>();
  const positions = new Map<string, Position>();
  let cash = 0n;
  let txFee = 105000n;
  let caps = { maxOpen: 5, maxOrderBps: 100, maxOrdersPerBatch: 16 };

  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      hello = msg;
      cash = BigInt(msg.capital.lamports);
      caps = {
        maxOpen: msg.caps.max_open_positions,
        maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
        maxOrdersPerBatch: msg.caps.max_orders_per_batch,
      };
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
      continue;
    }
    if (msg.type === "done") break;
    if (msg.type !== "batch") continue;
    seq = msg.seq;
    // Sync account state from the batch.
    cash = BigInt(msg.account.cash_lamports);
    positions.clear();
    for (const pos of msg.account.positions) {
      positions.set(pos.mint, { tokens: BigInt(pos.token_amount), cost: BigInt(pos.cost_lamports) });
    }
    // Drop pending orders whose fills arrived in this batch.
    for (const f of msg.fills) pending.delete(f.client_id);
    const ctx: Ctx = { slot: msg.slot, cash, positions, pending, caps, txFee };
    const orders = strategy.onBatch(ctx, msg);
    const out: any[] = [];
    let n = 0;
    for (const o of orders) {
      const id = `b${seq}n${n++}`;
      pending.set(id, o);
      if (o.side === "buy") {
        out.push({ side: "buy", client_id: id, mint: o.mint, quote_lamports: o.quote_lamports!.toString(), max_slippage_bps: o.max_slippage_bps });
      } else {
        out.push({ side: "sell", client_id: id, mint: o.mint, token_amount: o.token_amount!.toString(), max_slippage_bps: o.max_slippage_bps });
      }
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq, orders: out }) + "\n");
  }
}

const isDirect = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isDirect) {
  await main();
}
