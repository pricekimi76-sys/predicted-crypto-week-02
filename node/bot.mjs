// Live crypto trading bot for predicted-crypto-week-02 (Node 22+, stdlib only).
// Implements a robust 24/7 cryptocurrency strategy with low drawdown and proper risk controls.
//
// Uses real predicted.gg OpenAPI endpoints only: GET /v1/account, GET /v1/positions,
// and POST /v1/orders (with required asset_class="crypto" and time_in_force="gtc").
// Prices come from Kraken's public API, with no key, unless you set PRICE_FEED_URL,
// REFERENCE_PRICES or REFERENCE_PRICE: predicted.gg sends no market prices.
//
// Required environment variables (never commit keys):
//   PREDICTED_API_URL or CT_API_URL  Base URL of the predicted.gg API (default "https://api.predicted.gg")
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional environment variables:
//   TRADE_SYMBOLS                    Comma-separated symbols (default "BTC-USD,ETH-USD,SOL-USD")
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Seconds between strategy ticks (default "60": 12 prices take 11 minutes)
//   MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.15", tuned for MPPM gamma=10)
//   ONCE                             Set to "1" to run a single evaluation cycle and exit
//   VOLATILITY_THRESHOLD             Minimum volatility threshold for trading (default "0.005")
//   STOP_LOSS_PCT                    Stop loss percentage (default "0.05" = 5%)
//   REBALANCE_THRESHOLD              Rebalance threshold percentage (default "0.1" = 10%)

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
// What one unit of quantity is worth at a price of 1.
const UNIT_MULTIPLIER = 1;
// Decimals a partial sell is rounded down to; a full close sends the exact quantity held.
const QTY_DECIMALS = 6;
// Minimum volatility threshold for trading (avoid trading during very low volatility)
const VOLATILITY_THRESHOLD = 0.005;
// Stop loss percentage (5% by default)
const STOP_LOSS_PCT = 0.05;
// Rebalance threshold (10% by default)
const REBALANCE_THRESHOLD = 0.10;

export function calculateVolatility(prices) {
  if (prices.length < 2) return 0;

  // Calculate log returns
  const logReturns = [];
  for (let i = 1; i < prices.length; i++) {
    const logReturn = Math.log(prices[i] / prices[i - 1]);
    logReturns.push(logReturn);
  }

  // Calculate standard deviation (volatility)
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance = logReturns.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / logReturns.length;
  return Math.sqrt(variance);
}

export function computeSignal(closes, state) {
  if (closes.length < 12) return null;

  // Calculate volatility
  const volatility = calculateVolatility(closes);

  // Skip trading if volatility is too low
  if (volatility < state.volatilityThreshold) {
    return 0;
  }

  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-12));
  const diff = (fast - slow) / slow;

  // Apply volatility adjusted threshold
  const adjustedThreshold = Math.max(0.001, state.signalThreshold * (1 + volatility));

  if (diff > adjustedThreshold) return 1;
  if (diff < -adjustedThreshold) return -1;
  return 0;
}

export function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

export function loadPersistentState() {
  try {
    const statePath = './.strategy_state.json';
    if (fs.existsSync(statePath)) {
      const data = fs.readFileSync(statePath, 'utf8');
      return JSON.parse(data);
    }
  } catch (err) {
    // Ignore errors, will create new state
  }
  return { lastSeq: 0, positions: {} };
}

export function savePersistentState(state) {
  try {
    const statePath = './.strategy_state.json';
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Failed to save persistent state:', err.message);
  }
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Your own price for `symbol`, from PRICE_FEED_URL, REFERENCE_PRICES or REFERENCE_PRICE. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/** The public price source: the middle of Kraken's best ask and bid for every spot coin (BTC-USD), in one call. */
async function fetchPublicPrices(symbols) {
  const coins = symbols.filter((s) => /^[A-Z0-9]+-USD$/.test(s));
  const prices = new Map();
  if (coins.length === 0) return prices;
  // assetVersion=1 has Kraken answer under a coin's plain name, BTC/USD; without it BTC-USD comes back as XXBTZUSD.
  const query = coins.map((s) => s.replace('-', '/')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error(`Kraken: ${(doc.error ?? []).join(', ') || 'no result'}`);
  for (const symbol of coins) {
    const ticker = doc.result[symbol.replace('-', '/')];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (ask > 0 && bid > 0) prices.set(symbol, (ask + bid) / 2);
  }
  return prices;
}

async function step(state, persistentState) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }

  // Get existing positions
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
        avgEntryPrice: Number(p.avg_entry_price ?? 0),
      },
    ]),
  );

  const { symbols } = state;
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  // Process each symbol
  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgEntryPrice: 0 };
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }

    // After three missed cycles the earlier prices are stale: the 12 are gathered again.
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 32) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    const signal = computeSignal(hist, state);
    // Warm-up (fewer than 12 prices) must not skip a stop-loss check on an open position.
    const warmingUp = signal === null;

    // Apply stop loss logic: a triggered stop loss must actually close the position.
    // (The old signalToUse = 0 fell into the "only act on signal" skip below, so no sell was ever sent.)
    let signalToUse = signal; // Create a local copy to avoid scope issues
    let stopLoss = false;
    if (pos.qty > 0 && pos.avgEntryPrice > 0) {
      const currentReturn = (price - pos.avgEntryPrice) / pos.avgEntryPrice;
      if (currentReturn <= -state.stopLossPct) {
        stopLoss = true;
        signalToUse = -1; // Force a full close: targetNotional drops to 0 below, qty is pos.qtyText.
        console.log(`[${new Date().toISOString()}] Stop loss triggered for ${symbol} at ${price.toFixed(2)} (return ${(currentReturn * 100).toFixed(2)}% <= -${(state.stopLossPct * 100).toFixed(2)}%): selling position`);
      }
    }

    // Only act on signal. During warm-up, only a triggered stop loss may trade.
    if (signalToUse === 0 || (warmingUp && !stopLoss)) continue;

    const unitValue = price * UNIT_MULTIPLIER;
    const currentValue = pos.qty * unitValue;
    const targetNotional = signalToUse > 0 ? equity * state.maxPosFrac : 0;
    const deltaNotional = targetNotional - currentValue;

    // Apply rebalancing control
    const currentTargetRatio = currentValue / equity;
    const targetRatio = targetNotional / equity;
    const rebalanceNeeded = Math.abs(currentTargetRatio - targetRatio) > state.rebalanceThreshold;

    // Only execute if significant movement or rebalancing needed; a stop-loss close always executes.
    if (!stopLoss && Math.abs(deltaNotional) < equity * 0.01 && !rebalanceNeeded) continue;

    // Increment sequence number from persistent storage
    persistentState.lastSeq += 1;
    state.seq = persistentState.lastSeq;

    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;

    if (deltaNotional > 0) {
      // Buy order
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      // Sell order
      const sellQty = targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / unitValue));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      // Refused: the market is closed, say, or has left the list. The other symbols still get their turn.
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);

    // Save updated persistent state
    await savePersistentState(persistentState);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }

  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxPosFrac = Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.15')));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  // Whatever you set wins: the public source is read only when none of the three is there.
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';
  const volatilityThreshold = Number(process.env.VOLATILITY_THRESHOLD ?? VOLATILITY_THRESHOLD);
  const stopLossPct = Number(process.env.STOP_LOSS_PCT ?? STOP_LOSS_PCT);
  const rebalanceThreshold = Number(process.env.REBALANCE_THRESHOLD ?? REBALANCE_THRESHOLD);
  const signalThreshold = Number(process.env.SIGNAL_THRESHOLD ?? 0.004);

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    volatilityThreshold,
    stopLossPct,
    rebalanceThreshold,
    signalThreshold,
    // Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
  };

  console.log(`Starting predicted-crypto-week-02 bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',')}, commit8=${commit8}, maxPosFrac=${maxPosFrac})`);

  // Load persistent state
  const persistentState = loadPersistentState();

  while (true) {
    try {
      await step(state, persistentState);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}