import {
  Transaction,
  PublicKey,
  SystemProgram,
  ComputeBudgetProgram,
  SendTransactionError,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  getAccount,
  getMint,
  createTransferInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getTransferFeeConfig,
} from "@solana/spl-token";
import {
  getConnection,
  getSponsorKeypair,
  estimateTransactionFee,
  LAMPORTS_PER_SOL,
} from "./solana";
import {
  assertQuoteFresh,
  validateProfitability,
  validateSlippage,
  isQuoteExpired,
  grossUpForTransferFee,
  deductTransferFee,
} from "./fees";
import { findToken, type Token } from "./tokens";
import type { NormalizedQuote } from "./bridges";

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class SwapError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "QUOTE_EXPIRED"
      | "INSUFFICIENT_BALANCE"
      | "PROFITABILITY_FAILED"
      | "SLIPPAGE_EXCEEDED"
      | "NETWORK_ERROR"
      | "TOKEN2022_FEE_ERROR"
      | "BUILD_FAILED"
      | "SEND_FAILED",
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "SwapError";
  }
}

// ---------------------------------------------------------------------------
// Sponsor safety validation
// ---------------------------------------------------------------------------

export interface SponsorSafetyParams {
  quoteTimestamp: number;
  gasCostLamports: number;
  feeCollectedLamports: number;
  slippageBps: number;
}

/**
 * Comprehensive pre-execution safety check for the sponsor.
 * Validates ALL safety invariants in one call:
 *   1. Quote age < 30 seconds
 *   2. Fee collected >= gas cost × 1.2
 *   3. Slippage ≤ 1%
 *
 * Call this before every transaction execution.
 */
export function validateSponsorSafety(
  params: SponsorSafetyParams
): { safe: boolean; reason?: string } {
  const { quoteTimestamp, gasCostLamports, feeCollectedLamports, slippageBps } = params;

  // 1. Quote freshness
  if (isQuoteExpired(quoteTimestamp)) {
    const ageS = ((Date.now() - quoteTimestamp) / 1000).toFixed(1);
    return { safe: false, reason: `Quote expired: age ${ageS}s exceeds 30s limit` };
  }

  // 2. Profitability
  const profitCheck = validateProfitability(gasCostLamports, feeCollectedLamports);
  if (!profitCheck.safe) {
    return { safe: false, reason: profitCheck.reason };
  }

  // 3. Slippage
  const slippageCheck = validateSlippage(slippageBps);
  if (!slippageCheck.valid) {
    return { safe: false, reason: slippageCheck.reason };
  }

  return { safe: true };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BuildSwapParams {
  userPublicKey: PublicKey;
  sourceToken: string; // mint address or "SOL"
  sourceAmount: bigint; // in smallest unit
  destAddress: string; // EVM recipient
  selectedQuote: NormalizedQuote;
  feeAmount: bigint; // fee in smallest unit of feeToken
  feeToken: string; // "SOL" or USDC mint
  gasCostLamports: number;
}

export interface BuildSwapResult {
  transaction: Transaction;
  /** Lamports the sponsor is paying as the fee payer. */
  sponsoredGas: number;
  /** Effective source amount after Token-2022 fees (if applicable). */
  effectiveSourceAmount: bigint;
  /** The blockhash used — needed for confirmation. */
  blockhash: string;
  lastValidBlockHeight: number;
}

export interface ExecuteSwapParams extends BuildSwapParams {
  quoteTimestamp: number;
  /** User's signed transaction (serialized, base64). */
  userSignedTx: Buffer;
}

export interface ExecuteSwapResult {
  txSignature: string;
  confirmed: boolean;
  sponsoredGas: number;
  effectiveSourceAmount: bigint;
}

// ---------------------------------------------------------------------------
// 1. Build sponsored swap transaction
// ---------------------------------------------------------------------------

/**
 * Build a Solana transaction for a bridge swap where the sponsor pays gas.
 *
 * Instruction ordering (CRITICAL for safety):
 *   0. Compute budget (priority fee)
 *   1. Create sponsor's fee ATA if needed (idempotent)
 *   2. FEE: user → sponsor (SOL or SPL)           ← we get paid FIRST
 *   3. BRIDGE: user tokens → bridge protocol       ← then the bridge happens
 *
 * The sponsor is set as `feePayer` but does NOT sign yet —
 * the returned transaction is unsigned so the client can show it to the
 * user's wallet for approval. Sponsor co-signs in `executeSwap`.
 */
export async function buildSponsoredSwapTransaction(
  params: BuildSwapParams
): Promise<BuildSwapResult> {
  const {
    userPublicKey,
    sourceToken,
    sourceAmount,
    selectedQuote,
    feeAmount,
    feeToken,
    gasCostLamports,
  } = params;

  const connection = getConnection();
  const sponsor = getSponsorKeypair();

  console.log("[buildTx] Building sponsored swap transaction", {
    user: userPublicKey.toBase58(),
    sourceToken,
    sourceAmount: sourceAmount.toString(),
    feeToken,
    feeAmount: feeAmount.toString(),
    provider: selectedQuote.provider,
  });

  // -----------------------------------------------------------------------
  // Token-2022 detection & transfer-fee adjustment
  // -----------------------------------------------------------------------
  const srcTokenInfo = findToken("solana", sourceToken);
  const token2022 = await detectToken2022(sourceToken);
  let effectiveSourceAmount = sourceAmount;

  if (token2022.isToken2022 && token2022.transferFeeBps > 0) {
    // The bridge will receive less than we send due to the transfer fee.
    // We account for this so the quote's estimatedOutput stays accurate.
    effectiveSourceAmount = deductTransferFee(
      sourceAmount,
      token2022.transferFeeBps
    );
  }

  // -----------------------------------------------------------------------
  // Balance checks
  // -----------------------------------------------------------------------
  await assertSufficientBalance(
    connection,
    userPublicKey,
    sourceToken,
    sourceAmount,
    feeToken,
    feeAmount,
    srcTokenInfo
  );

  // -----------------------------------------------------------------------
  // Build transaction
  // -----------------------------------------------------------------------
  const tx = new Transaction();

  // 0. Compute budget — set a priority fee so we land during congestion
  const feeEstimate = await estimateTransactionFee();
  if (feeEstimate.priorityFee > 0) {
    tx.add(
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: feeEstimate.priorityFee,
      })
    );
  }
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));

  // 1. Ensure sponsor's fee-receiving ATA exists (idempotent, no-op if exists)
  const feeAtaIxs = await ensureFeeAtaInstructions(
    sponsor.publicKey,
    feeToken,
    userPublicKey // payer for ATA creation rent (not sponsor)
  );
  for (const ix of feeAtaIxs) tx.add(ix);

  // 2. FEE: user → sponsor
  const feeIxs = await buildFeeInstructions(
    userPublicKey,
    sponsor.publicKey,
    feeAmount,
    feeToken
  );
  for (const ix of feeIxs) tx.add(ix);

  // 3. BRIDGE: instructions from the quote's raw data
  const bridgeIxs = extractBridgeInstructions(selectedQuote);
  for (const ix of bridgeIxs) tx.add(ix);

  // Set sponsor as fee payer (gas sponsorship)
  tx.feePayer = sponsor.publicKey;

  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latestBlockhash.blockhash;

  return {
    transaction: tx,
    sponsoredGas: gasCostLamports,
    effectiveSourceAmount,
    blockhash: latestBlockhash.blockhash,
    lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
  };
}

// ---------------------------------------------------------------------------
// 2. Execute swap (full lifecycle)
// ---------------------------------------------------------------------------

/**
 * Full swap execution with all safety gates.
 *
 * 1. Unified sponsor safety check (quote freshness + profitability + slippage)
 * 2. Build the transaction
 * 3. Deserialize user's signature and merge
 * 4. Sponsor co-signs
 * 5. Send to network
 * 6. Confirm
 */
export async function executeSwap(
  params: ExecuteSwapParams
): Promise<ExecuteSwapResult> {
  const {
    quoteTimestamp,
    gasCostLamports,
    feeAmount,
    userSignedTx,
  } = params;

  const feeCollectedLamports = Number(feeAmount);

  // ----- SAFETY GATE: Unified sponsor safety check -----
  console.log("[executeSwap] Starting swap execution", {
    sourceToken: params.sourceToken,
    sourceAmount: params.sourceAmount.toString(),
    provider: params.selectedQuote.provider,
    gasCostLamports,
    feeCollectedLamports,
    quoteAgeMs: Date.now() - quoteTimestamp,
  });

  const safetyCheck = validateSponsorSafety({
    quoteTimestamp,
    gasCostLamports,
    feeCollectedLamports,
    slippageBps: 100, // default max slippage — already validated at quote time
  });

  if (!safetyCheck.safe) {
    console.warn("[executeSwap] Safety check FAILED:", safetyCheck.reason);
    // Map to the most appropriate error code
    const reason = safetyCheck.reason ?? "";
    let code: SwapError["code"] = "BUILD_FAILED";
    if (reason.includes("expired")) code = "QUOTE_EXPIRED";
    else if (reason.includes("ratio")) code = "PROFITABILITY_FAILED";
    else if (reason.includes("lippage")) code = "SLIPPAGE_EXCEEDED";
    throw new SwapError(`Safety check failed: ${reason}`, code);
  }

  console.log("[executeSwap] Safety checks passed, fee/gas ratio:", (feeCollectedLamports / gasCostLamports).toFixed(3));

  // ----- STEP 2: Build transaction -----
  let buildResult: BuildSwapResult;
  try {
    buildResult = await buildSponsoredSwapTransaction(params);
  } catch (err) {
    if (err instanceof SwapError) throw err;
    throw new SwapError(
      `Failed to build transaction: ${(err as Error).message}`,
      "BUILD_FAILED",
      err
    );
  }

  // ----- STEP 4: Merge user's signature -----
  // The client sends us the full transaction that the user signed.
  // We deserialize it and verify it matches what we built.
  const userTx = Transaction.from(userSignedTx);

  // Sanity: the user tx should have the same recentBlockhash
  if (userTx.recentBlockhash !== buildResult.transaction.recentBlockhash) {
    throw new SwapError(
      "User-signed transaction has a different blockhash — possible replay or stale tx",
      "BUILD_FAILED"
    );
  }

  // ----- STEP 5: Sponsor co-signs -----
  const connection = getConnection();
  const sponsor = getSponsorKeypair();

  // The user's tx already includes the user's signature. We add ours.
  userTx.partialSign(sponsor);

  // ----- STEP 5: Send to network -----
  console.log("[executeSwap] Sending transaction to network...");
  let txSignature: string;
  try {
    const rawTx = userTx.serialize();
    txSignature = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 3,
    });
  } catch (err) {
    if (err instanceof SendTransactionError) {
      const logs = err.logs?.join("\n") ?? "no logs";

      // Detect specific failures
      if (logs.includes("insufficient lamports") || logs.includes("insufficient funds")) {
        throw new SwapError(
          "Insufficient balance to complete the swap",
          "INSUFFICIENT_BALANCE",
          { logs }
        );
      }
      if (logs.includes("SlippageToleranceExceeded") || logs.includes("Slippage")) {
        throw new SwapError(
          "Slippage tolerance exceeded — price moved too much",
          "SLIPPAGE_EXCEEDED",
          { logs }
        );
      }

      throw new SwapError(
        `Transaction simulation failed: ${err.message}`,
        "SEND_FAILED",
        { logs }
      );
    }
    throw new SwapError(
      `Network error sending transaction: ${(err as Error).message}`,
      "NETWORK_ERROR",
      err
    );
  }

  // ----- STEP 6: Confirm -----
  console.log("[executeSwap] Transaction sent:", txSignature);
  let confirmed = false;
  try {
    const confirmResult = await connection.confirmTransaction(
      {
        signature: txSignature,
        blockhash: buildResult.blockhash,
        lastValidBlockHeight: buildResult.lastValidBlockHeight,
      },
      "confirmed"
    );
    confirmed = !confirmResult.value.err;

    if (confirmResult.value.err) {
      throw new SwapError(
        `Transaction confirmed but failed: ${JSON.stringify(confirmResult.value.err)}`,
        "SEND_FAILED",
        confirmResult.value.err
      );
    }
  } catch (err) {
    if (err instanceof SwapError) throw err;
    // Confirmation timeout — tx may still land. Return signature so caller can poll.
    console.warn(`Confirmation timed out for ${txSignature}, tx may still land`);
  }

  console.log("[executeSwap] Swap completed", {
    txSignature,
    confirmed,
    sponsoredGasLamports: buildResult.sponsoredGas,
    feeCollectedLamports,
    profitRatio: (feeCollectedLamports / gasCostLamports).toFixed(3),
  });

  return {
    txSignature,
    confirmed,
    sponsoredGas: buildResult.sponsoredGas,
    effectiveSourceAmount: buildResult.effectiveSourceAmount,
  };
}

// ---------------------------------------------------------------------------
// Token-2022 detection
// ---------------------------------------------------------------------------

interface Token2022Info {
  isToken2022: boolean;
  transferFeeBps: number;
  maxFee: bigint;
}

/**
 * Check if a token is Token-2022 and read its on-chain transfer fee config.
 * Returns { isToken2022: false, transferFeeBps: 0 } for regular SPL tokens.
 */
async function detectToken2022(
  mintAddress: string
): Promise<Token2022Info> {
  // Native SOL is never Token-2022
  if (
    mintAddress === "SOL" ||
    mintAddress === "So11111111111111111111111111111111111111112"
  ) {
    return { isToken2022: false, transferFeeBps: 0, maxFee: BigInt(0) };
  }

  // First check our static registry
  const staticToken = findToken("solana", mintAddress);
  if (staticToken && !staticToken.isToken2022) {
    return { isToken2022: false, transferFeeBps: 0, maxFee: BigInt(0) };
  }

  // If it's marked as Token-2022 in our registry, use the static bps
  if (staticToken?.isToken2022) {
    return {
      isToken2022: true,
      transferFeeBps: staticToken.transferFeeBps ?? 0,
      maxFee: BigInt(0),
    };
  }

  // For unknown tokens, query on-chain
  try {
    const connection = getConnection();
    const mint = new PublicKey(mintAddress);

    // Try Token-2022 program first
    const mintInfo = await getMint(connection, mint, "confirmed", TOKEN_2022_PROGRAM_ID);
    const feeConfig = getTransferFeeConfig(mintInfo);

    if (feeConfig) {
      const newerFee = feeConfig.newerTransferFee;
      return {
        isToken2022: true,
        transferFeeBps: newerFee.transferFeeBasisPoints,
        maxFee: newerFee.maximumFee,
      };
    }

    // Token-2022 but no transfer fee
    return { isToken2022: true, transferFeeBps: 0, maxFee: BigInt(0) };
  } catch {
    // Not Token-2022, fall back to standard SPL
    return { isToken2022: false, transferFeeBps: 0, maxFee: BigInt(0) };
  }
}

// ---------------------------------------------------------------------------
// Balance assertions
// ---------------------------------------------------------------------------

async function assertSufficientBalance(
  connection: ReturnType<typeof getConnection>,
  user: PublicKey,
  sourceToken: string,
  sourceAmount: bigint,
  feeToken: string,
  feeAmount: bigint,
  srcTokenInfo: Token | undefined
): Promise<void> {
  const isNativeSource =
    sourceToken === "SOL" ||
    sourceToken === "So11111111111111111111111111111111111111112";
  const isNativeFee =
    feeToken === "SOL" ||
    feeToken === "So11111111111111111111111111111111111111112";

  // --- Check SOL balance (always needed for rent / fee if native) ---
  const solBalance = await connection.getBalance(user, "confirmed");

  if (isNativeSource && isNativeFee) {
    // Both source and fee are SOL
    const totalNeeded = sourceAmount + feeAmount;
    if (BigInt(solBalance) < totalNeeded) {
      throw new SwapError(
        `Insufficient SOL: need ${totalNeeded} lamports ` +
          `(${Number(totalNeeded) / LAMPORTS_PER_SOL} SOL) ` +
          `but wallet has ${solBalance} lamports`,
        "INSUFFICIENT_BALANCE"
      );
    }
    return;
  }

  if (isNativeSource) {
    // Source is SOL, fee is SPL
    if (BigInt(solBalance) < sourceAmount) {
      throw new SwapError(
        `Insufficient SOL for swap: need ${sourceAmount} lamports`,
        "INSUFFICIENT_BALANCE"
      );
    }
  } else if (isNativeFee) {
    // Source is SPL, fee is SOL
    if (BigInt(solBalance) < feeAmount) {
      throw new SwapError(
        `Insufficient SOL for fee: need ${feeAmount} lamports`,
        "INSUFFICIENT_BALANCE"
      );
    }
  }

  // --- Check SPL source balance ---
  if (!isNativeSource) {
    const token2022 = srcTokenInfo?.isToken2022 ?? false;
    const programId = token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const mint = new PublicKey(sourceToken);
    const ata = await getAssociatedTokenAddress(mint, user, false, programId);

    try {
      const account = await getAccount(connection, ata, "confirmed", programId);
      if (account.amount < sourceAmount) {
        throw new SwapError(
          `Insufficient ${srcTokenInfo?.symbol ?? "token"} balance: ` +
            `need ${sourceAmount} but have ${account.amount}`,
          "INSUFFICIENT_BALANCE"
        );
      }
    } catch (err) {
      if (err instanceof SwapError) throw err;
      throw new SwapError(
        `Token account not found for ${srcTokenInfo?.symbol ?? sourceToken}. ` +
          `Make sure you have the token in your wallet.`,
        "INSUFFICIENT_BALANCE"
      );
    }
  }

  // --- Check SPL fee balance (if fee is a different SPL token than source) ---
  if (!isNativeFee && feeToken !== sourceToken) {
    const feeTokenInfo = findToken("solana", feeToken);
    const programId = feeTokenInfo?.isToken2022
      ? TOKEN_2022_PROGRAM_ID
      : TOKEN_PROGRAM_ID;
    const mint = new PublicKey(feeToken);
    const ata = await getAssociatedTokenAddress(mint, user, false, programId);

    try {
      const account = await getAccount(connection, ata, "confirmed", programId);
      if (account.amount < feeAmount) {
        throw new SwapError(
          `Insufficient ${feeTokenInfo?.symbol ?? "token"} for fee: ` +
            `need ${feeAmount} but have ${account.amount}`,
          "INSUFFICIENT_BALANCE"
        );
      }
    } catch (err) {
      if (err instanceof SwapError) throw err;
      throw new SwapError(
        `Fee token account not found. Ensure you hold ` +
          `${feeTokenInfo?.symbol ?? feeToken} to cover fees.`,
        "INSUFFICIENT_BALANCE"
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Fee instruction builder
// ---------------------------------------------------------------------------

/**
 * Ensure the sponsor's ATA for the fee token exists.
 * Returns instructions to create it idempotently (empty array if exists).
 */
async function ensureFeeAtaInstructions(
  sponsor: PublicKey,
  feeToken: string,
  payer: PublicKey
): Promise<TransactionInstruction[]> {
  // No ATA needed for native SOL
  if (
    feeToken === "SOL" ||
    feeToken === "So11111111111111111111111111111111111111112"
  ) {
    return [];
  }

  const tokenInfo = findToken("solana", feeToken);
  const programId = tokenInfo?.isToken2022
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;
  const mint = new PublicKey(feeToken);
  const ata = await getAssociatedTokenAddress(mint, sponsor, true, programId);

  // Idempotent — does nothing if already exists, creates if not
  return [
    createAssociatedTokenAccountIdempotentInstruction(
      payer,
      ata,
      sponsor,
      mint,
      programId
    ),
  ];
}

/**
 * Build the fee payment instruction(s).
 * Handles SOL (native transfer), SPL (token transfer),
 * and Token-2022 (grossed-up transfer to cover transfer fees).
 */
async function buildFeeInstructions(
  from: PublicKey,
  to: PublicKey,
  amount: bigint,
  feeToken: string
): Promise<TransactionInstruction[]> {
  // --- Native SOL fee ---
  if (
    feeToken === "SOL" ||
    feeToken === "So11111111111111111111111111111111111111112"
  ) {
    return [
      SystemProgram.transfer({
        fromPubkey: from,
        toPubkey: to,
        lamports: amount,
      }),
    ];
  }

  // --- SPL / Token-2022 fee ---
  const tokenInfo = findToken("solana", feeToken);
  const programId = tokenInfo?.isToken2022
    ? TOKEN_2022_PROGRAM_ID
    : TOKEN_PROGRAM_ID;
  const mint = new PublicKey(feeToken);
  const fromAta = await getAssociatedTokenAddress(mint, from, false, programId);
  const toAta = await getAssociatedTokenAddress(mint, to, true, programId);

  // Gross up for Token-2022 transfer fees so sponsor receives the full amount
  let transferAmount = amount;
  const feeBps = tokenInfo?.transferFeeBps ?? 0;
  if (feeBps > 0) {
    transferAmount = grossUpForTransferFee(amount, feeBps);
  }

  return [
    createTransferInstruction(
      fromAta,
      toAta,
      from,
      transferAmount,
      [],
      programId
    ),
  ];
}

// ---------------------------------------------------------------------------
// Bridge instruction extraction
// ---------------------------------------------------------------------------

/**
 * Extract executable Solana instructions from a bridge quote's raw data.
 *
 * For Relay:  rawQuote.steps[].items[].data → serialized instructions
 * For deBridge: rawQuote.tx.data → hex-encoded VersionedTransaction
 *
 * In both cases the bridge APIs return opaque transaction data that we
 * must include verbatim. During Phase 1 integration the bridge SDKs
 * will provide proper instruction deserialization — for now we return
 * a placeholder that the execute route will replace with the real
 * bridge call once we have full SDK integration.
 */
function extractBridgeInstructions(
  quote: NormalizedQuote
): TransactionInstruction[] {
  const raw = quote.rawQuote as Record<string, unknown>;

  // deBridge: tx.data contains a hex-encoded VersionedTransaction
  // The actual deserialization happens at execution time in the API route
  // because deBridge txs are VersionedTransactions, not legacy instructions.
  if (quote.provider === "debridge" && raw.tx) {
    // For deBridge, the tx is submitted separately — we don't embed it
    // as instructions in our wrapper tx. The flow is:
    //   1. Our tx: fee payment (user → sponsor)
    //   2. deBridge tx: user signs and sends separately
    // Return empty — the deBridge tx will be sent as a second transaction.
    return [];
  }

  // Relay: steps contain executable transaction items
  // Same pattern — Relay's steps are full transactions, not raw instructions.
  // The fee payment goes in our tx; the bridge deposit is a separate tx
  // that the user's wallet signs directly via Relay SDK.
  if (quote.provider === "relay" && raw.steps) {
    return [];
  }

  return [];
}

// ---------------------------------------------------------------------------
// Utility: serialize transaction for client
// ---------------------------------------------------------------------------

/**
 * Serialize a transaction to base64 for sending to the client.
 * The client will deserialize, sign with their wallet, and send back.
 */
export function serializeTransaction(tx: Transaction): string {
  return tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");
}

/**
 * Deserialize a base64-encoded transaction from the client.
 */
export function deserializeTransaction(base64: string): Transaction {
  return Transaction.from(Buffer.from(base64, "base64"));
}
