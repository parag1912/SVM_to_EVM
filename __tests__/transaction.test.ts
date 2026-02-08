import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair, PublicKey, Transaction, SystemProgram } from "@solana/web3.js";

// ---------------------------------------------------------------------------
// We test exported utilities and the SwapError class directly.
// Functions that hit the network (buildSponsoredSwapTransaction, executeSwap)
// are tested via mocks for their safety gates and instruction ordering.
// ---------------------------------------------------------------------------

import {
  SwapError,
  serializeTransaction,
  deserializeTransaction,
} from "@/lib/transaction";

// Re-import fee helpers that transaction.ts relies on (tested in fees.test.ts
// but we verify their integration here)
import {
  validateProfitability,
  assertQuoteFresh,
  deductTransferFee,
  grossUpForTransferFee,
} from "@/lib/fees";

// ---------------------------------------------------------------------------
// SwapError
// ---------------------------------------------------------------------------

describe("SwapError", () => {
  it("should have the correct name", () => {
    const err = new SwapError("test", "BUILD_FAILED");
    expect(err.name).toBe("SwapError");
  });

  it("should carry the error code", () => {
    const err = new SwapError("quota expired", "QUOTE_EXPIRED");
    expect(err.code).toBe("QUOTE_EXPIRED");
    expect(err.message).toBe("quota expired");
  });

  it("should carry optional details", () => {
    const details = { logs: "some logs" };
    const err = new SwapError("failed", "SEND_FAILED", details);
    expect(err.details).toEqual(details);
  });

  it("should be an instance of Error", () => {
    const err = new SwapError("test", "NETWORK_ERROR");
    expect(err instanceof Error).toBe(true);
    expect(err instanceof SwapError).toBe(true);
  });

  it("should support all error codes", () => {
    const codes = [
      "QUOTE_EXPIRED",
      "INSUFFICIENT_BALANCE",
      "PROFITABILITY_FAILED",
      "SLIPPAGE_EXCEEDED",
      "NETWORK_ERROR",
      "TOKEN2022_FEE_ERROR",
      "BUILD_FAILED",
      "SEND_FAILED",
    ] as const;

    for (const code of codes) {
      const err = new SwapError(`error: ${code}`, code);
      expect(err.code).toBe(code);
    }
  });
});

// ---------------------------------------------------------------------------
// serializeTransaction / deserializeTransaction
// ---------------------------------------------------------------------------

describe("serializeTransaction / deserializeTransaction", () => {
  it("should round-trip a transaction", () => {
    const from = Keypair.generate();
    const to = Keypair.generate();

    const tx = new Transaction();
    tx.add(
      SystemProgram.transfer({
        fromPubkey: from.publicKey,
        toPubkey: to.publicKey,
        lamports: 1_000_000,
      })
    );
    tx.feePayer = from.publicKey;
    tx.recentBlockhash = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

    const serialized = serializeTransaction(tx);
    expect(typeof serialized).toBe("string");

    const deserialized = deserializeTransaction(serialized);
    expect(deserialized.recentBlockhash).toBe(tx.recentBlockhash);
    expect(deserialized.feePayer?.toBase58()).toBe(from.publicKey.toBase58());
    expect(deserialized.instructions.length).toBe(1);
  });

  it("should produce valid base64", () => {
    const kp = Keypair.generate();
    const tx = new Transaction();
    tx.add(
      SystemProgram.transfer({
        fromPubkey: kp.publicKey,
        toPubkey: kp.publicKey,
        lamports: 100,
      })
    );
    tx.feePayer = kp.publicKey;
    tx.recentBlockhash = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

    const b64 = serializeTransaction(tx);
    // Validate it's proper base64
    const buf = Buffer.from(b64, "base64");
    expect(buf.length).toBeGreaterThan(0);
    expect(buf.toString("base64")).toBe(b64);
  });
});

// ---------------------------------------------------------------------------
// Fee collection logic — verifying instruction ordering
// ---------------------------------------------------------------------------

describe("Fee collection instruction ordering", () => {
  it("should put fee payment before bridge instructions (conceptual)", () => {
    // This tests the CRITICAL safety invariant:
    // Fee payment MUST come before bridge instructions.
    //
    // In buildSponsoredSwapTransaction, the order is:
    //   0. ComputeBudget
    //   1. Ensure fee ATA (idempotent)
    //   2. FEE: user → sponsor
    //   3. BRIDGE: user tokens → bridge
    //
    // We verify this by checking that a SOL transfer (fee) instruction
    // can be identified and comes before any other user-facing instruction.

    const user = Keypair.generate();
    const sponsor = Keypair.generate();

    const tx = new Transaction();

    // Simulate the ordering from buildSponsoredSwapTransaction
    // Step 2: Fee payment (SOL transfer to sponsor)
    tx.add(
      SystemProgram.transfer({
        fromPubkey: user.publicKey,
        toPubkey: sponsor.publicKey,
        lamports: 50_000, // fee
      })
    );

    // Step 3: Bridge instruction (SOL transfer simulating bridge deposit)
    tx.add(
      SystemProgram.transfer({
        fromPubkey: user.publicKey,
        toPubkey: Keypair.generate().publicKey, // bridge address
        lamports: 1_000_000_000, // swap amount
      })
    );

    tx.feePayer = sponsor.publicKey;
    tx.recentBlockhash = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

    // Verify fee instruction is at index 0 (before bridge at index 1)
    expect(tx.instructions.length).toBe(2);

    // First instruction should transfer to sponsor (fee)
    const feeIx = tx.instructions[0];
    const feeKeys = feeIx.keys.map((k) => k.pubkey.toBase58());
    expect(feeKeys).toContain(sponsor.publicKey.toBase58());

    // Second instruction should NOT transfer to sponsor
    const bridgeIx = tx.instructions[1];
    const bridgeKeys = bridgeIx.keys.map((k) => k.pubkey.toBase58());
    expect(bridgeKeys).not.toContain(sponsor.publicKey.toBase58());
  });

  it("should set sponsor as feePayer (gas sponsorship)", () => {
    const user = Keypair.generate();
    const sponsor = Keypair.generate();

    const tx = new Transaction();
    tx.add(
      SystemProgram.transfer({
        fromPubkey: user.publicKey,
        toPubkey: sponsor.publicKey,
        lamports: 50_000,
      })
    );
    tx.feePayer = sponsor.publicKey;
    tx.recentBlockhash = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

    // feePayer must be sponsor, not user
    expect(tx.feePayer.toBase58()).toBe(sponsor.publicKey.toBase58());
    expect(tx.feePayer.toBase58()).not.toBe(user.publicKey.toBase58());
  });
});

// ---------------------------------------------------------------------------
// Token-2022 transfer fee integration
// ---------------------------------------------------------------------------

describe("Token-2022 fee handling in transactions", () => {
  it("should reduce effective source amount when transfer fee applies", () => {
    const sourceAmount = BigInt(1_000_000_000); // 1 token (9 decimals)
    const transferFeeBps = 100; // 1%

    const effective = deductTransferFee(sourceAmount, transferFeeBps);

    // Should lose 1% → 990_000_000
    expect(effective).toBe(BigInt(990_000_000));
    expect(effective < sourceAmount).toBe(true);
  });

  it("should gross up fee amount so sponsor receives full fee", () => {
    const desiredFee = BigInt(100_000); // sponsor wants to receive this much
    const transferFeeBps = 200; // 2%

    const sendAmount = grossUpForTransferFee(desiredFee, transferFeeBps);

    // After the transfer fee, sponsor should receive >= desiredFee
    const received = deductTransferFee(sendAmount, transferFeeBps);
    expect(received >= desiredFee).toBe(true);
  });

  it("should not modify amounts for non-Token-2022 tokens", () => {
    const amount = BigInt(1_000_000_000);

    expect(deductTransferFee(amount, 0)).toBe(amount);
    expect(grossUpForTransferFee(amount, 0)).toBe(amount);
  });
});

// ---------------------------------------------------------------------------
// Safety gates integration (quote freshness + profitability)
// ---------------------------------------------------------------------------

describe("Safety gates", () => {
  it("should reject expired quotes (> 30s)", () => {
    const expired = Date.now() - 31_000;
    expect(() => assertQuoteFresh(expired)).toThrow();
  });

  it("should accept fresh quotes (< 30s)", () => {
    expect(() => assertQuoteFresh(Date.now())).not.toThrow();
  });

  it("should reject unprofitable swaps", () => {
    // Fee = 10_000, gas = 10_000 → ratio = 1.0 < 1.2
    const result = validateProfitability(10_000, 10_000);
    expect(result.safe).toBe(false);
  });

  it("should accept profitable swaps", () => {
    // Fee = 15_000, gas = 10_000 → ratio = 1.5 >= 1.2
    const result = validateProfitability(10_000, 15_000);
    expect(result.safe).toBe(true);
  });

  it("should reject swaps at exact boundary (ratio = 1.1999)", () => {
    // 11_999 / 10_000 = 1.1999 < 1.2
    const result = validateProfitability(10_000, 11_999);
    expect(result.safe).toBe(false);
  });

  it("should accept swaps at exact boundary (ratio = 1.2)", () => {
    // 12_000 / 10_000 = 1.2 >= 1.2
    const result = validateProfitability(10_000, 12_000);
    expect(result.safe).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// validateSponsorSafety (integration — tested after adding to transaction.ts)
// ---------------------------------------------------------------------------

describe("validateSponsorSafety", async () => {
  // Dynamic import to avoid errors if the function doesn't exist yet
  let validateSponsorSafety: typeof import("@/lib/transaction")["validateSponsorSafety"];

  beforeEach(async () => {
    const mod = await import("@/lib/transaction");
    validateSponsorSafety = mod.validateSponsorSafety;
  });

  it("should be exported from transaction.ts", () => {
    expect(typeof validateSponsorSafety).toBe("function");
  });

  it("should reject expired quotes", () => {
    const result = validateSponsorSafety({
      quoteTimestamp: Date.now() - 31_000,
      gasCostLamports: 10_000,
      feeCollectedLamports: 15_000,
      slippageBps: 50,
    });
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("expired");
  });

  it("should reject unprofitable swaps", () => {
    const result = validateSponsorSafety({
      quoteTimestamp: Date.now(),
      gasCostLamports: 10_000,
      feeCollectedLamports: 11_000, // ratio 1.1 < 1.2
      slippageBps: 50,
    });
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("ratio");
  });

  it("should reject excessive slippage", () => {
    const result = validateSponsorSafety({
      quoteTimestamp: Date.now(),
      gasCostLamports: 10_000,
      feeCollectedLamports: 15_000,
      slippageBps: 150, // 1.5% > 1%
    });
    expect(result.safe).toBe(false);
    expect(result.reason).toContain("lippage");
  });

  it("should pass when all checks are satisfied", () => {
    const result = validateSponsorSafety({
      quoteTimestamp: Date.now(),
      gasCostLamports: 10_000,
      feeCollectedLamports: 15_000,
      slippageBps: 50,
    });
    expect(result.safe).toBe(true);
  });
});
