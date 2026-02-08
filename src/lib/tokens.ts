// ---------------------------------------------------------------------------
// Token types
// ---------------------------------------------------------------------------

export interface Token {
  symbol: string;
  name: string;
  mint: string; // Solana mint address or EVM contract address
  decimals: number;
  chain: Chain;
  coingeckoId?: string; // for price lookups
  isToken2022?: boolean;
  transferFeeBps?: number; // Token-2022 transfer fee in basis points
}

export type Chain = "solana" | "ethereum" | "polygon";

// ---------------------------------------------------------------------------
// Chain IDs (used by bridge APIs)
// ---------------------------------------------------------------------------

export const CHAIN_IDS: Record<string, number> = {
  ethereum: 1,
  polygon: 137,
  solana: 792703809, // deBridge Solana chain ID
};

// ---------------------------------------------------------------------------
// Solana tokens
// ---------------------------------------------------------------------------

export const SOLANA_TOKENS: Token[] = [
  {
    symbol: "SOL",
    name: "Solana",
    mint: "So11111111111111111111111111111111111111112",
    decimals: 9,
    chain: "solana",
    coingeckoId: "solana",
  },
  {
    symbol: "USDC",
    name: "USD Coin",
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    decimals: 6,
    chain: "solana",
    coingeckoId: "usd-coin",
  },
  {
    symbol: "USDT",
    name: "Tether USD",
    mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    decimals: 6,
    chain: "solana",
    coingeckoId: "tether",
  },
];

// ---------------------------------------------------------------------------
// Ethereum tokens
// ---------------------------------------------------------------------------

export const ETHEREUM_TOKENS: Token[] = [
  {
    symbol: "ETH",
    name: "Ethereum",
    mint: "0x0000000000000000000000000000000000000000",
    decimals: 18,
    chain: "ethereum",
    coingeckoId: "ethereum",
  },
  {
    symbol: "WETH",
    name: "Wrapped Ether",
    mint: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    decimals: 18,
    chain: "ethereum",
    coingeckoId: "ethereum",
  },
  {
    symbol: "USDC",
    name: "USD Coin",
    mint: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    decimals: 6,
    chain: "ethereum",
    coingeckoId: "usd-coin",
  },
  {
    symbol: "USDT",
    name: "Tether USD",
    mint: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimals: 6,
    chain: "ethereum",
    coingeckoId: "tether",
  },
];

// ---------------------------------------------------------------------------
// Polygon tokens
// ---------------------------------------------------------------------------

export const POLYGON_TOKENS: Token[] = [
  {
    symbol: "POL",
    name: "Polygon",
    mint: "0x0000000000000000000000000000000000001010",
    decimals: 18,
    chain: "polygon",
    coingeckoId: "matic-network",
  },
  {
    symbol: "WMATIC",
    name: "Wrapped MATIC",
    mint: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    decimals: 18,
    chain: "polygon",
    coingeckoId: "matic-network",
  },
  {
    symbol: "USDC",
    name: "USD Coin",
    mint: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
    decimals: 6,
    chain: "polygon",
    coingeckoId: "usd-coin",
  },
  {
    symbol: "USDT",
    name: "Tether USD",
    mint: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    decimals: 6,
    chain: "polygon",
    coingeckoId: "tether",
  },
];

// ---------------------------------------------------------------------------
// Aggregate helpers
// ---------------------------------------------------------------------------

export const ALL_TOKENS: Token[] = [
  ...SOLANA_TOKENS,
  ...ETHEREUM_TOKENS,
  ...POLYGON_TOKENS,
];

export function getTokensByChain(chain: Chain): Token[] {
  return ALL_TOKENS.filter((t) => t.chain === chain);
}

export function findToken(
  chain: string,
  symbolOrMint: string
): Token | undefined {
  return ALL_TOKENS.find(
    (t) =>
      t.chain === chain &&
      (t.symbol === symbolOrMint ||
        t.mint.toLowerCase() === symbolOrMint.toLowerCase())
  );
}

// ---------------------------------------------------------------------------
// Cross-chain token mapping
// ---------------------------------------------------------------------------

/**
 * Maps a (chain, symbol) pair to the equivalent token on another chain.
 * e.g. ("solana", "USDC") → Ethereum USDC, Polygon USDC
 */

interface CrossChainPair {
  solana: string; // mint
  ethereum?: string; // address
  polygon?: string; // address
}

const CROSS_CHAIN_MAP: CrossChainPair[] = [
  {
    solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    ethereum: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    polygon: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  },
  {
    solana: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
    ethereum: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    polygon: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
  },
  {
    solana: "So11111111111111111111111111111111111111112", // SOL → ETH/POL native
    ethereum: "0x0000000000000000000000000000000000000000",
    polygon: "0x0000000000000000000000000000000000001010",
  },
];

/**
 * Find the matching token on a destination chain given a source token mint.
 * Returns undefined if no mapping exists.
 */
export function findCrossChainToken(
  sourceMint: string,
  destChain: Chain
): Token | undefined {
  const pair = CROSS_CHAIN_MAP.find(
    (p) =>
      p.solana.toLowerCase() === sourceMint.toLowerCase() ||
      p.ethereum?.toLowerCase() === sourceMint.toLowerCase() ||
      p.polygon?.toLowerCase() === sourceMint.toLowerCase()
  );

  if (!pair) return undefined;

  const destMint = pair[destChain];
  if (!destMint) return undefined;

  return ALL_TOKENS.find(
    (t) =>
      t.chain === destChain &&
      t.mint.toLowerCase() === destMint.toLowerCase()
  );
}
