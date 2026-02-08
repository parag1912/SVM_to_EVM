import axios from "axios";
import type { QuoteParams, NormalizedQuote, QuoteStep } from "./index";
import { MAX_SLIPPAGE_BPS, QUOTE_EXPIRY_MS } from "../fees";

// ---------------------------------------------------------------------------
// Relay API
// ---------------------------------------------------------------------------

const RELAY_API = "https://api.relay.link";

// Relay uses its own chain ID for Solana
const RELAY_CHAIN_IDS: Record<string, number> = {
  solana: 792703809,
  ethereum: 1,
  polygon: 137,
};

// Relay expects the native SOL address in this format
const RELAY_SOL_NATIVE = "11111111111111111111111111111111";

/**
 * Map our internal mint to the address Relay expects.
 * Relay uses a 32-byte all-ones address for native SOL instead of the
 * wSOL mint the rest of our codebase uses.
 */
function toRelayAddress(chain: string, mint: string): string {
  if (
    chain === "solana" &&
    (mint === "So11111111111111111111111111111111111111112" || mint === "SOL")
  ) {
    return RELAY_SOL_NATIVE;
  }
  return mint;
}

/**
 * Fetch a bridge quote from the Relay protocol.
 *
 * POST https://api.relay.link/quote
 *
 * Supports SPL tokens (including Token-2022) — Relay routes through
 * Jupiter on the Solana side and handles token programs transparently.
 */
export async function getRelayQuote(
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
  } = params;

  const originChainId = RELAY_CHAIN_IDS[sourceChain];
  const destinationChainId = RELAY_CHAIN_IDS[destChain];

  if (originChainId === undefined || destinationChainId === undefined) {
    throw new Error(`Relay: unsupported chain pair ${sourceChain} → ${destChain}`);
  }

  const response = await axios.post(
    `${RELAY_API}/quote`,
    {
      user: userWallet,
      originChainId,
      destinationChainId,
      originCurrency: toRelayAddress(sourceChain, sourceToken),
      destinationCurrency: toRelayAddress(destChain, destToken).toLowerCase(),
      amount,
      recipient: destAddress.toLowerCase(),
      tradeType: "EXACT_INPUT",
      slippageTolerance: String(slippageBps ?? MAX_SLIPPAGE_BPS),
    },
    {
      headers: { "Content-Type": "application/json" },
      timeout: 5_000,
    }
  );

  const data = response.data;

  // --- Parse output amount ---
  const estimatedOutput: string =
    data.details?.currencyOut?.amount ??
    data.details?.currencyOut?.amountFormatted ??
    "0";

  // --- Parse fees ---
  const relayerGasUsd = parseFloat(data.fees?.relayerGas?.amountUsd ?? "0");
  const relayerServiceUsd = parseFloat(data.fees?.relayerService?.amountUsd ?? "0");
  const bridgeFee = relayerGasUsd + Math.max(relayerServiceUsd, 0);

  // --- Parse time estimate ---
  const estimatedTime: number = data.details?.timeEstimate ?? 60;

  // --- Parse steps ---
  const steps: QuoteStep[] = [];
  const rawSteps = data.steps;
  if (Array.isArray(rawSteps)) {
    for (const step of rawSteps) {
      const id: string = step.id ?? "unknown";
      let type: QuoteStep["type"] = "bridge";
      if (id === "approve") type = "approval";
      else if (id === "deposit" || id === "send") type = "deposit";
      else if (id === "swap") type = "swap";

      steps.push({
        type,
        description: step.action ?? id,
        chain: id === "deposit" || id === "send" ? sourceChain : destChain,
      });
    }
  }

  // Default steps if the API didn't return any
  if (steps.length === 0) {
    steps.push(
      { type: "deposit", description: "Deposit on Solana", chain: sourceChain },
      { type: "bridge", description: "Bridge via Relay", chain: destChain },
      { type: "claim", description: "Receive on destination", chain: destChain }
    );
  }

  return {
    provider: "relay",
    sourceAmount: amount,
    estimatedOutput,
    bridgeFee,
    estimatedTime,
    steps,
    rawQuote: data,
    expiresAt: Date.now() + QUOTE_EXPIRY_MS,
  };
}
