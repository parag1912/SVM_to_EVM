import axios from "axios";

// ---------------------------------------------------------------------------
// SOL price with caching
// ---------------------------------------------------------------------------

let cachedPrice: { usd: number; fetchedAt: number } | null = null;
const CACHE_TTL_MS = 30_000; // 30 seconds — same as quote expiry

/**
 * Fetch the current SOL price in USD.
 *
 * Uses CoinGecko's free API with a 30-second cache to avoid rate limits.
 * Falls back to a conservative hardcoded price if the API is unreachable
 * so quotes never fail silently with a $0 price.
 */
export async function getSolPrice(): Promise<number> {
  // Return cached value if fresh
  if (cachedPrice && Date.now() - cachedPrice.fetchedAt < CACHE_TTL_MS) {
    return cachedPrice.usd;
  }

  try {
    const response = await axios.get(
      "https://api.coingecko.com/api/v3/simple/price",
      {
        params: { ids: "solana", vs_currencies: "usd" },
        timeout: 3_000,
      }
    );

    const price = response.data?.solana?.usd;
    if (typeof price === "number" && price > 0) {
      cachedPrice = { usd: price, fetchedAt: Date.now() };
      return price;
    }
  } catch {
    // CoinGecko down or rate-limited — fall through to fallback
  }

  // Fallback: use cached price if we have one (even if stale)
  if (cachedPrice) {
    return cachedPrice.usd;
  }

  // Last resort: hardcoded conservative estimate
  // This ensures we OVERESTIMATE fees (safer for profitability)
  return 150;
}
