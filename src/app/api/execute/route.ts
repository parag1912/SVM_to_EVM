import { NextRequest, NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { prisma } from "@/lib/prisma";
import { isQuoteExpired, validateProfitability } from "@/lib/fees";
import {
  executeSwap,
  SwapError,
  type ExecuteSwapParams,
} from "@/lib/transaction";
import type { NormalizedQuote, QuoteStep } from "@/lib/bridges";

// ---------------------------------------------------------------------------
// Request types
// ---------------------------------------------------------------------------

/** Shape the client sends — mirrors what /api/quote returns. */
interface SelectedQuote {
  provider: string;
  sourceAmount: string;
  estimatedOutput: string;
  bridgeFee: number;
  estimatedTime: number;
  steps: { type: string; description: string; chain: string }[];
  expiresAt: number;
  fee: {
    bridgeFee: string;
    sponsorFee: string;
    volatilityBuffer: string;
    totalFeeUsd: string;
    totalInToken: string;
    feeToken: string;
  };
  rawQuote: unknown;
}

interface ExecuteRequest {
  userPublicKey: string;         // Solana public key (base58)
  signedTransaction: string;     // base64-encoded user-signed tx
  destAddress: string;           // EVM recipient (0x…)
  sourceToken: string;           // symbol ("SOL") or mint address
  destChain: string;             // "ethereum" | "polygon"
  destToken: string;             // symbol ("USDC") or contract address
  quote: SelectedQuote;          // one item from /api/quote quotes array
  gasCostLamports: number;       // from /api/quote gasCost.lamports
  quoteTimestamp: number;        // from /api/quote quoteTimestamp
}

// ---------------------------------------------------------------------------
// POST /api/execute
// ---------------------------------------------------------------------------

export async function POST(req: NextRequest) {
  try {
    const body: ExecuteRequest = await req.json();

    const {
      userPublicKey,
      signedTransaction,
      destAddress,
      sourceToken,
      destChain,
      destToken,
      quote,
      gasCostLamports,
      quoteTimestamp,
    } = body;

    // ------------------------------------------------------------------
    // 1. Validate required fields
    // ------------------------------------------------------------------

    if (!userPublicKey || !signedTransaction || !destAddress || !quote) {
      return NextResponse.json(
        { error: "Missing required fields: userPublicKey, signedTransaction, destAddress, quote" },
        { status: 400 }
      );
    }

    if (!quote.provider || !quote.rawQuote || !quote.fee) {
      return NextResponse.json(
        { error: "Invalid quote object — missing provider, rawQuote, or fee" },
        { status: 400 }
      );
    }

    console.log("[execute] Swap execution request", {
      userPublicKey,
      sourceToken,
      destChain,
      destToken,
      provider: quote.provider,
      sourceAmount: quote.sourceAmount,
      feeInToken: quote.fee.totalInToken,
      feeToken: quote.fee.feeToken,
      gasCostLamports,
      quoteAgeMs: Date.now() - quoteTimestamp,
    });

    // ------------------------------------------------------------------
    // 2. Safety gate: quote freshness
    // ------------------------------------------------------------------

    if (isQuoteExpired(quoteTimestamp)) {
      console.warn("[execute] Quote expired", { quoteTimestamp, ageMs: Date.now() - quoteTimestamp });
      return NextResponse.json(
        { error: "Quote expired. Please request a new quote." },
        { status: 400, }
      );
    }

    // ------------------------------------------------------------------
    // 3. Safety gate: profitability (fee >= gas × 1.2)
    // ------------------------------------------------------------------

    const feeCollectedLamports = Number(quote.fee.totalInToken);
    const profitCheck = validateProfitability(gasCostLamports, feeCollectedLamports);
    if (!profitCheck.safe) {
      console.warn("[execute] Profitability check failed", {
        gasCostLamports,
        feeCollectedLamports,
        ratio: feeCollectedLamports / gasCostLamports,
      });
      return NextResponse.json(
        { error: `Safety check failed: ${profitCheck.reason}` },
        { status: 400 }
      );
    }

    // ------------------------------------------------------------------
    // 4. Record swap as pending in the database
    // ------------------------------------------------------------------

    const swap = await prisma.swap.create({
      data: {
        userWallet: userPublicKey,
        sourceChain: "solana",
        sourceToken,
        sourceAmount: quote.sourceAmount,
        destChain,
        destToken,
        destAmount: quote.estimatedOutput,
        provider: quote.provider,
        feeAmount: quote.fee.totalInToken,
        feeToken: quote.fee.feeToken,
        status: "pending",
      },
    });

    // ------------------------------------------------------------------
    // 5. Execute the swap
    // ------------------------------------------------------------------

    try {
      // Reconstruct NormalizedQuote from the selected quote
      const normalizedQuote: NormalizedQuote = {
        provider: quote.provider as "relay" | "debridge",
        sourceAmount: quote.sourceAmount,
        estimatedOutput: quote.estimatedOutput,
        bridgeFee: quote.bridgeFee,
        estimatedTime: quote.estimatedTime,
        steps: quote.steps as QuoteStep[],
        rawQuote: quote.rawQuote,
        expiresAt: quote.expiresAt,
      };

      const executeParams: ExecuteSwapParams = {
        userPublicKey: new PublicKey(userPublicKey),
        sourceToken,
        sourceAmount: BigInt(quote.sourceAmount),
        destAddress,
        selectedQuote: normalizedQuote,
        feeAmount: BigInt(quote.fee.totalInToken),
        feeToken: quote.fee.feeToken,
        gasCostLamports,
        quoteTimestamp,
        userSignedTx: Buffer.from(signedTransaction, "base64"),
      };

      const result = await executeSwap(executeParams);

      console.log("[execute] Swap succeeded", {
        swapId: swap.id,
        txSignature: result.txSignature,
        confirmed: result.confirmed,
        sponsoredGasLamports: result.sponsoredGas,
        feeCollectedLamports,
        profitRatio: (feeCollectedLamports / gasCostLamports).toFixed(3),
      });

      // Update DB with success
      await prisma.swap.update({
        where: { id: swap.id },
        data: {
          txHash: result.txSignature,
          status: result.confirmed ? "confirmed" : "submitted",
        },
      });

      return NextResponse.json({
        swapId: swap.id,
        txSignature: result.txSignature,
        confirmed: result.confirmed,
        sponsoredGas: result.sponsoredGas,
        status: result.confirmed ? "confirmed" : "submitted",
      });
    } catch (err) {
      // Update DB with failure
      const errorMsg =
        err instanceof SwapError ? err.message : "Unknown execution error";
      const errorCode =
        err instanceof SwapError ? err.code : "SEND_FAILED";

      console.error("[execute] Swap failed", {
        swapId: swap.id,
        errorCode,
        errorMsg,
        gasCostLamports,
        feeCollectedLamports,
      });

      await prisma.swap.update({
        where: { id: swap.id },
        data: { status: `failed:${errorCode}` },
      });

      const httpStatus =
        err instanceof SwapError
          ? ERROR_STATUS_MAP[err.code] ?? 500
          : 500;

      return NextResponse.json(
        {
          error: errorMsg,
          code: errorCode,
          swapId: swap.id,
        },
        { status: httpStatus }
      );
    }
  } catch (error) {
    console.error("Execute error:", error);
    return NextResponse.json(
      { error: "Failed to execute swap" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// Error code → HTTP status mapping
// ---------------------------------------------------------------------------

const ERROR_STATUS_MAP: Record<string, number> = {
  QUOTE_EXPIRED: 400,
  INSUFFICIENT_BALANCE: 400,
  PROFITABILITY_FAILED: 400,
  SLIPPAGE_EXCEEDED: 422,
  BUILD_FAILED: 500,
  SEND_FAILED: 502,
  NETWORK_ERROR: 503,
  TOKEN2022_FEE_ERROR: 422,
};
