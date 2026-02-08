import { NextRequest, NextResponse } from "next/server";
import { getAllQuotes, type NormalizedQuote } from "@/lib/bridges";
import { estimateTransactionFee, LAMPORTS_PER_SOL } from "@/lib/solana";
import {
  calculateFees,
  validateSlippage,
  type BridgeQuote,
  type FeeBreakdown,
} from "@/lib/fees";
import { findToken } from "@/lib/tokens";
import { getSolPrice } from "@/lib/price";

// Valid Solana pubkey used when client hasn't connected a wallet yet.
// Must NOT be the System Program — deBridge rejects it as "not allowed account type".
const PLACEHOLDER_WALLET = "4NaFBS26UvpFAHij4HP6tKEAKdsgNa76EpmnCQPAYAXF";

// ---------------------------------------------------------------------------
// Request / Response types
// ---------------------------------------------------------------------------

interface QuoteRequest {
  sourceToken: string; // symbol ("SOL") or mint address
  sourceAmount: string; // human-readable ("1.5") or raw smallest-unit
  destChain: string; // "ethereum" | "polygon"
  destToken: string; // symbol ("USDC") or contract address
  userWallet?: string; // Solana public key (optional for quote-only)
  destAddress?: string; // EVM address (defaults to empty — required for execute)
  slippageBps?: number; // default 50 (0.5%)
}

interface QuoteResponseItem {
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
  // Raw quote needed for execute — client sends it back to /api/execute
  rawQuote: unknown;
}

// ---------------------------------------------------------------------------
// POST /api/quote
// ---------------------------------------------------------------------------

export async function POST(req: NextRequest) {
  try {
    const body: QuoteRequest = await req.json();

    const {
      sourceToken,
      sourceAmount: sourceAmountInput,
      destChain,
      destToken,
      userWallet,
      destAddress = "",
      slippageBps = 50,
    } = body;

    // ------------------------------------------------------------------
    // 1. Validate inputs
    // ------------------------------------------------------------------

    if (!sourceToken || !sourceAmountInput || !destChain || !destToken) {
      return NextResponse.json(
        { error: "Missing required fields: sourceToken, sourceAmount, destChain, destToken" },
        { status: 400 }
      );
    }

    // Use placeholder when wallet not connected (quote-only mode)
    const effectiveWallet = userWallet || PLACEHOLDER_WALLET;

    const slippageCheck = validateSlippage(slippageBps);
    if (!slippageCheck.valid) {
      return NextResponse.json({ error: slippageCheck.reason }, { status: 400 });
    }

    // ------------------------------------------------------------------
    // 2. Resolve tokens
    // ------------------------------------------------------------------

    const srcToken = findToken("solana", sourceToken);
    if (!srcToken) {
      return NextResponse.json(
        { error: `Unknown source token: ${sourceToken}` },
        { status: 400 }
      );
    }

    const dstToken = findToken(destChain, destToken);
    if (!dstToken) {
      return NextResponse.json(
        { error: `Unknown destination token: ${destToken} on ${destChain}` },
        { status: 400 }
      );
    }

    // Convert human-readable amount to smallest unit if needed
    const sourceAmountRaw = toSmallestUnit(sourceAmountInput, srcToken.decimals);
    if (sourceAmountRaw <= 0) {
      return NextResponse.json(
        { error: "sourceAmount must be a positive number" },
        { status: 400 }
      );
    }

    // ------------------------------------------------------------------
    // 3. Fetch quotes + gas estimate + SOL price in parallel
    // ------------------------------------------------------------------

    console.log("[quote] Fetching quotes", {
      sourceToken: srcToken.symbol,
      sourceAmount: sourceAmountRaw,
      destChain,
      destToken: dstToken.symbol,
      effectiveWallet,
      slippageBps,
    });

    const isQuoteOnly = !userWallet;

    const [aggregated, gasFeeEstimate, solPriceUsd] = await Promise.all([
      getAllQuotes({
        sourceChain: "solana",
        destChain,
        sourceToken: srcToken.mint,
        destToken: dstToken.mint,
        amount: String(sourceAmountRaw),
        userWallet: effectiveWallet,
        destAddress: destAddress || effectiveWallet,
        slippageBps,
        quoteOnly: isQuoteOnly,
      }),
      estimateTransactionFee().catch(() => null),
      getSolPrice(),
    ]);

    console.log("[quote] Received quotes:", {
      providers: aggregated.quotes.map((q) => q.provider),
      errors: aggregated.errors.map((e) => e.provider),
      gasCostLamports: gasFeeEstimate?.totalFee ?? 15_000,
      solPriceUsd,
    });

    if (aggregated.quotes.length === 0) {
      return NextResponse.json(
        {
          error: "No quotes available from any provider",
          providerErrors: aggregated.errors.map((e) => ({
            provider: e.provider,
            error: e.error,
          })),
        },
        { status: 502 }
      );
    }

    // ------------------------------------------------------------------
    // 4. Calculate fees for each quote
    // ------------------------------------------------------------------

    const gasCostLamports = gasFeeEstimate?.totalFee ?? 15_000;
    const now = Date.now();

    // Determine the fee token — we collect in SOL by default
    const feeToken = "SOL";
    const feeTokenDecimals = 9;
    const feeTokenPriceUsd = solPriceUsd;

    const quotesWithFees: {
      quote: NormalizedQuote;
      fees: FeeBreakdown;
    }[] = aggregated.quotes.map((q) => {
      const bridgeQuote: BridgeQuote = {
        provider: q.provider,
        sourceAmount: q.sourceAmount,
        destAmount: q.estimatedOutput,
        bridgeFeeUsd: q.bridgeFee,
        estimatedGas: String(gasCostLamports),
        quoteTimestamp: now,
      };

      const fees = calculateFees(
        bridgeQuote,
        gasCostLamports,
        solPriceUsd,
        srcToken.decimals,
        feeTokenPriceUsd,
        feeTokenDecimals
      );

      return { quote: q, fees };
    });

    console.log("[quote] Fee analysis", {
      totalQuotes: quotesWithFees.length,
      fees: quotesWithFees.map((q) => ({
        provider: q.quote.provider,
        totalFeeUsd: q.fees.totalFee.toFixed(4),
        profitRatio: q.fees.profitRatio.toFixed(3),
        isViable: q.fees.isViable,
      })),
    });

    // ------------------------------------------------------------------
    // 5. Build response — per-quote fee breakdown
    // ------------------------------------------------------------------

    // Return ALL quotes — viability is enforced at execution time.
    // Already sorted best-rate-first by getAllQuotes.
    const responseQuotes: QuoteResponseItem[] = quotesWithFees.map((v) => ({
      provider: v.quote.provider,
      sourceAmount: v.quote.sourceAmount,
      estimatedOutput: v.quote.estimatedOutput,
      bridgeFee: v.quote.bridgeFee,
      estimatedTime: v.quote.estimatedTime,
      steps: v.quote.steps,
      expiresAt: v.quote.expiresAt,
      fee: {
        bridgeFee: v.fees.bridgeFee.toFixed(4),
        sponsorFee: v.fees.sponsorFee.toFixed(4),
        volatilityBuffer: v.fees.volatilityBuffer.toFixed(4),
        totalFeeUsd: v.fees.totalFee.toFixed(4),
        totalInToken: v.fees.totalInToken.toString(),
        feeToken,
      },
      rawQuote: v.quote.rawQuote,
    }));

    return NextResponse.json({
      quotes: responseQuotes,
      gasCost: {
        lamports: gasCostLamports,
        usd: ((gasCostLamports / LAMPORTS_PER_SOL) * solPriceUsd).toFixed(6),
      },
      solPrice: solPriceUsd,
      quoteTimestamp: now,
      providerErrors:
        aggregated.errors.length > 0
          ? aggregated.errors.map((e) => ({
              provider: e.provider,
              error: e.error,
            }))
          : undefined,
    });
  } catch (error) {
    console.error("Quote error:", error);
    return NextResponse.json(
      { error: "Internal error fetching quotes" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a human-readable amount ("1.5") or raw string ("1500000000")
 * to the smallest unit as a number.
 */
function toSmallestUnit(input: string, decimals: number): number {
  const trimmed = input.trim();

  // If the input contains a dot, treat it as human-readable
  if (trimmed.includes(".")) {
    const parsed = parseFloat(trimmed);
    if (isNaN(parsed) || parsed <= 0) return 0;
    return Math.floor(parsed * Math.pow(10, decimals));
  }

  // Otherwise treat as raw smallest unit
  const raw = parseInt(trimmed, 10);
  return isNaN(raw) || raw <= 0 ? 0 : raw;
}
