import { LAMPORTS_PER_SOL } from "./solana";

// ---------------------------------------------------------------------------
// Constants — these are the levers that protect us from losing money
// ---------------------------------------------------------------------------

/** We charge 1.5× the gas cost we sponsor (50 % markup). */
const SPONSOR_FEE_MULTIPLIER = 1.5;

/** 0.5 % volatility buffer applied to the total swap amount. */
const VOLATILITY_BUFFER_BPS = 50; // 50 bps = 0.5 %

/** Hard profitability floor: collected fee must be >= gasCost × 1.2. */
const MIN_PROFIT_MULTIPLIER = 1.2;

/** Quotes older than this are rejected. */
const QUOTE_EXPIRY_MS = 30_000; // 30 seconds

/** Max slippage tolerance we allow a user to set. */
const MAX_SLIPPAGE_BPS = 100; // 1 %

/** Minimum fee in USD — floor for dust‑sized swaps. */
const MIN_FEE_USD = 0.10;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BridgeQuote {
  provider: string;
  sourceAmount: string; // raw amount in smallest unit
  destAmount: string;
  bridgeFeeUsd: number; // fee the bridge provider charges (informational)
  estimatedGas: string; // bridge‑reported gas (informational)
  quoteTimestamp: number; // Date.now() when quote was received
}

export interface FeeBreakdown {
  /** Fee the bridge provider charges (pass‑through to user, informational). */
  bridgeFee: number;
  /** What we charge for sponsoring the Solana gas (gasCost × 1.5). */
  sponsorFee: number;
  /** 0.5 % of swap value — covers price movement between quote and exec. */
  volatilityBuffer: number;
  /** bridgeFee + sponsorFee + volatilityBuffer */
  totalFee: number;
  /** totalFee converted to the fee token's smallest unit. */
  totalInToken: bigint;
  /** The Solana gas cost in lamports that we are sponsoring. */
  gasCostLamports: number;
  /** totalFee / gasCostUsd — must be >= 1.2 for safety. */
  profitRatio: number;
  /** Whether this quote passes all safety checks. */
  isViable: boolean;
}

// ---------------------------------------------------------------------------
// Core fee calculation
// ---------------------------------------------------------------------------

/**
 * Calculate the full fee breakdown for a bridge quote.
 *
 * @param bridgeQuote – quote from Relay or deBridge
 * @param solanaGasCostLamports – estimated Solana tx fee (from estimateTransactionFee)
 * @param sourceTokenPriceUsd – USD price of the source token (SOL, USDC, etc.)
 * @param sourceTokenDecimals – decimals of the source token
 * @param feeTokenPriceUsd – USD price of the token we collect fees in
 * @param feeTokenDecimals – decimals of the fee token
 */
export function calculateFees(
  bridgeQuote: BridgeQuote,
  solanaGasCostLamports: number,
  sourceTokenPriceUsd: number,
  sourceTokenDecimals: number,
  feeTokenPriceUsd: number = sourceTokenPriceUsd,
  feeTokenDecimals: number = sourceTokenDecimals
): FeeBreakdown {
  // 1. Bridge fee (pass‑through, informational)
  const bridgeFee = bridgeQuote.bridgeFeeUsd;

  // 2. Sponsor fee = gas cost × 1.5  (50 % markup)
  const gasCostUsd = (solanaGasCostLamports / LAMPORTS_PER_SOL) * sourceTokenPriceUsd;
  const sponsorFee = gasCostUsd * SPONSOR_FEE_MULTIPLIER;

  // 3. Volatility buffer = 0.5 % of swap value
  const swapAmountRaw = Number(bridgeQuote.sourceAmount);
  const swapAmountUsd =
    (swapAmountRaw / Math.pow(10, sourceTokenDecimals)) * sourceTokenPriceUsd;
  const volatilityBuffer = swapAmountUsd * (VOLATILITY_BUFFER_BPS / 10_000);

  // 4. Total — enforce a floor
  const totalFee = Math.max(bridgeFee + sponsorFee + volatilityBuffer, MIN_FEE_USD);

  // 5. Convert to fee token's smallest unit
  const totalInToken = BigInt(
    Math.ceil((totalFee / feeTokenPriceUsd) * Math.pow(10, feeTokenDecimals))
  );

  // 6. Profitability ratio (our collected fees vs the gas we sponsor)
  const profitRatio = gasCostUsd > 0 ? totalFee / gasCostUsd : Infinity;
  const isViable = profitRatio >= MIN_PROFIT_MULTIPLIER;

  return {
    bridgeFee,
    sponsorFee,
    volatilityBuffer,
    totalFee,
    totalInToken,
    gasCostLamports: solanaGasCostLamports,
    profitRatio,
    isViable,
  };
}

// ---------------------------------------------------------------------------
// Safety validators — called again at execution time as a hard gate
// ---------------------------------------------------------------------------

/**
 * Final profitability check: fee collected >= gasCost × 1.2.
 * Called right before we co‑sign the transaction.
 */
export function validateProfitability(
  gasCostLamports: number,
  feeCollectedLamports: number
): { safe: boolean; reason?: string } {
  if (feeCollectedLamports <= 0) {
    return { safe: false, reason: "No fee collected" };
  }
  if (gasCostLamports <= 0) {
    return { safe: false, reason: "Invalid gas cost (zero or negative)" };
  }

  const ratio = feeCollectedLamports / gasCostLamports;

  if (ratio < MIN_PROFIT_MULTIPLIER) {
    return {
      safe: false,
      reason: `Fee/gas ratio ${ratio.toFixed(3)} is below minimum ${MIN_PROFIT_MULTIPLIER}. ` +
        `Collected ${feeCollectedLamports} lamports vs gas cost ${gasCostLamports} lamports.`,
    };
  }

  return { safe: true };
}

/**
 * Check whether a quote is still fresh (< 30 seconds old).
 */
export function isQuoteExpired(quoteTimestamp: number): boolean {
  return Date.now() - quoteTimestamp > QUOTE_EXPIRY_MS;
}

/**
 * Assert quote freshness — throws instead of returning a boolean.
 */
export function assertQuoteFresh(quoteTimestamp: number): void {
  const ageMs = Date.now() - quoteTimestamp;
  if (ageMs > QUOTE_EXPIRY_MS) {
    throw new Error(
      `Quote expired: age ${(ageMs / 1_000).toFixed(1)}s exceeds ` +
        `${QUOTE_EXPIRY_MS / 1_000}s limit. Request a fresh quote.`
    );
  }
}

/**
 * Validate that user‑requested slippage is within our tolerance (≤ 1 %).
 */
export function validateSlippage(slippageBps: number): {
  valid: boolean;
  reason?: string;
} {
  if (slippageBps < 0) {
    return { valid: false, reason: "Slippage cannot be negative" };
  }
  if (slippageBps > MAX_SLIPPAGE_BPS) {
    return {
      valid: false,
      reason: `Slippage ${slippageBps} bps exceeds max ${MAX_SLIPPAGE_BPS} bps (1%)`,
    };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// Token-2022 transfer‑fee helpers
// ---------------------------------------------------------------------------

/**
 * Deduct a Token-2022 transfer fee from an amount.
 * Returns the amount the recipient actually receives.
 */
export function deductTransferFee(
  amount: bigint,
  transferFeeBps: number
): bigint {
  if (transferFeeBps <= 0) return amount;
  const fee = (amount * BigInt(transferFeeBps)) / BigInt(10_000);
  return amount - fee;
}

/**
 * Given a desired *received* amount, calculate how much must be *sent*
 * to account for a Token-2022 transfer fee.
 */
export function grossUpForTransferFee(
  desiredReceived: bigint,
  transferFeeBps: number
): bigint {
  if (transferFeeBps <= 0) return desiredReceived;
  return (desiredReceived * BigInt(10_000)) / (BigInt(10_000) - BigInt(transferFeeBps));
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  SPONSOR_FEE_MULTIPLIER,
  VOLATILITY_BUFFER_BPS,
  MIN_PROFIT_MULTIPLIER,
  QUOTE_EXPIRY_MS,
  MAX_SLIPPAGE_BPS,
  MIN_FEE_USD,
};
