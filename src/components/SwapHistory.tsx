"use client";

import { FC, useState, useEffect, useCallback } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import axios from "axios";

// ---------------------------------------------------------------------------
// Types — mirrors /api/history response
// ---------------------------------------------------------------------------

interface Swap {
  id: string;
  sourceChain: string;
  sourceToken: string;
  sourceAmount: string;
  destChain: string;
  destToken: string;
  destAmount: string;
  provider: string;
  feeAmount: string;
  feeToken: string;
  txHash: string;
  status: string;
  createdAt: string;
}

interface HistoryResponse {
  swaps: Swap[];
  pagination: {
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAmount(raw: string, symbol: string): string {
  const DECIMALS: Record<string, number> = {
    SOL: 9,
    USDC: 6,
    USDT: 6,
    ETH: 18,
    WETH: 18,
    POL: 18,
    WMATIC: 18,
  };
  const decimals = DECIMALS[symbol] ?? 9;
  const num = Number(raw) / Math.pow(10, decimals);
  if (num >= 1000) return num.toFixed(2);
  if (num >= 1) return num.toFixed(4);
  return num.toFixed(6);
}

function chainLabel(chain: string): string {
  const LABELS: Record<string, string> = {
    solana: "SOL",
    ethereum: "ETH",
    polygon: "POL",
  };
  return LABELS[chain] ?? chain;
}

function statusBadge(status: string): { text: string; color: string } {
  if (status === "confirmed")
    return { text: "Confirmed", color: "text-green-400 bg-green-500/10" };
  if (status === "submitted")
    return { text: "Submitted", color: "text-yellow-400 bg-yellow-500/10" };
  if (status === "pending")
    return { text: "Pending", color: "text-blue-400 bg-blue-500/10" };
  if (status.startsWith("failed"))
    return { text: "Failed", color: "text-red-400 bg-red-500/10" };
  return { text: status, color: "text-gray-400 bg-gray-500/10" };
}

function shortenHash(hash: string): string {
  if (!hash || hash.length < 16) return hash || "-";
  return hash.slice(0, 6) + "..." + hash.slice(-6);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const SwapHistory: FC = () => {
  const { publicKey, connected } = useWallet();

  const [swaps, setSwaps] = useState<Swap[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");

  const fetchHistory = useCallback(
    async (nextCursor?: string | null) => {
      if (!publicKey) return;

      setLoading(true);
      setError("");

      try {
        const params = new URLSearchParams({
          wallet: publicKey.toBase58(),
          limit: "20",
        });
        if (nextCursor) params.set("cursor", nextCursor);

        const res = await axios.get<HistoryResponse>(
          `/api/history?${params.toString()}`
        );

        if (nextCursor) {
          setSwaps((prev) => [...prev, ...res.data.swaps]);
        } else {
          setSwaps(res.data.swaps);
        }
        setHasMore(res.data.pagination.hasMore);
        setCursor(res.data.pagination.nextCursor);
      } catch {
        setError("Failed to load swap history");
      } finally {
        setLoading(false);
      }
    },
    [publicKey]
  );

  useEffect(() => {
    if (connected && publicKey) {
      fetchHistory();
    } else {
      setSwaps([]);
    }
  }, [connected, publicKey, fetchHistory]);

  if (!connected) return null;

  return (
    <div className="w-full max-w-2xl mx-auto mt-8">
      <div className="flex justify-between items-center mb-4 px-1">
        <h3 className="text-sm font-semibold text-gray-400 uppercase tracking-wider">
          Recent Swaps
        </h3>
        <button
          onClick={() => fetchHistory()}
          disabled={loading}
          className="text-xs text-purple-400 hover:text-purple-300 disabled:text-gray-600 transition-colors"
        >
          {loading ? "Loading..." : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="text-sm text-red-400 text-center py-4">{error}</div>
      )}

      {swaps.length === 0 && !loading && !error && (
        <div className="text-sm text-gray-600 text-center py-8">
          No swaps yet
        </div>
      )}

      {swaps.length > 0 && (
        <div className="bg-gray-900 rounded-2xl overflow-hidden border border-gray-800">
          {/* Header */}
          <div className="hidden sm:grid grid-cols-[1fr_1.2fr_0.8fr_0.6fr_0.8fr_0.8fr] gap-2 px-4 py-2.5 border-b border-gray-800 text-xs font-medium text-gray-500 uppercase tracking-wider">
            <span>Date</span>
            <span>Route</span>
            <span className="text-right">Amount</span>
            <span className="text-right">Fee</span>
            <span className="text-center">Status</span>
            <span className="text-right">Tx</span>
          </div>

          {/* Rows */}
          {swaps.map((swap) => {
            const badge = statusBadge(swap.status);
            return (
              <div
                key={swap.id}
                className="grid grid-cols-2 sm:grid-cols-[1fr_1.2fr_0.8fr_0.6fr_0.8fr_0.8fr] gap-2 px-4 py-3 border-b border-gray-800/50 last:border-b-0 items-center text-sm"
              >
                {/* Date */}
                <span className="text-gray-400 text-xs">
                  {formatDate(swap.createdAt)}
                </span>

                {/* Route */}
                <span className="text-white text-xs">
                  <span className="text-gray-500">
                    {chainLabel(swap.sourceChain)}
                  </span>{" "}
                  {swap.sourceToken}
                  <span className="text-gray-600 mx-1">&rarr;</span>
                  <span className="text-gray-500">
                    {chainLabel(swap.destChain)}
                  </span>{" "}
                  {swap.destToken}
                </span>

                {/* Amount */}
                <span className="text-white text-xs text-right font-mono">
                  {formatAmount(swap.sourceAmount, swap.sourceToken)}
                </span>

                {/* Fee */}
                <span className="text-gray-400 text-xs text-right font-mono">
                  {formatAmount(swap.feeAmount, swap.feeToken)}
                </span>

                {/* Status */}
                <span className="text-center">
                  <span
                    className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full ${badge.color}`}
                  >
                    {badge.text}
                  </span>
                </span>

                {/* Tx link */}
                <span className="text-right">
                  {swap.txHash ? (
                    <a
                      href={`https://solscan.io/tx/${swap.txHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-purple-400 hover:text-purple-300 font-mono"
                    >
                      {shortenHash(swap.txHash)} &#8599;
                    </a>
                  ) : (
                    <span className="text-xs text-gray-600">-</span>
                  )}
                </span>
              </div>
            );
          })}

          {/* Load more */}
          {hasMore && (
            <div className="px-4 py-3 border-t border-gray-800">
              <button
                onClick={() => fetchHistory(cursor)}
                disabled={loading}
                className="w-full text-xs text-purple-400 hover:text-purple-300 disabled:text-gray-600 font-medium py-1 transition-colors"
              >
                {loading ? "Loading..." : "Load more"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default SwapHistory;
