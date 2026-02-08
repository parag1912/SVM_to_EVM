"use client";

import { FC, useState, useEffect, useCallback, useRef } from "react";
import { useWallet, useConnection } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PublicKey, Transaction, SystemProgram } from "@solana/web3.js";
import axios from "axios";

// ---------------------------------------------------------------------------
// Types — mirror the API response shapes
// ---------------------------------------------------------------------------

type Chain = "solana" | "ethereum" | "polygon";

interface TokenOption {
  symbol: string;
  name: string;
  chain: Chain;
  decimals: number;
  mint?: string;
}

const SOURCE_TOKENS: TokenOption[] = [
  { symbol: "SOL", name: "Solana", chain: "solana", decimals: 9, mint: "So11111111111111111111111111111111111111112" },
  { symbol: "USDC", name: "USD Coin", chain: "solana", decimals: 6, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { symbol: "USDT", name: "Tether USD", chain: "solana", decimals: 6, mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
];

const DEST_CHAINS: { value: Chain; label: string }[] = [
  { value: "ethereum", label: "Ethereum" },
  { value: "polygon", label: "Polygon" },
];

const DEST_TOKENS: Record<Chain, TokenOption[]> = {
  solana: [],
  ethereum: [
    { symbol: "USDC", name: "USD Coin", chain: "ethereum", decimals: 6 },
    { symbol: "USDT", name: "Tether USD", chain: "ethereum", decimals: 6 },
    { symbol: "ETH", name: "Ethereum", chain: "ethereum", decimals: 18 },
  ],
  polygon: [
    { symbol: "USDC", name: "USD Coin", chain: "polygon", decimals: 6 },
    { symbol: "USDT", name: "Tether USD", chain: "polygon", decimals: 6 },
    { symbol: "POL", name: "Polygon", chain: "polygon", decimals: 18 },
  ],
};

interface QuoteFee {
  bridgeFee: string;
  sponsorFee: string;
  volatilityBuffer: string;
  totalFeeUsd: string;
  totalInToken: string;
  feeToken: string;
}

interface QuoteItem {
  provider: string;
  sourceAmount: string;
  estimatedOutput: string;
  bridgeFee: number;
  estimatedTime: number;
  steps: { type: string; description: string; chain: string }[];
  expiresAt: number;
  fee: QuoteFee;
  rawQuote: unknown;
}

interface QuoteResponse {
  quotes: QuoteItem[];
  gasCost: { lamports: number; usd: string };
  solPrice: number;
  quoteTimestamp: number;
  providerErrors?: { provider: string; error: string }[];
}

interface ExecuteResult {
  swapId: string;
  txSignature: string;
  confirmed: boolean;
  sponsoredGas: number;
  status: string;
}

type Status =
  | "idle"
  | "quoting"
  | "quoted"
  | "signing"
  | "executing"
  | "confirming"
  | "success"
  | "failed";

type ErrorKind =
  | "balance"
  | "signature"
  | "network"
  | "expired"
  | "slippage"
  | "generic";

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface SwapInterfaceProps {
  onSwapComplete?: () => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;
const QUOTE_TTL_SEC = 30;
const MAX_SLIPPAGE_BPS = 100; // 1% hard cap
const POLL_INTERVAL_MS = 2_000;
const MAX_POLL_ATTEMPTS = 30; // 60 seconds max polling

function formatTime(seconds: number): string {
  if (seconds < 60) return `~${seconds}s`;
  return `~${Math.ceil(seconds / 60)} min`;
}

function formatOutputAmount(raw: string, decimals: number): string {
  const num = Number(raw) / Math.pow(10, decimals);
  if (num >= 1) return num.toFixed(4);
  return num.toFixed(6);
}

function shortenSig(sig: string): string {
  return sig.slice(0, 8) + "..." + sig.slice(-8);
}

function classifyError(err: unknown): { message: string; kind: ErrorKind } {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data;
    const msg = data?.error || err.message;
    const code: string = data?.code || "";

    if (code === "INSUFFICIENT_BALANCE" || msg?.toLowerCase().includes("insufficient"))
      return { message: msg, kind: "balance" };
    if (code === "QUOTE_EXPIRED" || msg?.toLowerCase().includes("expired"))
      return { message: "Quote expired. Please fetch a new quote.", kind: "expired" };
    if (code === "SLIPPAGE_EXCEEDED" || msg?.toLowerCase().includes("slippage"))
      return { message: "Price moved too much. Try again with higher slippage or a new quote.", kind: "slippage" };
    if (code === "NETWORK_ERROR" || code === "SEND_FAILED" || !err.response)
      return { message: msg || "Network error. Please check your connection.", kind: "network" };

    return { message: msg || "Swap execution failed", kind: "generic" };
  }

  const message = (err as Error)?.message || "Unexpected error";

  if (message.includes("User rejected") || message.includes("user rejected") || message.includes("Rejected"))
    return { message: "Transaction was rejected in your wallet.", kind: "signature" };

  if (message.includes("Network") || message.includes("fetch"))
    return { message: "Network error. Please check your connection.", kind: "network" };

  return { message, kind: "generic" };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const SwapInterface: FC<SwapInterfaceProps> = ({ onSwapComplete }) => {
  const { publicKey, connected, signTransaction } = useWallet();
  const { connection } = useConnection();

  // --- Form state ---
  const [sourceToken, setSourceToken] = useState("SOL");
  const [destChain, setDestChain] = useState<Chain>("ethereum");
  const [destToken, setDestToken] = useState("USDC");
  const [amount, setAmount] = useState("");
  const [destAddress, setDestAddress] = useState("");
  const [slippageBps, setSlippageBps] = useState(50);
  const [showSlippage, setShowSlippage] = useState(false);

  // --- Balance ---
  const [solBalance, setSolBalance] = useState<number | null>(null);
  const [tokenBalance, setTokenBalance] = useState<number | null>(null);

  // --- Quote & execution ---
  const [quoteData, setQuoteData] = useState<QuoteResponse | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<ErrorKind>("generic");
  const [txResult, setTxResult] = useState<ExecuteResult | null>(null);

  // --- Quote countdown ---
  const [countdown, setCountdown] = useState(QUOTE_TTL_SEC);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // --- Guards ---
  const executingRef = useRef(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // -----------------------------------------------------------------------
  // Fetch balances
  // -----------------------------------------------------------------------

  const fetchBalances = useCallback(async () => {
    if (!publicKey || !connection) return;

    try {
      const sol = await connection.getBalance(publicKey, "confirmed");
      setSolBalance(sol / LAMPORTS_PER_SOL);
    } catch {
      setSolBalance(null);
    }

    const srcToken = SOURCE_TOKENS.find((t) => t.symbol === sourceToken);
    if (sourceToken !== "SOL" && srcToken?.mint) {
      try {
        const tokenAccounts =
          await connection.getParsedTokenAccountsByOwner(publicKey, {
            mint: new PublicKey(srcToken.mint),
          });
        const acct = tokenAccounts.value[0];
        setTokenBalance(
          acct
            ? acct.account.data.parsed.info.tokenAmount.uiAmount ?? 0
            : 0
        );
      } catch {
        setTokenBalance(0);
      }
    } else {
      setTokenBalance(null);
    }
  }, [publicKey, connection, sourceToken]);

  useEffect(() => {
    fetchBalances();
  }, [fetchBalances]);

  // -----------------------------------------------------------------------
  // Cleanup polling on unmount
  // -----------------------------------------------------------------------

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  // -----------------------------------------------------------------------
  // Quote countdown timer
  // -----------------------------------------------------------------------

  useEffect(() => {
    if (status === "quoted" && quoteData) {
      setCountdown(QUOTE_TTL_SEC);
      timerRef.current = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            if (timerRef.current) clearInterval(timerRef.current);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [status, quoteData]);

  // Reset dest token when chain changes
  useEffect(() => {
    const tokens = DEST_TOKENS[destChain];
    if (tokens.length > 0 && !tokens.find((t) => t.symbol === destToken)) {
      setDestToken(tokens[0].symbol);
    }
  }, [destChain, destToken]);

  // -----------------------------------------------------------------------
  // Poll for confirmation
  // -----------------------------------------------------------------------

  const pollConfirmation = useCallback(
    (txSig: string) => {
      let attempts = 0;

      pollRef.current = setInterval(async () => {
        attempts++;
        if (attempts > MAX_POLL_ATTEMPTS) {
          if (pollRef.current) clearInterval(pollRef.current);
          // Leave status as "confirming" — user can see the tx link
          return;
        }

        try {
          const res = await connection.getSignatureStatus(txSig, {
            searchTransactionHistory: false,
          });
          const confirmation = res.value?.confirmationStatus;

          if (confirmation === "confirmed" || confirmation === "finalized") {
            if (pollRef.current) clearInterval(pollRef.current);
            setTxResult((prev) =>
              prev ? { ...prev, confirmed: true, status: "confirmed" } : prev
            );
            setStatus("success");
            fetchBalances();
            onSwapComplete?.();
          } else if (res.value?.err) {
            if (pollRef.current) clearInterval(pollRef.current);
            setError("Transaction failed on-chain. Check Solscan for details.");
            setErrorKind("generic");
            setStatus("failed");
          }
        } catch {
          // RPC hiccup — keep polling
        }
      }, POLL_INTERVAL_MS);
    },
    [connection, fetchBalances, onSwapComplete]
  );

  // -----------------------------------------------------------------------
  // Balance validation
  // -----------------------------------------------------------------------

  const availableBalance =
    sourceToken === "SOL" ? solBalance : tokenBalance;
  const amountNum = parseFloat(amount) || 0;
  const insufficientBalance =
    availableBalance !== null && amountNum > 0 && amountNum > availableBalance;

  // For SOL, also check if we have enough for fees (keep 0.01 SOL for rent)
  const solReserve = 0.01;
  const solInsufficientForFees =
    sourceToken === "SOL" &&
    solBalance !== null &&
    amountNum > 0 &&
    amountNum > solBalance - solReserve;

  // -----------------------------------------------------------------------
  // Slippage validation
  // -----------------------------------------------------------------------

  const slippageWarning = slippageBps > MAX_SLIPPAGE_BPS;

  // -----------------------------------------------------------------------
  // Fetch quotes
  // -----------------------------------------------------------------------

  const fetchQuote = useCallback(async () => {
    if (!amount || !destAddress) {
      setError("Fill in amount and destination address.");
      setErrorKind("generic");
      return;
    }

    if (!/^0x[a-fA-F0-9]{40}$/.test(destAddress)) {
      setError("Invalid EVM destination address.");
      setErrorKind("generic");
      return;
    }

    if (connected && insufficientBalance) {
      setError(
        `Insufficient ${sourceToken} balance. You have ${availableBalance?.toFixed(4)} but entered ${amountNum}.`
      );
      setErrorKind("balance");
      return;
    }

    if (slippageWarning) {
      setError(`Slippage ${(slippageBps / 100).toFixed(1)}% exceeds maximum 1%. Lower it before quoting.`);
      setErrorKind("slippage");
      return;
    }

    setStatus("quoting");
    setError("");
    setQuoteData(null);
    setTxResult(null);
    setSelectedIdx(0);

    try {
      const res = await axios.post<QuoteResponse>("/api/quote", {
        sourceToken,
        sourceAmount: amount,
        destChain,
        destToken,
        userWallet: publicKey?.toBase58() || "",
        destAddress,
        slippageBps,
      });
      setQuoteData(res.data);
      setStatus("quoted");
    } catch (err) {
      const classified = classifyError(err);
      setError(classified.message);
      setErrorKind(classified.kind);
      setStatus("idle");
    }
  }, [
    connected,
    publicKey,
    amount,
    destAddress,
    sourceToken,
    destChain,
    destToken,
    slippageBps,
    insufficientBalance,
    slippageWarning,
    availableBalance,
    amountNum,
  ]);

  // -----------------------------------------------------------------------
  // Execute swap
  // -----------------------------------------------------------------------

  const executeSwap = useCallback(async () => {
    if (!quoteData || !publicKey || !signTransaction) return;

    const selectedQuote = quoteData.quotes[selectedIdx];
    if (!selectedQuote) return;

    // --- Double-submission guard ---
    if (executingRef.current) return;
    executingRef.current = true;

    if (countdown <= 0) {
      setError("Quote expired. Please fetch a new quote.");
      setErrorKind("expired");
      executingRef.current = false;
      return;
    }

    // --- Pre-flight balance check (re-validate before signing) ---
    try {
      const freshBalance = await connection.getBalance(publicKey, "confirmed");
      const freshSol = freshBalance / LAMPORTS_PER_SOL;
      if (sourceToken === "SOL" && amountNum > freshSol - solReserve) {
        setError(
          `Insufficient SOL. You have ${freshSol.toFixed(4)} SOL ` +
          `(need ${amountNum} + ~${solReserve} for rent).`
        );
        setErrorKind("balance");
        executingRef.current = false;
        return;
      }
    } catch {
      // If we can't check, proceed — server will catch it
    }

    setStatus("signing");
    setError("");

    try {
      // Build a transaction for the user to sign.
      // The server rebuilds the full sponsored tx and verifies the user's identity.
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");

      const tx = new Transaction();
      tx.recentBlockhash = blockhash;
      tx.lastValidBlockHeight = lastValidBlockHeight;
      tx.feePayer = publicKey;

      // A 0-lamport self-transfer proves wallet ownership.
      // The server builds the real tx (fee payment + bridge instructions).
      tx.add(
        SystemProgram.transfer({
          fromPubkey: publicKey,
          toPubkey: publicKey,
          lamports: 0,
        })
      );

      const signed = await signTransaction(tx);
      const serialized = signed
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64");

      setStatus("executing");

      const res = await axios.post<ExecuteResult>("/api/execute", {
        userPublicKey: publicKey.toBase58(),
        signedTransaction: serialized,
        destAddress,
        sourceToken,
        destChain,
        destToken,
        quote: selectedQuote,
        gasCostLamports: quoteData.gasCost.lamports,
        quoteTimestamp: quoteData.quoteTimestamp,
      });

      setTxResult(res.data);

      if (res.data.confirmed) {
        // Already confirmed by the server
        setStatus("success");
        fetchBalances();
        onSwapComplete?.();
      } else {
        // Server submitted but not yet confirmed — poll for confirmation
        setStatus("confirming");
        pollConfirmation(res.data.txSignature);
      }
    } catch (err) {
      const classified = classifyError(err);
      setError(classified.message);
      setErrorKind(classified.kind);
      setStatus("failed");
    } finally {
      executingRef.current = false;
    }
  }, [
    quoteData,
    publicKey,
    signTransaction,
    connection,
    selectedIdx,
    countdown,
    destAddress,
    sourceToken,
    destChain,
    destToken,
    amountNum,
    solReserve,
    fetchBalances,
    pollConfirmation,
    onSwapComplete,
  ]);

  // -----------------------------------------------------------------------
  // Max button
  // -----------------------------------------------------------------------

  const handleMax = () => {
    if (sourceToken === "SOL" && solBalance !== null) {
      const max = Math.max(solBalance - solReserve, 0);
      setAmount(max > 0 ? max.toFixed(6) : "");
    } else if (tokenBalance !== null) {
      setAmount(tokenBalance > 0 ? tokenBalance.toString() : "");
    }
    setQuoteData(null);
    setStatus("idle");
  };

  // -----------------------------------------------------------------------
  // Reset everything for a new swap
  // -----------------------------------------------------------------------

  const resetForm = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    setStatus("idle");
    setQuoteData(null);
    setTxResult(null);
    setAmount("");
    setError("");
  };

  // -----------------------------------------------------------------------
  // Derived values
  // -----------------------------------------------------------------------

  const displayBalance = !connected
    ? "Connect wallet"
    : sourceToken === "SOL"
      ? solBalance !== null
        ? `${solBalance.toFixed(4)} SOL`
        : "..."
      : tokenBalance !== null
        ? `${tokenBalance.toFixed(4)} ${sourceToken}`
        : "...";

  const selectedQuote = quoteData?.quotes[selectedIdx];
  const destTokenInfo = DEST_TOKENS[destChain]?.find(
    (t) => t.symbol === destToken
  );
  const quoteExpired = countdown <= 0 && status === "quoted";

  const isExecutionPhase =
    status === "signing" || status === "executing" || status === "confirming";

  const canExecute =
    status === "quoted" &&
    selectedQuote &&
    !quoteExpired &&
    !insufficientBalance &&
    connected &&
    !!signTransaction;

  const showQuoteButton = !(
    ["quoted", "signing", "executing", "confirming", "success"] as Status[]
  ).includes(status);

  const showExecuteSection = (
    ["quoted", "signing", "executing", "confirming"] as Status[]
  ).includes(status);

  // -----------------------------------------------------------------------
  // Render
  // -----------------------------------------------------------------------

  return (
    <div className="w-full max-w-md mx-auto">
      {/* ── Source (Solana) ────────────────────────────────────── */}
      <div className="bg-gray-900 rounded-2xl p-5 mb-1">
        <div className="flex justify-between items-center mb-3">
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wider">
            From Solana
          </span>
          <span
            className={`text-xs ${
              connected && insufficientBalance ? "text-red-400 font-medium" : "text-gray-500"
            }`}
          >
            Balance: {displayBalance}
          </span>
        </div>

        <div className="flex items-center gap-3">
          <select
            value={sourceToken}
            onChange={(e) => {
              setSourceToken(e.target.value);
              setQuoteData(null);
              setStatus("idle");
              setError("");
            }}
            className="bg-gray-800 text-white text-sm font-semibold rounded-xl px-3 py-2.5 border border-gray-700 focus:border-purple-500 focus:outline-none cursor-pointer"
          >
            {SOURCE_TOKENS.map((t) => (
              <option key={t.symbol} value={t.symbol}>
                {t.symbol}
              </option>
            ))}
          </select>

          <input
            type="text"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              const val = e.target.value.replace(/[^0-9.]/g, "");
              // Prevent multiple dots
              if (val.split(".").length > 2) return;
              setAmount(val);
              setQuoteData(null);
              setStatus("idle");
              setError("");
            }}
            placeholder="0.0"
            className={`flex-1 bg-transparent text-2xl text-right outline-none min-w-0 ${
              connected && insufficientBalance ? "text-red-400" : "text-white"
            } placeholder-gray-600`}
          />

          <button
            onClick={handleMax}
            disabled={!connected || availableBalance === null}
            className={`text-xs font-semibold px-2 py-1 rounded-lg transition-colors ${
              !connected || availableBalance === null
                ? "text-gray-600 bg-gray-800 cursor-not-allowed"
                : "text-purple-400 hover:text-purple-300 bg-purple-500/10"
            }`}
          >
            MAX
          </button>
        </div>

        {/* Insufficient balance warning */}
        {connected && insufficientBalance && (
          <div className="mt-2 text-xs text-red-400">
            Insufficient balance
            {sourceToken === "SOL" && solInsufficientForFees
              ? ` (need ~${solReserve} SOL reserve for rent)`
              : ""}
          </div>
        )}
      </div>

      {/* ── Swap arrow ────────────────────────────────────────── */}
      <div className="flex justify-center -my-3 relative z-10">
        <div className="bg-gray-800 border-4 border-black rounded-xl p-1.5">
          <svg
            className="w-4 h-4 text-gray-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 14l-7 7m0 0l-7-7m7 7V3"
            />
          </svg>
        </div>
      </div>

      {/* ── Destination ───────────────────────────────────────── */}
      <div className="bg-gray-900 rounded-2xl p-5 mb-3">
        <div className="flex justify-between items-center mb-3">
          <span className="text-xs font-medium text-gray-500 uppercase tracking-wider">
            To
          </span>
          <select
            value={destChain}
            onChange={(e) => {
              setDestChain(e.target.value as Chain);
              setQuoteData(null);
              setStatus("idle");
              setError("");
            }}
            className="bg-gray-800 text-white text-xs font-medium rounded-lg px-2 py-1.5 border border-gray-700 focus:border-purple-500 focus:outline-none cursor-pointer"
          >
            {DEST_CHAINS.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-3">
          <select
            value={destToken}
            onChange={(e) => {
              setDestToken(e.target.value);
              setQuoteData(null);
              setStatus("idle");
              setError("");
            }}
            className="bg-gray-800 text-white text-sm font-semibold rounded-xl px-3 py-2.5 border border-gray-700 focus:border-purple-500 focus:outline-none cursor-pointer"
          >
            {DEST_TOKENS[destChain].map((t) => (
              <option key={t.symbol} value={t.symbol}>
                {t.symbol}
              </option>
            ))}
          </select>

          <div className="flex-1 text-2xl text-right text-gray-400 min-w-0 truncate">
            {selectedQuote && destTokenInfo
              ? formatOutputAmount(
                  selectedQuote.estimatedOutput,
                  destTokenInfo.decimals
                )
              : "0.0"}
          </div>
        </div>
      </div>

      {/* ── Destination address ───────────────────────────────── */}
      <div className="mb-3">
        <input
          type="text"
          value={destAddress}
          onChange={(e) => {
            setDestAddress(e.target.value.trim());
            setQuoteData(null);
            setStatus("idle");
            setError("");
          }}
          placeholder="Destination address (0x...)"
          className="w-full bg-gray-900 text-white text-sm rounded-2xl px-4 py-3 outline-none border border-gray-800 focus:border-purple-500 placeholder-gray-600 transition-colors"
        />
      </div>

      {/* ── Slippage settings ─────────────────────────────────── */}
      <div className="mb-3">
        <button
          onClick={() => setShowSlippage(!showSlippage)}
          className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-400 transition-colors px-1"
        >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          Slippage: {(slippageBps / 100).toFixed(1)}%
          {slippageWarning && (
            <span className="text-yellow-400 font-medium ml-1">
              (exceeds 1% max)
            </span>
          )}
        </button>

        {showSlippage && (
          <div className="mt-2 bg-gray-900 rounded-xl p-3 border border-gray-800">
            <div className="flex gap-2 mb-2">
              {[10, 50, 100].map((bps) => (
                <button
                  key={bps}
                  onClick={() => { setSlippageBps(bps); setError(""); }}
                  className={`flex-1 text-xs py-1.5 rounded-lg font-medium transition-colors ${
                    slippageBps === bps
                      ? "bg-purple-500/20 text-purple-400 border border-purple-500/50"
                      : "bg-gray-800 text-gray-400 border border-gray-700 hover:border-gray-600"
                  }`}
                >
                  {(bps / 100).toFixed(1)}%
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500">Custom:</span>
              <input
                type="number"
                min="1"
                max="500"
                value={slippageBps}
                onChange={(e) => {
                  setSlippageBps(Math.max(1, parseInt(e.target.value) || 0));
                  setError("");
                }}
                className="flex-1 bg-gray-800 text-white text-xs rounded-lg px-2 py-1.5 border border-gray-700 outline-none focus:border-purple-500 w-16"
              />
              <span className="text-xs text-gray-500">bps</span>
            </div>
            {slippageWarning && (
              <div className="mt-2 text-xs text-yellow-400 flex items-center gap-1">
                <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
                  />
                </svg>
                Max allowed is 1% (100 bps). Reduce slippage to continue.
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Get Quote button ──────────────────────────────────── */}
      {showQuoteButton && (
        <button
          onClick={fetchQuote}
          disabled={
            status === "quoting" ||
            !amount ||
            !destAddress ||
            (connected && insufficientBalance) ||
            slippageWarning
          }
          className="w-full bg-purple-600 hover:bg-purple-500 disabled:bg-gray-800 disabled:text-gray-600 disabled:cursor-not-allowed text-white font-semibold py-3.5 rounded-2xl transition-colors mb-3"
        >
          {status === "quoting" ? (
            <span className="flex items-center justify-center gap-2">
              <Spinner />
              Fetching Quotes...
            </span>
          ) : connected && insufficientBalance ? (
            "Insufficient Balance"
          ) : (
            "Get Quotes"
          )}
        </button>
      )}

      {/* ── Skeleton loaders while quoting ─────────────────────── */}
      {status === "quoting" && (
        <div className="mb-3 space-y-2">
          <div className="px-1">
            <span className="text-xs font-medium text-gray-500 uppercase tracking-wider">
              Finding best rates...
            </span>
          </div>
          {[1, 2].map((i) => (
            <QuoteCardSkeleton key={i} />
          ))}
        </div>
      )}

      {/* ── Quote cards ───────────────────────────────────────── */}
      {quoteData && quoteData.quotes.length > 0 && (
        <div className="mb-3 space-y-2">
          <div className="flex justify-between items-center px-1">
            <span className="text-xs font-medium text-gray-500 uppercase tracking-wider">
              {quoteData.quotes.length} Quote
              {quoteData.quotes.length > 1 ? "s" : ""} Available
            </span>
            <span
              className={`text-xs font-mono ${
                countdown <= 5
                  ? "text-red-400"
                  : countdown <= 15
                    ? "text-yellow-400"
                    : "text-gray-500"
              }`}
            >
              {quoteExpired ? "Expired" : `${countdown}s`}
            </span>
          </div>

          {quoteData.quotes.map((q, idx) => {
            const isSelected = selectedIdx === idx;
            return (
              <button
                key={q.provider}
                onClick={() => setSelectedIdx(idx)}
                disabled={isExecutionPhase}
                className={`w-full text-left rounded-2xl p-4 transition-all border ${
                  isSelected
                    ? "bg-purple-500/10 border-purple-500/50"
                    : "bg-gray-900 border-gray-800 hover:border-gray-700"
                } ${isExecutionPhase ? "opacity-60 cursor-not-allowed" : ""}`}
              >
                <div className="flex justify-between items-start mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-white capitalize">
                      {q.provider}
                    </span>
                    {idx === 0 && (
                      <span className="text-[10px] font-semibold bg-green-500/20 text-green-400 px-1.5 py-0.5 rounded">
                        BEST
                      </span>
                    )}
                    {isSelected && idx !== 0 && (
                      <span className="text-[10px] font-medium bg-purple-500/20 text-purple-400 px-1.5 py-0.5 rounded">
                        SELECTED
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-gray-500">
                    {formatTime(q.estimatedTime)}
                  </span>
                </div>

                <div className="flex justify-between items-baseline">
                  <span className="text-lg font-semibold text-white">
                    {destTokenInfo
                      ? formatOutputAmount(
                          q.estimatedOutput,
                          destTokenInfo.decimals
                        )
                      : q.estimatedOutput}{" "}
                    <span className="text-sm text-gray-400">{destToken}</span>
                  </span>
                  <span className="text-xs text-gray-500">
                    Fee: ${q.fee.totalFeeUsd}
                  </span>
                </div>

                {/* Expanded fee details for selected quote */}
                {isSelected && (
                  <div className="mt-3 pt-3 border-t border-gray-800 space-y-1.5">
                    <FeeRow label="Bridge Fee" value={`$${q.fee.bridgeFee}`} />
                    <FeeRow
                      label="Sponsor Fee"
                      value={`$${q.fee.sponsorFee}`}
                      sublabel="(gas sponsorship)"
                    />
                    <FeeRow
                      label="Volatility Buffer"
                      value={`$${q.fee.volatilityBuffer}`}
                    />
                    <div className="flex justify-between pt-1.5 border-t border-gray-800">
                      <span className="text-xs font-semibold text-gray-300">
                        Total Fee
                      </span>
                      <span className="text-xs font-semibold text-white">
                        ${q.fee.totalFeeUsd}{" "}
                        <span className="text-gray-500">
                          ({q.fee.totalInToken} {q.fee.feeToken})
                        </span>
                      </span>
                    </div>
                    <FeeRow
                      label="Gas Cost"
                      value={`$${quoteData.gasCost.usd}`}
                      sublabel="(sponsored)"
                    />
                  </div>
                )}
              </button>
            );
          })}

          {/* Provider errors */}
          {quoteData.providerErrors && quoteData.providerErrors.length > 0 && (
            <div className="text-xs text-gray-600 px-1">
              {quoteData.providerErrors.map((e) => (
                <span key={e.provider} className="block">
                  {e.provider}: {e.error}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── Execute / confirming section ──────────────────────── */}
      {showExecuteSection && (
        <div className="space-y-2 mb-3">
          {/* Progress steps (visible during execution) */}
          {isExecutionPhase && (
            <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800 mb-2">
              <div className="space-y-3">
                <ProgressStep
                  step={1}
                  label="Sign transaction"
                  sublabel="Approve in your wallet"
                  state={
                    status === "signing"
                      ? "active"
                      : status === "executing" || status === "confirming"
                        ? "done"
                        : "pending"
                  }
                />
                <ProgressStep
                  step={2}
                  label="Submit to network"
                  sublabel="Sending to Solana"
                  state={
                    status === "executing"
                      ? "active"
                      : status === "confirming"
                        ? "done"
                        : "pending"
                  }
                />
                <ProgressStep
                  step={3}
                  label="Confirm on-chain"
                  sublabel={
                    status === "confirming" && txResult
                      ? `Tx: ${shortenSig(txResult.txSignature)}`
                      : "Waiting for block confirmation"
                  }
                  state={status === "confirming" ? "active" : "pending"}
                />
              </div>

              {/* Tx link while confirming */}
              {status === "confirming" && txResult && (
                <div className="mt-3 pt-3 border-t border-gray-800 text-center">
                  <a
                    href={`https://solscan.io/tx/${txResult.txSignature}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-purple-400 hover:text-purple-300 font-mono"
                  >
                    View on Solscan &#8599;
                  </a>
                </div>
              )}
            </div>
          )}

          {/* Execute or Connect Wallet button */}
          {!isExecutionPhase && (
            <>
              {!connected ? (
                <div className="space-y-2">
                  <WalletMultiButton
                    className="!w-full !bg-purple-600 hover:!bg-purple-500 !rounded-2xl !text-sm !font-semibold !h-14 !justify-center"
                  />
                  <p className="text-xs text-gray-500 text-center">
                    Connect your Solana wallet to execute this swap
                  </p>
                </div>
              ) : (
                <button
                  onClick={executeSwap}
                  disabled={!canExecute}
                  className="w-full bg-green-600 hover:bg-green-500 disabled:bg-gray-800 disabled:text-gray-600 disabled:cursor-not-allowed text-white font-semibold py-3.5 rounded-2xl transition-colors"
                >
                  {quoteExpired ? "Quote Expired" : "Execute Swap"}
                </button>
              )}
            </>
          )}

          {quoteExpired && !isExecutionPhase && connected && (
            <button
              onClick={fetchQuote}
              className="w-full bg-purple-600 hover:bg-purple-500 text-white font-semibold py-3 rounded-2xl transition-colors text-sm"
            >
              Refresh Quote
            </button>
          )}
        </div>
      )}

      {/* ── Transaction result (success) ──────────────────────── */}
      {status === "success" && txResult && (
        <div className="bg-green-500/10 border border-green-500/30 rounded-2xl p-4 mb-3">
          <div className="flex items-center gap-2 mb-2">
            <svg
              className="w-5 h-5 text-green-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M5 13l4 4L19 7"
              />
            </svg>
            <span className="text-sm font-semibold text-green-400">
              Swap Confirmed
            </span>
          </div>
          <a
            href={`https://solscan.io/tx/${txResult.txSignature}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-purple-400 hover:text-purple-300 font-mono break-all"
          >
            {shortenSig(txResult.txSignature)} &#8599;
          </a>
          <button
            onClick={resetForm}
            className="w-full mt-3 bg-gray-800 hover:bg-gray-700 text-white text-sm font-medium py-2.5 rounded-xl transition-colors"
          >
            New Swap
          </button>
        </div>
      )}

      {/* ── Error display ─────────────────────────────────────── */}
      {error && (
        <div
          className={`rounded-2xl p-3 mb-3 border ${
            errorKind === "balance"
              ? "bg-orange-500/10 border-orange-500/30"
              : errorKind === "slippage"
                ? "bg-yellow-500/10 border-yellow-500/30"
                : "bg-red-500/10 border-red-500/30"
          }`}
        >
          <div className="flex items-start gap-2">
            <svg
              className={`w-4 h-4 mt-0.5 flex-shrink-0 ${
                errorKind === "balance"
                  ? "text-orange-400"
                  : errorKind === "slippage"
                    ? "text-yellow-400"
                    : "text-red-400"
              }`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              {errorKind === "signature" ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
                />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"
                />
              )}
            </svg>
            <p
              className={`text-sm flex-1 ${
                errorKind === "balance"
                  ? "text-orange-400"
                  : errorKind === "slippage"
                    ? "text-yellow-400"
                    : "text-red-400"
              }`}
            >
              {error}
            </p>
          </div>

          {/* Action buttons per error type */}
          <div className="mt-2 flex gap-2">
            {errorKind === "expired" && (
              <button
                onClick={() => {
                  setError("");
                  fetchQuote();
                }}
                className="flex-1 text-xs font-medium text-purple-400 hover:text-purple-300 bg-purple-500/10 py-1.5 rounded-lg transition-colors"
              >
                Fetch New Quote
              </button>
            )}

            {errorKind === "network" && (
              <button
                onClick={() => {
                  setError("");
                  if (quoteData) {
                    setStatus("quoted");
                  } else {
                    fetchQuote();
                  }
                }}
                className="flex-1 text-xs font-medium text-purple-400 hover:text-purple-300 bg-purple-500/10 py-1.5 rounded-lg transition-colors"
              >
                Retry
              </button>
            )}

            {errorKind === "signature" && (
              <button
                onClick={() => {
                  setError("");
                  setStatus("quoted");
                }}
                className="flex-1 text-xs font-medium text-gray-400 hover:text-white bg-gray-800 py-1.5 rounded-lg transition-colors"
              >
                Try Again
              </button>
            )}

            {errorKind === "balance" && (
              <button
                onClick={() => {
                  setError("");
                  setAmount("");
                  setStatus("idle");
                }}
                className="flex-1 text-xs font-medium text-gray-400 hover:text-white bg-gray-800 py-1.5 rounded-lg transition-colors"
              >
                Change Amount
              </button>
            )}

            {(errorKind === "generic" || errorKind === "slippage") && status === "failed" && (
              <button
                onClick={() => {
                  setError("");
                  setStatus("quoted");
                }}
                className="flex-1 text-xs font-medium text-gray-400 hover:text-white bg-gray-800 py-1.5 rounded-lg transition-colors"
              >
                Try Again
              </button>
            )}

            {/* Dismiss button for all errors */}
            <button
              onClick={() => setError("")}
              className="text-xs text-gray-600 hover:text-gray-400 px-2 transition-colors"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

const FeeRow: FC<{
  label: string;
  value: string;
  sublabel?: string;
}> = ({ label, value, sublabel }) => (
  <div className="flex justify-between">
    <span className="text-xs text-gray-500">
      {label}
      {sublabel && <span className="text-gray-600 ml-1">{sublabel}</span>}
    </span>
    <span className="text-xs text-gray-300">{value}</span>
  </div>
);

const Spinner: FC = () => (
  <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
    <circle
      className="opacity-25"
      cx="12"
      cy="12"
      r="10"
      stroke="currentColor"
      strokeWidth="4"
    />
    <path
      className="opacity-75"
      fill="currentColor"
      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
    />
  </svg>
);

const QuoteCardSkeleton: FC = () => (
  <div className="w-full rounded-2xl p-4 bg-gray-900 border border-gray-800 animate-pulse">
    <div className="flex justify-between items-start mb-3">
      <div className="flex items-center gap-2">
        <div className="h-4 w-16 bg-gray-800 rounded" />
        <div className="h-4 w-10 bg-gray-800 rounded" />
      </div>
      <div className="h-3 w-8 bg-gray-800 rounded" />
    </div>
    <div className="flex justify-between items-baseline">
      <div className="h-6 w-28 bg-gray-800 rounded" />
      <div className="h-3 w-16 bg-gray-800 rounded" />
    </div>
  </div>
);

const ProgressStep: FC<{
  step: number;
  label: string;
  sublabel: string;
  state: "pending" | "active" | "done";
}> = ({ step, label, sublabel, state }) => (
  <div className="flex items-center gap-3">
    {/* Step indicator */}
    <div
      className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 text-xs font-bold transition-all ${
        state === "done"
          ? "bg-green-500/20 text-green-400"
          : state === "active"
            ? "bg-purple-500/20 text-purple-400 ring-2 ring-purple-500/50"
            : "bg-gray-800 text-gray-600"
      }`}
    >
      {state === "done" ? (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
        </svg>
      ) : state === "active" ? (
        <Spinner />
      ) : (
        step
      )}
    </div>

    {/* Step text */}
    <div className="flex-1 min-w-0">
      <p
        className={`text-sm font-medium ${
          state === "done"
            ? "text-green-400"
            : state === "active"
              ? "text-white"
              : "text-gray-600"
        }`}
      >
        {label}
      </p>
      <p className="text-xs text-gray-500 truncate">{sublabel}</p>
    </div>
  </div>
);

export default SwapInterface;
