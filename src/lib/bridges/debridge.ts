import axios, { AxiosError } from "axios";
import type { QuoteParams, NormalizedQuote, QuoteStep } from "./index";
import { MAX_SLIPPAGE_BPS, QUOTE_EXPIRY_MS } from "../fees";

// ---------------------------------------------------------------------------
// deBridge DLN API
// ---------------------------------------------------------------------------

const DEBRIDGE_API = "https://dln.debridge.finance/v1.0";

// deBridge uses 7565164 for Solana (not the Relay ID)
const DEBRIDGE_CHAIN_IDS: Record<string, number> = {
  solana: 7565164,
  ethereum: 1,
  polygon: 137,
};

// deBridge expects the zero address for native tokens on EVM
const NATIVE_EVM = "0x0000000000000000000000000000000000000000";

/**
 * Map our internal token address to what deBridge expects.
 * For native SOL, deBridge uses the zero-byte Solana system program.
 */
function toDebridgeAddress(chain: string, mint: string): string {
  if (chain === "solana" && mint === "SOL") {
    return "So11111111111111111111111111111111111111112";
  }
  if (
    (chain === "ethereum" || chain === "polygon") &&
    (mint === "ETH" || mint === "POL" || mint === "MATIC")
  ) {
    return NATIVE_EVM;
  }
  return mint;
}

// ---------------------------------------------------------------------------
// Rate-limit / retry state
// ---------------------------------------------------------------------------

let lastRequestMs = 0;
const MIN_REQUEST_INTERVAL_MS = 200; // don't hammer the API

async function respectRateLimit(): Promise<void> {
  const elapsed = Date.now() - lastRequestMs;
  if (elapsed < MIN_REQUEST_INTERVAL_MS) {
    await new Promise((r) => setTimeout(r, MIN_REQUEST_INTERVAL_MS - elapsed));
  }
  lastRequestMs = Date.now();
}

/**
 * Fetch a bridge quote from the deBridge DLN protocol.
 *
 * GET https://dln.debridge.finance/v1.0/dln/order/create-tx
 *
 * deBridge combines quote + tx creation into a single endpoint.
 * The `estimation` block contains amounts and fees; the `tx` block
 * contains the executable transaction data for later phases.
 */
export async function getDebridgeQuote(
  params: QuoteParams
): Promise<NormalizedQuote> {
  const {
    sourceChain,
    destChain,
    sourceToken,
    destToken,
    amount,
    userWallet,
    destAddress,
    slippageBps,
    quoteOnly,
  } = params;

  const srcChainId = DEBRIDGE_CHAIN_IDS[sourceChain];
  const dstChainId = DEBRIDGE_CHAIN_IDS[destChain];

  if (srcChainId === undefined || dstChainId === undefined) {
    throw new Error(
      `deBridge: unsupported chain pair ${sourceChain} → ${destChain}`
    );
  }

  await respectRateLimit();

  let data: Record<string, unknown>;

  try {
    const response = await axios.get(`${DEBRIDGE_API}/dln/order/create-tx`, {
      params: {
        srcChainId,
        srcChainTokenIn: toDebridgeAddress(sourceChain, sourceToken),
        srcChainTokenInAmount: amount,
        dstChainId,
        dstChainTokenOut: toDebridgeAddress(destChain, destToken),
        dstChainTokenOutRecipient: destAddress,
        srcChainOrderAuthorityAddress: userWallet,
        dstChainOrderAuthorityAddress: destAddress,
        senderAddress: userWallet,
        dstChainTokenOutAmount: "auto",
        // Disable estimation in quote-only mode — placeholder wallet has no balance
        enableEstimate: !quoteOnly,
        slippage: (slippageBps ?? MAX_SLIPPAGE_BPS) / 100, // deBridge uses %
      },
      timeout: 5_000,
    });

    data = response.data;
  } catch (err) {
    if (err instanceof AxiosError) {
      const status = err.response?.status;

      // Rate limited — surface a clear message
      if (status === 429) {
        const retryAfter = err.response?.headers?.["retry-after"];
        throw new Error(
          `deBridge rate limited${retryAfter ? ` (retry after ${retryAfter}s)` : ""}`
        );
      }

      // 4xx client errors — bad request, unsupported pair, etc.
      if (status && status >= 400 && status < 500) {
        const msg =
          (err.response?.data as { errorMessage?: string })?.errorMessage ??
          err.message;
        throw new Error(`deBridge error (${status}): ${msg}`);
      }
    }
    throw err; // re-throw network / 5xx errors as-is
  }

  // --- Parse estimation block ---
  const estimation = data.estimation as Record<string, unknown> | undefined;

  // Output amount
  const dstTokenOut = estimation?.dstChainTokenOut as
    | { amount?: string; recommendedAmount?: string; approximateUsdValue?: number }
    | undefined;
  const estimatedOutput: string =
    dstTokenOut?.recommendedAmount ?? dstTokenOut?.amount ?? "0";

  // Fees — compute as input USD value minus output USD value.
  // NOTE: data.fixFee / data.protocolFee are in raw token units (lamports),
  // NOT in USD. Use the approximateUsdValue fields instead.
  const srcTokenIn = estimation?.srcChainTokenIn as
    | { approximateUsdValue?: number }
    | undefined;
  const srcUsdValue = srcTokenIn?.approximateUsdValue ?? 0;
  const dstUsdValue = dstTokenOut?.approximateUsdValue ?? 0;
  const bridgeFee = srcUsdValue > 0 && dstUsdValue > 0
    ? Math.max(srcUsdValue - dstUsdValue, 0)
    : (data.protocolFeeApproximateUsdValue as number) ?? 0;

  // --- Time estimate ---
  // deBridge DLN orders typically fill in 5–30 seconds on liquid pairs.
  // The API doesn't always return a time estimate, so default conservatively.
  const estimatedTime: number =
    (estimation?.estimatedFulfillmentDelay as number) ?? 30;

  // --- Build steps ---
  const steps: QuoteStep[] = [
    {
      type: "approval",
      description: "Approve token spend",
      chain: sourceChain,
    },
    {
      type: "deposit",
      description: "Create DLN order on Solana",
      chain: sourceChain,
    },
    {
      type: "bridge",
      description: "DLN solver fulfills order",
      chain: destChain,
    },
    {
      type: "claim",
      description: `Receive tokens on ${destChain}`,
      chain: destChain,
    },
  ];

  return {
    provider: "debridge",
    sourceAmount: amount,
    estimatedOutput,
    bridgeFee,
    estimatedTime,
    steps,
    rawQuote: data, // contains tx data for execution phase
    expiresAt: Date.now() + QUOTE_EXPIRY_MS,
  };
}
