import { getRelayQuote } from "./relay";
import { getDebridgeQuote } from "./debridge";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type Provider = "relay" | "debridge";

export interface QuoteParams {
  sourceChain: string;
  destChain: string;
  sourceToken: string; // mint address (Solana) or contract address (EVM)
  destToken: string;
  amount: string; // in smallest unit (lamports / wei / etc.)
  userWallet: string; // sender address (Solana pubkey)
  destAddress: string; // recipient address on destination chain
  slippageBps?: number;
  quoteOnly?: boolean; // true when wallet not connected (placeholder address)
}

export interface NormalizedQuote {
  provider: Provider;
  sourceAmount: string; // echoed back
  estimatedOutput: string; // what the user receives (smallest unit)
  bridgeFee: number; // bridge provider fee in USD
  estimatedTime: number; // seconds
  steps: QuoteStep[];
  rawQuote: unknown; // full provider response for execution
  expiresAt: number; // Date.now() + 30_000
}

export interface QuoteStep {
  type: "approval" | "deposit" | "bridge" | "claim" | "swap";
  description: string;
  chain: string;
}

// ---------------------------------------------------------------------------
// Timeout helper
// ---------------------------------------------------------------------------

const PROVIDER_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${PROVIDER_TIMEOUT_MS}ms`)),
      PROVIDER_TIMEOUT_MS
    );

    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------

export interface AggregatedQuotes {
  quotes: NormalizedQuote[];
  errors: { provider: Provider; error: string }[];
}

/**
 * Fetch quotes from all bridge providers in parallel.
 *
 * - Each provider gets a 5-second timeout.
 * - Failed / timed-out providers are recorded in `errors` but don't
 *   block the response.
 * - Results are sorted by best rate (highest estimatedOutput first).
 */
export async function getAllQuotes(
  params: QuoteParams
): Promise<AggregatedQuotes> {
  const providers: {
    name: Provider;
    fn: () => Promise<NormalizedQuote>;
  }[] = [
    { name: "relay", fn: () => getRelayQuote(params) },
    { name: "debridge", fn: () => getDebridgeQuote(params) },
  ];

  const results = await Promise.allSettled(
    providers.map(({ name, fn }) =>
      withTimeout(fn(), name).then(
        (quote) => ({ provider: name, quote }),
        (err) => {
          throw { provider: name, error: err };
        }
      )
    )
  );

  const quotes: NormalizedQuote[] = [];
  const errors: { provider: Provider; error: string }[] = [];

  for (const result of results) {
    if (result.status === "fulfilled") {
      quotes.push(result.value.quote);
    } else {
      const rejection = result.reason as {
        provider: Provider;
        error: Error;
      };
      errors.push({
        provider: rejection.provider,
        error: rejection.error?.message ?? "Unknown error",
      });
    }
  }

  // Sort by best rate — highest estimatedOutput first
  quotes.sort((a, b) => {
    const outA = BigInt(a.estimatedOutput || "0");
    const outB = BigInt(b.estimatedOutput || "0");
    if (outB > outA) return 1;
    if (outB < outA) return -1;
    return 0;
  });

  return { quotes, errors };
}

// Re-export individual providers for direct use
export { getRelayQuote } from "./relay";
export { getDebridgeQuote } from "./debridge";
