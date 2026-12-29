// Let's debug what happens with our test data
console.log("Debugging computeSignal function...");

// Simulate what happens in computeSignal
function calculateVolatility(prices) {
  if (prices.length < 2) return 0;
  const logReturns = [];
  for (let i = 1; i < prices.length; i++) {
    const logReturn = Math.log(prices[i] / prices[i - 1]);
    logReturns.push(logReturn);
  }
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance = logReturns.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / logReturns.length;
  return Math.sqrt(variance);
}

function computeSignal(closes, state) {
  if (closes.length < 12) return null;

  // Calculate volatility
  const volatility = calculateVolatility(closes);
  console.log(`Volatility: ${volatility}`);

  // Skip trading if volatility is too low
  if (volatility < (state?.volatilityThreshold ?? 0.005)) {
    console.log("Skipping due to low volatility");
    return 0;
  }

  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-12));
  const diff = (fast - slow) / slow;
  console.log(`Fast: ${fast}, Slow: ${slow}, Diff: ${diff}`);

  // Apply volatility adjusted threshold
  const adjustedThreshold = Math.max(0.001, (state?.signalThreshold ?? 0.004) * (1 + volatility));
  console.log(`Adjusted threshold: ${adjustedThreshold}`);

  if (diff > adjustedThreshold) {
    console.log("Returning UP signal");
    return 1;
  }
  if (diff < -adjustedThreshold) {
    console.log("Returning DOWN signal");
    return -1;
  }
  console.log("Returning ZERO signal");
  return 0;
}

// Test the failing cases
console.log("\n--- Testing Uptrend ---");
const uptrendPrices = Array(12).fill(0).map((_, i) => 100 + i * 1.0);
console.log("Prices:", uptrendPrices);
const uptrendSignal = computeSignal(uptrendPrices, { volatilityThreshold: 0.001, signalThreshold: 0.004 });
console.log("Uptrend signal:", uptrendSignal);

console.log("\n--- Testing Downtrend ---");
const downtrendPrices = Array(12).fill(0).map((_, i) => 100 - i * 1.0);
console.log("Prices:", downtrendPrices);
const downtrendSignal = computeSignal(downtrendPrices, { volatilityThreshold: 0.001, signalThreshold: 0.004 });
console.log("Downtrend signal:", downtrendSignal);