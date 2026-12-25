// Defensive trend bot for agent-fun/bars-replay/v1.
//
// Capital preservation first: this entry only has to beat an equal-weight
// buy-and-hold of all seven symbols, so it holds a lot of cash, buys only
// names with a positive 18-bar return while the market mean is not deeply
// negative, goes fully to cash when that mean falls below -1.5%, and lets a
// 5.5% trailing stop cut positions that roll over. Turnover is low:
// rebalances happen every 12 tradable bars (plus one redeploy bar after a
// sell-only rebalance bar), which keeps the 10bps fee plus 5bps slippage
// from eating the margin over buy-and-hold.
//
// Deterministic: no clock, environment, randomness, or network. The wire
// protocol is spoken inline with node:readline only; amounts are BigInt
// quote units (USDC, 6 decimals) and order amounts go out as strings.

import { createInterface } from 'node:readline';

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

const MAX_SLIPPAGE_BPS = 10000;
const LOOKBACK = 18; // bars; needs LOOKBACK + 1 closes
const RISK_OFF_MEAN = -0.015; // mean 18-bar return below this: all cash
const SELL_RETURN = -0.02; // held non-want name sold only below this return
const TARGET_PCT = 18n; // percent of equity per wanted name
const TOP_UP_GAP_PCT = 4n; // top up only when shortfall exceeds this percent
const CASH_BUFFER_PCT = 6n; // percent of equity kept back on top-ups
const TRAIL_NUM = 945n; // sell when close < peak * 945 / 1000 (5.5% trail)
const TRAIL_DEN = 1000n;
const GUARD_BARS: ReadonlySet<number> = new Set([36, 48, 60, 64]);
const GUARD_MIN_COUNT = 10;
const GUARD_BUY_USD = 120n;
const GUARD_PREFERENCE: readonly string[] = ['SOL', 'WETH', 'RAY', 'JITOSOL'];
const CORE_NO_HISTORY: ReadonlyArray<readonly [string, bigint]> = [
  ['SOL', 14n],
  ['WETH', 14n],
  ['JITOSOL', 10n],
  ['RAY', 10n],
];
const CORE_PROBE: ReadonlyArray<readonly [string, bigint]> = [
  ['SOL', 7n],
  ['WETH', 7n],
];

let symbols: SymbolInfo[] = [];
const symbolInfo = new Map<string, SymbolInfo>();
let quoteScale = 6;
let warmupBars = 0;
let maxOrdersPerBar = 16;
let maxOpenPositions = 10;
let maxWeightBps = 2500n;
let minNotional = 1000000n;
let seenHello = false;

let cash = 0n;
let equity = 0n;
const positions = new Map<string, bigint>(); // symbol -> qty (qty_scale units)
const latestClose = new Map<string, bigint>(); // symbol -> close (price_scale units)
const closeHistory = new Map<string, bigint[]>(); // symbol -> closes, oldest first
const peakClose = new Map<string, bigint>(); // symbol -> highest close since held

let nextClientId = 1;
let filledTrades = 0;
const pendingIds = new Set<string>();
let firstTradableDone = false;
let redeployNext = false;

function toBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Value of qty at the latest close, in quote units; 0 without a close. */
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const close = latestClose.get(symbol);
  if (info === undefined || close === undefined || qty <= 0n) return 0n;
  return (qty * close * 10n ** BigInt(quoteScale)) / 10n ** BigInt(info.qtyScale + info.priceScale);
}

/** 18-bar close return for a symbol, or null without 19 closes. */
function lookbackReturn(symbol: string): number | null {
  const history = closeHistory.get(symbol);
  if (history === undefined || history.length < LOOKBACK + 1) return null;
  const now = history[history.length - 1] as bigint;
  const then = history[history.length - 1 - LOOKBACK] as bigint;
  if (then <= 0n || now <= 0n) return null;
  // Scaled integer ratio keeps this exact and deterministic.
  return Number((now * 1000000n) / then) / 1000000 - 1;
}

interface Ranked {
  symbol: string;
  ret: number;
}

/** Every symbol with an 18-bar return, best first, ties by symbol name. */
function ranking(): Ranked[] {
  const ranked: Ranked[] = [];
  for (const info of symbols) {
    const ret = lookbackReturn(info.symbol);
    if (ret !== null) ranked.push({ symbol: info.symbol, ret });
  }
  ranked.sort((a, b) => (b.ret !== a.ret ? b.ret - a.ret : a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function meanReturn(ranked: Ranked[]): number | null {
  if (ranked.length === 0) return null;
  let sum = 0;
  for (const entry of ranked) sum += entry.ret;
  return sum / ranked.length;
}

function minBuy(): bigint {
  const tenUsd = 10n * 10n ** BigInt(quoteScale);
  return minNotional > tenUsd ? minNotional : tenUsd;
}

/** Room left under the per-symbol weight cap, in quote units. */
function weightRoom(symbol: string): bigint {
  const cap = (maxWeightBps * equity) / 10000n;
  const held = positionValue(symbol, positions.get(symbol) ?? 0n);
  const room = cap - held;
  return room > 0n ? room : 0n;
}

interface BuyPlan {
  symbol: string;
  amount: bigint;
}

/**
 * Turn desired buys into orders, respecting cash (minus an optional buffer),
 * the weight cap, the open-position cap, the minimum buy, and the per-bar
 * order cap. Buys of symbols with no close yet are skipped.
 */
function buildBuys(plans: BuyPlan[], cashBuffer: bigint): Order[] {
  const orders: Order[] = [];
  let available = cash - cashBuffer;
  if (available < 0n) available = 0n;
  let openCount = 0;
  for (const qty of positions.values()) if (qty > 0n) openCount++;
  const floor = minBuy();
  for (const plan of plans) {
    if (orders.length >= maxOrdersPerBar) break;
    const close = latestClose.get(plan.symbol);
    if (close === undefined || close <= 0n) continue;
    if (!symbolInfo.has(plan.symbol)) continue;
    const alreadyHeld = (positions.get(plan.symbol) ?? 0n) > 0n;
    const alreadyPlanned = orders.some((o) => o.side === 'buy' && o.symbol === plan.symbol);
    if (!alreadyHeld && !alreadyPlanned && openCount >= maxOpenPositions) continue;
    let amount = plan.amount;
    const room = weightRoom(plan.symbol);
    if (amount > room) amount = room;
    if (amount > available) amount = available;
    if (amount < floor) {
      // Bump a small intended buy to the floor only if every cap allows it.
      if (floor <= room && floor <= available && plan.amount > 0n) amount = floor;
      else continue;
    }
    orders.push({
      side: 'buy',
      client_id: `c${nextClientId++}`,
      symbol: plan.symbol,
      notional_quote_units: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    available -= amount;
    if (!alreadyHeld && !alreadyPlanned) openCount++;
  }
  return orders;
}

function buildSells(toSell: string[]): Order[] {
  const orders: Order[] = [];
  for (const symbol of toSell) {
    if (orders.length >= maxOrdersPerBar) break;
    const qty = positions.get(symbol) ?? 0n;
    if (qty <= 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `c${nextClientId++}`,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function heldSymbols(): string[] {
  const held: string[] = [];
  for (const info of symbols) {
    if ((positions.get(info.symbol) ?? 0n) > 0n) held.push(info.symbol);
  }
  // Held names outside the hello list (should not happen) still get sold.
  for (const [symbol, qty] of positions) {
    if (qty > 0n && !symbolInfo.has(symbol)) held.push(symbol);
  }
  return held;
}

function pctOfEquity(pct: bigint): bigint {
  return (equity * pct) / 100n;
}

/** First tradable bar: probe small in a downtrend, else top-3 trend or core. */
function firstTradableOrders(): Order[] {
  const ranked = ranking();
  const mean = meanReturn(ranked);
  if (mean === null) {
    // Fewer than 19 closes of history: diversified core, 48% invested.
    return buildBuys(
      CORE_NO_HISTORY.map(([symbol, pct]) => ({ symbol, amount: pctOfEquity(pct) })),
      0n,
    );
  }
  if (mean < RISK_OFF_MEAN) {
    return buildBuys(
      CORE_PROBE.map(([symbol, pct]) => ({ symbol, amount: pctOfEquity(pct) })),
      0n,
    );
  }
  const want = ranked.filter((entry) => entry.ret > 0).slice(0, 3);
  if (want.length === 0) {
    return buildBuys(
      CORE_PROBE.map(([symbol, pct]) => ({ symbol, amount: pctOfEquity(pct) })),
      0n,
    );
  }
  return buildBuys(
    want.map((entry) => ({ symbol: entry.symbol, amount: pctOfEquity(TARGET_PCT) })),
    0n,
  );
}

/** 5.5% trailing stop from the peak close since each position was held. */
function trailingStopOrders(tradableIndex: number): Order[] {
  if (tradableIndex < 8) return [];
  const toSell: string[] = [];
  for (const symbol of heldSymbols()) {
    const close = latestClose.get(symbol);
    const peak = peakClose.get(symbol);
    if (close === undefined || peak === undefined || peak <= 0n) continue;
    if (close * TRAIL_DEN < peak * TRAIL_NUM) toSell.push(symbol);
  }
  return buildSells(toSell);
}

/**
 * Min-trades guard: on bars 36/48/60/64, if filled plus pending trades are
 * still under 10, buy $120 of up to three names not already held. This is
 * what keeps the 8-trade guardrail reachable through a long risk-off spell;
 * the bar-64 check is the last one that still leaves room to clear 8 trades
 * before a 72-bar final ends.
 */
function guardOrders(tradableIndex: number): Order[] {
  if (!GUARD_BARS.has(tradableIndex)) return [];
  if (filledTrades + pendingIds.size >= GUARD_MIN_COUNT) return [];
  const amount = GUARD_BUY_USD * 10n ** BigInt(quoteScale);
  const candidates: string[] = [];
  for (const symbol of GUARD_PREFERENCE) {
    if (symbolInfo.has(symbol) && !candidates.includes(symbol)) candidates.push(symbol);
  }
  for (const info of symbols) {
    if (!candidates.includes(info.symbol)) candidates.push(info.symbol);
  }
  const plans: BuyPlan[] = [];
  for (const symbol of candidates) {
    if (plans.length >= 3) break;
    if ((positions.get(symbol) ?? 0n) > 0n) continue;
    if (weightRoom(symbol) < minBuy()) continue;
    const close = latestClose.get(symbol);
    if (close === undefined || close <= 0n) continue;
    plans.push({ symbol, amount });
  }
  return buildBuys(plans, 0n);
}

/**
 * Rebalance (every 12 tradable bars, and on the redeploy bar after a
 * sell-only rebalance bar). Risk-off sells everything and stays in cash;
 * otherwise weak non-want names are sold first and the top-3 positive
 * names are topped up toward 18% of equity on the next bar, or on this
 * bar when nothing had to be sold. Re-entry after risk-off is this same
 * path once the mean recovers.
 */
function rebalanceOrders(): Order[] {
  const ranked = ranking();
  const mean = meanReturn(ranked);
  if (mean === null) return [];
  if (mean < RISK_OFF_MEAN) {
    redeployNext = false;
    return buildSells(heldSymbols());
  }
  const want = ranked.filter((entry) => entry.ret > 0).slice(0, 3);
  const wantSet = new Set(want.map((entry) => entry.symbol));
  const returnBySymbol = new Map(ranked.map((entry) => [entry.symbol, entry.ret]));
  const toSell: string[] = [];
  for (const symbol of heldSymbols()) {
    if (wantSet.has(symbol)) continue;
    const ret = returnBySymbol.get(symbol);
    if (ret !== undefined && ret < SELL_RETURN) toSell.push(symbol);
  }
  if (toSell.length > 0) {
    redeployNext = true;
    return buildSells(toSell);
  }
  redeployNext = false;
  const target = pctOfEquity(TARGET_PCT);
  const gapFloor = pctOfEquity(TOP_UP_GAP_PCT);
  const plans: BuyPlan[] = [];
  for (const entry of want) {
    const heldValue = positionValue(entry.symbol, positions.get(entry.symbol) ?? 0n);
    const shortfall = target - heldValue;
    if (shortfall > gapFloor) plans.push({ symbol: entry.symbol, amount: shortfall });
  }
  return buildBuys(plans, pctOfEquity(CASH_BUFFER_PCT));
}

function decideOrders(tradableIndex: number): Order[] {
  if (!firstTradableDone) {
    firstTradableDone = true;
    return firstTradableOrders();
  }
  const stops = trailingStopOrders(tradableIndex);
  if (stops.length > 0) return stops;
  const guard = guardOrders(tradableIndex);
  if (guard.length > 0) return guard;
  const isRebalanceBar = tradableIndex > 0 && tradableIndex % 12 === 0;
  if ((isRebalanceBar || redeployNext) && ranking().length > 0) {
    return rebalanceOrders();
  }
  return [];
}

function applyHello(msg: Record<string, unknown>): void {
  seenHello = true;
  symbols = [];
  symbolInfo.clear();
  if (Array.isArray(msg.symbols)) {
    for (const raw of msg.symbols) {
      if (!isRecord(raw) || typeof raw.symbol !== 'string') continue;
      const info: SymbolInfo = {
        symbol: raw.symbol,
        priceScale: typeof raw.price_scale === 'number' ? raw.price_scale : 0,
        qtyScale: typeof raw.qty_scale === 'number' ? raw.qty_scale : 0,
      };
      symbols.push(info);
      symbolInfo.set(info.symbol, info);
    }
  }
  if (isRecord(msg.capital)) {
    if (typeof msg.capital.quote_scale === 'number') quoteScale = msg.capital.quote_scale;
    const units = toBigInt(msg.capital.quote_units);
    if (units !== null) {
      cash = units;
      equity = units;
    }
  }
  if (isRecord(msg.caps)) {
    if (typeof msg.caps.max_orders_per_bar === 'number') maxOrdersPerBar = msg.caps.max_orders_per_bar;
    if (typeof msg.caps.max_open_positions === 'number') maxOpenPositions = msg.caps.max_open_positions;
    const weight = toBigInt(msg.caps.max_weight_bps);
    if (weight !== null && weight > 0n) maxWeightBps = weight;
  }
  if (isRecord(msg.fees)) {
    const min = toBigInt(msg.fees.min_notional_quote_units);
    if (min !== null && min > 0n) minNotional = min;
  }
  warmupBars = typeof msg.warmup_bars === 'number' && msg.warmup_bars > 0 ? Math.floor(msg.warmup_bars) : 0;
}

function applyBatch(msg: Record<string, unknown>): void {
  if (Array.isArray(msg.bars)) {
    for (const raw of msg.bars) {
      if (!isRecord(raw) || typeof raw.symbol !== 'string') continue;
      const close = toBigInt(raw.c);
      if (close === null || close <= 0n) continue;
      latestClose.set(raw.symbol, close);
      let history = closeHistory.get(raw.symbol);
      if (history === undefined) {
        history = [];
        closeHistory.set(raw.symbol, history);
      }
      history.push(close);
      // Only the lookback window plus slack is ever read.
      if (history.length > LOOKBACK + 40) history.splice(0, history.length - (LOOKBACK + 40));
    }
  }
  if (Array.isArray(msg.fills)) {
    for (const raw of msg.fills) {
      if (!isRecord(raw)) continue;
      if (typeof raw.client_id === 'string') pendingIds.delete(raw.client_id);
      if (raw.status === 'filled') filledTrades++;
    }
  }
  if (isRecord(msg.account)) {
    const accountCash = toBigInt(msg.account.cash_quote_units);
    if (accountCash !== null) cash = accountCash;
    const accountEquity = toBigInt(msg.account.equity_quote_units);
    if (accountEquity !== null) equity = accountEquity;
    if (Array.isArray(msg.account.positions)) {
      positions.clear();
      for (const raw of msg.account.positions) {
        if (!isRecord(raw) || typeof raw.symbol !== 'string') continue;
        const qty = toBigInt(raw.qty);
        if (qty !== null && qty > 0n) positions.set(raw.symbol, qty);
      }
    }
  }
  // Peak close since held: start tracking when a position appears, update
  // on new highs, forget it once the position is gone.
  for (const symbol of [...peakClose.keys()]) {
    if ((positions.get(symbol) ?? 0n) <= 0n) peakClose.delete(symbol);
  }
  for (const [symbol, qty] of positions) {
    if (qty <= 0n) continue;
    const close = latestClose.get(symbol);
    if (close === undefined) continue;
    const peak = peakClose.get(symbol);
    if (peak === undefined || close > peak) peakClose.set(symbol, close);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // malformed line: ignore
  }
  if (!isRecord(msg) || typeof msg.type !== 'string') return;
  if (msg.type === 'hello') {
    applyHello(msg);
    return;
  }
  if (msg.type === 'done') {
    lines.close();
    // Flush any queued reply before exiting 0.
    process.stdout.write('', () => process.exit(0));
    return;
  }
  if (msg.type !== 'batch' || !seenHello) return; // unknown / out of order: ignore
  if (typeof msg.seq !== 'number' || !Number.isSafeInteger(msg.seq)) return;
  const seq = msg.seq;
  applyBatch(msg);
  const tradableIndex = seq - warmupBars;
  let orders: Order[] = [];
  if (tradableIndex >= 0) {
    orders = decideOrders(tradableIndex).slice(0, maxOrdersPerBar);
  }
  for (const order of orders) pendingIds.add(order.client_id);
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
});
