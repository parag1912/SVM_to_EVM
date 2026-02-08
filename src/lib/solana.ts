import {
  Connection,
  Keypair,
  Transaction,
  clusterApiUrl,
} from "@solana/web3.js";
import bs58 from "bs58";

// ---------------------------------------------------------------------------
// Connection singleton
// ---------------------------------------------------------------------------

const RPC_URL =
  process.env.SOLANA_RPC_URL ||
  clusterApiUrl(
    (process.env.NEXT_PUBLIC_SOLANA_NETWORK as "mainnet-beta" | "devnet") ??
      "mainnet-beta"
  );

let connectionInstance: Connection | null = null;

export function getConnection(): Connection {
  if (!connectionInstance) {
    connectionInstance = new Connection(RPC_URL, {
      commitment: "confirmed",
      confirmTransactionInitialTimeout: 60_000,
    });
  }
  return connectionInstance;
}

// ---------------------------------------------------------------------------
// Sponsor keypair
// ---------------------------------------------------------------------------

let sponsorKeypairCache: Keypair | null = null;

export function getSponsorKeypair(): Keypair {
  if (sponsorKeypairCache) return sponsorKeypairCache;

  const key = process.env.SPONSOR_PRIVATE_KEY;
  if (!key) {
    throw new Error("SPONSOR_PRIVATE_KEY is not configured");
  }
  sponsorKeypairCache = Keypair.fromSecretKey(bs58.decode(key));
  return sponsorKeypairCache;
}

// ---------------------------------------------------------------------------
// Fee estimation
// ---------------------------------------------------------------------------

export interface TransactionFeeEstimate {
  baseFee: number; // lamports — the fixed 5 000 per‑signature fee
  priorityFee: number; // lamports — estimated priority (tip) fee
  totalFee: number; // lamports — baseFee + priorityFee
}

/**
 * Estimate the Solana transaction fee for a bridge swap.
 *
 * Uses recent prioritization fee samples so we choose a competitive tip.
 * Falls back to zero priority when the cluster returns nothing.
 *
 * For a precise estimate you can optionally pass a serialized transaction
 * to call `getFeeForMessage` — otherwise we use heuristics.
 */
export async function estimateTransactionFee(
  tx?: Transaction
): Promise<TransactionFeeEstimate> {
  const connection = getConnection();

  // --- base fee (Solana charges 5 000 lamports per signature) ---
  // A sponsored swap has 2 signatures (sponsor + user) in the common case.
  const signaturesExpected = tx ? Math.max(tx.signatures.length, 1) : 2;
  const baseFee = signaturesExpected * 5_000;

  // --- priority fee from recent samples ---
  const samples = await connection.getRecentPrioritizationFees();

  let priorityFee = 0;
  if (samples.length > 0) {
    // Take the 75th‑percentile to be competitive without overpaying
    const sorted = samples
      .map((s) => s.prioritizationFee)
      .sort((a, b) => a - b);
    const p75Index = Math.floor(sorted.length * 0.75);
    priorityFee = sorted[p75Index];
  }

  // --- optional: precise fee via getFeeForMessage ---
  if (tx && tx.recentBlockhash && tx.feePayer) {
    try {
      const msg = tx.compileMessage();
      const feeResult = await connection.getFeeForMessage(msg, "confirmed");
      if (feeResult.value !== null) {
        return {
          baseFee: feeResult.value,
          priorityFee: 0, // already included in getFeeForMessage
          totalFee: feeResult.value,
        };
      }
    } catch {
      // Fall through to heuristic estimate
    }
  }

  return {
    baseFee,
    priorityFee,
    totalFee: baseFee + priorityFee,
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const LAMPORTS_PER_SOL = 1_000_000_000;
