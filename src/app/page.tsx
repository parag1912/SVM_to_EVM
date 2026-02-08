"use client";

import { useState, useCallback } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import SwapInterface from "@/components/SwapInterface";
import SwapHistory from "@/components/SwapHistory";

export default function Home() {
  const { connected } = useWallet();

  // Increment to force SwapHistory to re-fetch after a swap completes
  const [historyKey, setHistoryKey] = useState(0);

  const handleSwapComplete = useCallback(() => {
    setHistoryKey((k) => k + 1);
  }, []);

  return (
    <div className="min-h-screen bg-black font-[family-name:var(--font-geist-sans)]">
      {/* ── Header ──────────────────────────────────────────────── */}
      <header className="border-b border-gray-800/50">
        <div className="max-w-2xl mx-auto px-4 py-4 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-purple-600 rounded-lg flex items-center justify-center">
              <svg
                className="w-4 h-4 text-white"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"
                />
              </svg>
            </div>
            <h1 className="text-lg font-bold text-white">
              SVM <span className="text-purple-400">&rarr;</span> EVM Bridge
            </h1>
          </div>
          <WalletMultiButton className="!bg-gray-800 hover:!bg-gray-700 !rounded-xl !text-sm !font-medium !h-10 !border !border-gray-700" />
        </div>
      </header>

      {/* ── Main content ────────────────────────────────────────── */}
      <main className="max-w-2xl mx-auto px-4 py-8">
        {/* Hero — condensed */}
        <div className="text-center mb-6">
          <h2 className="text-xl font-bold text-white mb-1">
            Bridge from Solana to EVM
          </h2>
          <p className="text-sm text-gray-400">
            Transfer tokens to Ethereum or Polygon. Gas fees sponsored &mdash; you only pay a small bridge fee.
          </p>
        </div>

        {/* Feature highlights */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-8">
          <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800">
            <div className="w-9 h-9 bg-green-500/10 rounded-xl flex items-center justify-center mb-3">
              <svg className="w-4.5 h-4.5 text-green-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </div>
            <h3 className="text-sm font-semibold text-white mb-1">
              Zero Gas Fees
            </h3>
            <p className="text-xs text-gray-500">
              Solana transaction fees are fully sponsored by the bridge. No SOL needed for gas.
            </p>
          </div>

          <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800">
            <div className="w-9 h-9 bg-blue-500/10 rounded-xl flex items-center justify-center mb-3">
              <svg className="w-4.5 h-4.5 text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M13 10V3L4 14h7v7l9-11h-7z"
                />
              </svg>
            </div>
            <h3 className="text-sm font-semibold text-white mb-1">
              Best Rates
            </h3>
            <p className="text-xs text-gray-500">
              Aggregates quotes from Relay and deBridge to find you the best rate every time.
            </p>
          </div>

          <div className="bg-gray-900 rounded-2xl p-4 border border-gray-800">
            <div className="w-9 h-9 bg-purple-500/10 rounded-xl flex items-center justify-center mb-3">
              <svg className="w-4.5 h-4.5 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
                />
              </svg>
            </div>
            <h3 className="text-sm font-semibold text-white mb-1">
              Secure by Design
            </h3>
            <p className="text-xs text-gray-500">
              Fee collected before bridge executes. Your tokens never leave your control until you sign.
            </p>
          </div>
        </div>

        {/* Swap interface — always visible */}
        <SwapInterface onSwapComplete={handleSwapComplete} />

        {/* Swap history — only when connected */}
        {connected && <SwapHistory key={historyKey} />}
      </main>

      {/* ── Footer ──────────────────────────────────────────────── */}
      <footer className="border-t border-gray-800/50 mt-auto">
        <div className="max-w-2xl mx-auto px-4 py-4 flex justify-between items-center text-xs text-gray-600">
          <span>Gas fees sponsored by the bridge</span>
          <span>Powered by Relay &amp; deBridge</span>
        </div>
      </footer>
    </div>
  );
}
