import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  calculateFees,
  validateProfitability,
  isQuoteExpired,
  assertQuoteFresh,
  validateSlippage,
  deductTransferFee,
  grossUpForTransferFee,
  SPONSOR_FEE_MULTIPLIER,
  VOLATILITY_BUFFER_BPS,
  MIN_PROFIT_MULTIPLIER,
  QUOTE_EXPIRY_MS,
  MAX_SLIPPAGE_BPS,
  MIN_FEE_USD,
  type BridgeQuote,
} from "@/lib/fees";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;

function makeBridgeQuote(overrides: Partial<BridgeQuote> = {}): BridgeQuote {
  return {
    provider: "relay",
    sourceAmount: "1000000000", // 1 SOL in lamports
    destAmount: "150000000",    // $150 USDC (6 decimals)
    bridgeFeeUsd: 0.50,
    estimatedGas: "15000",
    quoteTimestamp: Date.now(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// calculateFees
// ---------------------------------------------------------------------------

describe("calculateFees", () => {
  const solPriceUsd = 150; // $150/SOL
  const solDecimals = 9;

  it("should calculate all fee components", () => {
    const quote = makeBridgeQuote();
    const gasCostLamports = 15_000; // 0.000015 SOL

    const fees = calculateFees(
      quote,
      gasCostLamports,
      solPriceUsd,
      solDecimals
    );

    // Bridge fee = $0.50
    expect(fees.bridgeFee).toBe(0.50);

    // Sponsor fee = (15000 / 1e9) * 150 * 1.5
    const expectedSponsorFee = (gasCostLamports / LAMPORTS_PER_SOL) * solPriceUsd * SPONSOR_FEE_MULTIPLIER;
    expect(fees.sponsorFee).toBeCloseTo(expectedSponsorFee, 10);

    // Volatility buffer = (1e9 / 1e9) * 150 * (50 / 10000) = 150 * 0.005 = $0.75
    const expectedVolBuffer = (1_000_000_000 / Math.pow(10, solDecimals)) * solPriceUsd * (VOLATILITY_BUFFER_BPS / 10_000);
    expect(fees.volatilityBuffer).toBeCloseTo(expectedVolBuffer, 10);

    // Total = bridge + sponsor + volatility (at least MIN_FEE_USD)
    const rawTotal = fees.bridgeFee + fees.sponsorFee + fees.volatilityBuffer;
    expect(fees.totalFee).toBe(Math.max(rawTotal, MIN_FEE_USD));

    // totalInToken should be a bigint > 0
    expect(typeof fees.totalInToken).toBe("bigint");
    expect(fees.totalInToken > BigInt(0)).toBe(true);

    // Gas cost passed through
    expect(fees.gasCostLamports).toBe(gasCostLamports);
  });

  it("should NEVER allow sponsor loss (profitRatio >= 1.2)", () => {
    // Test with a range of realistic gas costs and amounts
    const testCases = [
      { gasCost: 5_000, sourceAmount: "100000000" },       // 0.1 SOL
      { gasCost: 10_000, sourceAmount: "500000000" },      // 0.5 SOL
      { gasCost: 15_000, sourceAmount: "1000000000" },     // 1 SOL
      { gasCost: 50_000, sourceAmount: "5000000000" },     // 5 SOL
      { gasCost: 100_000, sourceAmount: "10000000000" },   // 10 SOL
      { gasCost: 200_000, sourceAmount: "100000000000" },  // 100 SOL
    ];

    for (const tc of testCases) {
      const quote = makeBridgeQuote({
        sourceAmount: tc.sourceAmount,
        bridgeFeeUsd: 0.01, // minimal bridge fee
      });

      const fees = calculateFees(quote, tc.gasCost, solPriceUsd, solDecimals);

      // The 0.5% volatility buffer alone on any meaningful amount
      // dwarfs the gas cost, so this should always pass
      expect(fees.profitRatio).toBeGreaterThanOrEqual(MIN_PROFIT_MULTIPLIER);
      expect(fees.isViable).toBe(true);
    }
  });

  it("should enforce MIN_FEE_USD floor for dust-sized swaps", () => {
    // Very small swap: 1000 lamports = 0.000001 SOL = $0.00015
    const quote = makeBridgeQuote({
      sourceAmount: "1000",
      bridgeFeeUsd: 0,
    });

    const fees = calculateFees(quote, 5_000, solPriceUsd, solDecimals);

    expect(fees.totalFee).toBeGreaterThanOrEqual(MIN_FEE_USD);
  });

  it("should apply volatility buffer proportional to swap size", () => {
    const smallQuote = makeBridgeQuote({ sourceAmount: "1000000000" }); // 1 SOL
    const bigQuote = makeBridgeQuote({ sourceAmount: "10000000000" });  // 10 SOL

    const smallFees = calculateFees(smallQuote, 15_000, solPriceUsd, solDecimals);
    const bigFees = calculateFees(bigQuote, 15_000, solPriceUsd, solDecimals);

    // 10× bigger swap → 10× bigger volatility buffer
    expect(bigFees.volatilityBuffer).toBeCloseTo(smallFees.volatilityBuffer * 10, 6);
  });

  it("should convert totalFee to correct token units", () => {
    const quote = makeBridgeQuote({ bridgeFeeUsd: 1.0 });
    const gasCost = 15_000;

    // Fee in SOL (9 decimals, $150/SOL)
    const feesSol = calculateFees(quote, gasCost, solPriceUsd, solDecimals);

    // Fee in USDC (6 decimals, $1/USDC)
    const feesUsdc = calculateFees(
      quote, gasCost, solPriceUsd, solDecimals,
      1.0, // USDC price
      6    // USDC decimals
    );

    // Both should have the same USD total
    expect(feesSol.totalFee).toBeCloseTo(feesUsdc.totalFee, 6);

    // USDC token amount should be roughly totalFee * 1e6
    const expectedUsdcTokens = BigInt(Math.ceil(feesUsdc.totalFee * 1e6));
    expect(feesUsdc.totalInToken).toBe(expectedUsdcTokens);
  });

  it("should handle zero bridge fee", () => {
    const quote = makeBridgeQuote({ bridgeFeeUsd: 0 });
    const fees = calculateFees(quote, 15_000, solPriceUsd, solDecimals);

    expect(fees.bridgeFee).toBe(0);
    expect(fees.totalFee).toBeGreaterThan(0);
    expect(fees.sponsorFee).toBeGreaterThan(0);
  });

  it("should handle extreme gas costs gracefully", () => {
    // Very high gas: 10M lamports = 0.01 SOL = $1.50
    const quote = makeBridgeQuote({ sourceAmount: "100000000000" }); // 100 SOL
    const fees = calculateFees(quote, 10_000_000, solPriceUsd, solDecimals);

    // Should still be viable for a 100 SOL swap
    expect(fees.isViable).toBe(true);
    expect(fees.sponsorFee).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// validateProfitability
// ---------------------------------------------------------------------------

describe("validateProfitability", () => {
  it("should pass when fee >= gas * 1.2", () => {
    const result = validateProfitability(10_000, 12_000);
    expect(result.safe).toBe(true);
  });

  it("should pass when fee is exactly gas * 1.2", () => {
    const result = validateProfitability(10_000, 12_000);
    expect(result.safe).toBe(true);
  });

  it("should fail when fee < gas * 1.2", () => {
    const result = validateProfitability(10_000, 11_999);
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("ratio");
  });

  it("should fail when fee is zero", () => {
    const result = validateProfitability(10_000, 0);
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("No fee collected");
  });

  it("should fail when gas cost is zero", () => {
    const result = validateProfitability(0, 10_000);
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("Invalid gas cost");
  });

  it("should fail when gas cost is negative", () => {
    const result = validateProfitability(-1, 10_000);
    expect(result.safe).toBe(false);
  });

  it("should pass with large margins", () => {
    const result = validateProfitability(10_000, 1_000_000);
    expect(result.safe).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isQuoteExpired / assertQuoteFresh
// ---------------------------------------------------------------------------

describe("isQuoteExpired", () => {
  it("should return false for a fresh quote", () => {
    expect(isQuoteExpired(Date.now())).toBe(false);
  });

  it("should return false at 29 seconds", () => {
    expect(isQuoteExpired(Date.now() - 29_000)).toBe(false);
  });

  it("should return true at 31 seconds", () => {
    expect(isQuoteExpired(Date.now() - 31_000)).toBe(true);
  });

  it("should return true for very old quotes", () => {
    expect(isQuoteExpired(Date.now() - 120_000)).toBe(true);
  });
});

describe("assertQuoteFresh", () => {
  it("should not throw for a fresh quote", () => {
    expect(() => assertQuoteFresh(Date.now())).not.toThrow();
  });

  it("should throw for an expired quote", () => {
    expect(() => assertQuoteFresh(Date.now() - 31_000)).toThrow("Quote expired");
  });

  it("should include age in the error message", () => {
    expect(() => assertQuoteFresh(Date.now() - 45_000)).toThrow("45");
  });
});

// ---------------------------------------------------------------------------
// validateSlippage
// ---------------------------------------------------------------------------

describe("validateSlippage", () => {
  it("should accept 0 bps", () => {
    expect(validateSlippage(0).valid).toBe(true);
  });

  it("should accept 50 bps (0.5%)", () => {
    expect(validateSlippage(50).valid).toBe(true);
  });

  it("should accept 100 bps (1%)", () => {
    expect(validateSlippage(100).valid).toBe(true);
  });

  it("should reject 101 bps (> 1%)", () => {
    const result = validateSlippage(101);
    expect(result.valid).toBe(false);
    expect(result.reason).toContain("exceeds max");
  });

  it("should reject negative slippage", () => {
    const result = validateSlippage(-1);
    expect(result.valid).toBe(false);
    expect(result.reason).toContain("negative");
  });
});

// ---------------------------------------------------------------------------
// Token-2022 transfer fee helpers
// ---------------------------------------------------------------------------

describe("deductTransferFee", () => {
  it("should return full amount when fee is 0", () => {
    const amount = BigInt(1_000_000);
    expect(deductTransferFee(amount, 0)).toBe(amount);
  });

  it("should deduct correct fee at 100 bps (1%)", () => {
    const amount = BigInt(1_000_000);
    const result = deductTransferFee(amount, 100);
    // 1% of 1_000_000 = 10_000 → received = 990_000
    expect(result).toBe(BigInt(990_000));
  });

  it("should deduct correct fee at 50 bps (0.5%)", () => {
    const amount = BigInt(10_000_000);
    const result = deductTransferFee(amount, 50);
    // 0.5% of 10M = 50_000 → received = 9_950_000
    expect(result).toBe(BigInt(9_950_000));
  });

  it("should handle small amounts without underflow", () => {
    const amount = BigInt(10);
    const result = deductTransferFee(amount, 100);
    // 1% of 10 = 0 (truncated) → received = 10
    expect(result).toBe(BigInt(10));
  });

  it("should return full amount when fee is negative", () => {
    expect(deductTransferFee(BigInt(1000), -50)).toBe(BigInt(1000));
  });
});

describe("grossUpForTransferFee", () => {
  it("should return same amount when fee is 0", () => {
    const desired = BigInt(1_000_000);
    expect(grossUpForTransferFee(desired, 0)).toBe(desired);
  });

  it("should gross up correctly at 100 bps (1%)", () => {
    const desired = BigInt(990_000);
    const sendAmount = grossUpForTransferFee(desired, 100);
    // sendAmount * (10000 - 100) / 10000 should >= desired
    const afterFee = deductTransferFee(sendAmount, 100);
    expect(afterFee >= desired).toBe(true);
  });

  it("should be the inverse of deductTransferFee", () => {
    const original = BigInt(1_000_000);
    const feeBps = 200; // 2%

    const afterDeduct = deductTransferFee(original, feeBps);
    const grossedUp = grossUpForTransferFee(afterDeduct, feeBps);

    // Grossing up the deducted amount should recover the original (or slightly more due to rounding)
    expect(grossedUp >= original).toBe(true);
    // And the difference should be at most 1 unit (rounding)
    expect(grossedUp - original <= BigInt(1)).toBe(true);
  });

  it("should return same amount when fee is negative", () => {
    expect(grossUpForTransferFee(BigInt(1000), -50)).toBe(BigInt(1000));
  });
});

// ---------------------------------------------------------------------------
// Constants exported correctly
// ---------------------------------------------------------------------------

describe("exported constants", () => {
  it("should export safety constants", () => {
    expect(SPONSOR_FEE_MULTIPLIER).toBe(1.5);
    expect(VOLATILITY_BUFFER_BPS).toBe(50);
    expect(MIN_PROFIT_MULTIPLIER).toBe(1.2);
    expect(QUOTE_EXPIRY_MS).toBe(30_000);
    expect(MAX_SLIPPAGE_BPS).toBe(100);
    expect(MIN_FEE_USD).toBe(0.10);
  });
});
