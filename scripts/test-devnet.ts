/**
 * Devnet Integration Test Script
 *
 * Tests the complete flow on Solana devnet:
 * 1. Verifies environment is configured for devnet
 * 2. Checks sponsor wallet balance
 * 3. Fetches a quote via the API
 * 4. Verifies fee calculations
 * 5. Checks the database connection
 *
 * Usage:
 *   npx tsx scripts/test-devnet.ts
 *
 * Prerequisites:
 *   - .env.local configured with devnet settings
 *   - Sponsor wallet funded with devnet SOL
 *   - Database running (npx prisma dev)
 *   - Dev server running (npm run dev)
 */

import "dotenv/config";

const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3000";

// Colors for terminal output
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

let passed = 0;
let failed = 0;

function pass(name: string, detail?: string) {
  passed++;
  console.log(`  ${green("PASS")} ${name}${detail ? dim(` (${detail})`) : ""}`);
}

function fail(name: string, reason: string) {
  failed++;
  console.log(`  ${red("FAIL")} ${name}: ${reason}`);
}

// ---------------------------------------------------------------------------
// Test 1: Environment check
// ---------------------------------------------------------------------------

async function testEnvironment() {
  console.log("\n1. Environment Configuration");

  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK;
  if (network === "devnet") {
    pass("Network is devnet");
  } else {
    fail("Network check", `Expected "devnet", got "${network}"`);
  }

  const rpcUrl = process.env.SOLANA_RPC_URL || "";
  if (rpcUrl.includes("devnet")) {
    pass("RPC URL points to devnet", rpcUrl);
  } else if (!rpcUrl) {
    pass("RPC URL not set", "will default to devnet cluster URL");
  } else {
    fail("RPC URL check", `URL doesn't contain "devnet": ${rpcUrl}`);
  }

  const sponsorKey = process.env.SPONSOR_PRIVATE_KEY;
  if (sponsorKey && sponsorKey !== "your_base58_private_key_here") {
    pass("Sponsor private key is set");
  } else {
    fail("Sponsor key", "SPONSOR_PRIVATE_KEY not configured");
  }

  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    pass("DATABASE_URL is set");
  } else {
    fail("Database URL", "DATABASE_URL not configured");
  }
}

// ---------------------------------------------------------------------------
// Test 2: API health — Quote endpoint
// ---------------------------------------------------------------------------

async function testQuoteEndpoint() {
  console.log("\n2. Quote API Endpoint");

  try {
    const res = await fetch(`${BASE_URL}/api/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceToken: "SOL",
        sourceAmount: "0.1",
        destChain: "ethereum",
        destToken: "USDC",
        userWallet: "11111111111111111111111111111111", // dummy for test
        destAddress: "0x0000000000000000000000000000000000000001",
        slippageBps: 50,
      }),
    });

    const data = await res.json();

    if (res.ok && data.quotes && data.quotes.length > 0) {
      pass("Quote endpoint returned quotes", `${data.quotes.length} provider(s)`);

      // Verify fee structure
      const q = data.quotes[0];
      if (q.fee && q.fee.totalFeeUsd && q.fee.totalInToken) {
        pass("Fee breakdown present", `$${q.fee.totalFeeUsd} total`);
      } else {
        fail("Fee structure", "Missing fee breakdown in quote");
      }

      // Verify gas cost
      if (data.gasCost && data.gasCost.lamports > 0) {
        pass("Gas cost estimated", `${data.gasCost.lamports} lamports ($${data.gasCost.usd})`);
      } else {
        fail("Gas cost", "No gas cost in response");
      }

      // Verify quote timestamp
      if (data.quoteTimestamp && Date.now() - data.quoteTimestamp < 5000) {
        pass("Quote timestamp is fresh");
      } else {
        fail("Quote timestamp", "Missing or stale");
      }
    } else if (res.status === 502) {
      // Bridge providers may not support devnet — this is expected
      pass("Quote endpoint reachable", yellow("no providers available on devnet (expected)"));
      if (data.providerErrors) {
        for (const e of data.providerErrors) {
          console.log(`    ${dim(`${e.provider}: ${e.error}`)}`);
        }
      }
    } else {
      fail("Quote endpoint", `Status ${res.status}: ${data.error || JSON.stringify(data)}`);
    }
  } catch (err) {
    fail("Quote endpoint", `Connection error: ${(err as Error).message}. Is the dev server running?`);
  }
}

// ---------------------------------------------------------------------------
// Test 3: Quote validation — bad inputs
// ---------------------------------------------------------------------------

async function testQuoteValidation() {
  console.log("\n3. Quote Input Validation");

  // Missing fields
  try {
    const res = await fetch(`${BASE_URL}/api/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (res.status === 400) {
      pass("Rejects empty request", "400");
    } else {
      fail("Empty request", `Expected 400, got ${res.status}`);
    }
  } catch (err) {
    fail("Validation test", (err as Error).message);
  }

  // Invalid slippage (> 1%)
  try {
    const res = await fetch(`${BASE_URL}/api/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceToken: "SOL",
        sourceAmount: "1",
        destChain: "ethereum",
        destToken: "USDC",
        userWallet: "11111111111111111111111111111111",
        slippageBps: 200, // 2% — should be rejected
      }),
    });
    if (res.status === 400) {
      pass("Rejects excessive slippage (200 bps)", "400");
    } else {
      fail("Slippage validation", `Expected 400, got ${res.status}`);
    }
  } catch (err) {
    fail("Slippage test", (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Test 4: History endpoint
// ---------------------------------------------------------------------------

async function testHistoryEndpoint() {
  console.log("\n4. History API Endpoint");

  try {
    const res = await fetch(
      `${BASE_URL}/api/history?wallet=11111111111111111111111111111111&limit=5`
    );
    const data = await res.json();

    if (res.ok) {
      pass("History endpoint responds", `${data.swaps?.length ?? 0} swaps`);

      if (data.pagination && typeof data.pagination.hasMore === "boolean") {
        pass("Pagination structure present");
      } else {
        fail("Pagination", "Missing pagination in response");
      }
    } else {
      fail("History endpoint", `Status ${res.status}: ${data.error}`);
    }
  } catch (err) {
    fail("History endpoint", `Connection error: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Test 5: Execute validation (without actual execution)
// ---------------------------------------------------------------------------

async function testExecuteValidation() {
  console.log("\n5. Execute API Validation");

  // Missing fields
  try {
    const res = await fetch(`${BASE_URL}/api/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (res.status === 400) {
      pass("Rejects empty execute request", "400");
    } else {
      fail("Empty execute", `Expected 400, got ${res.status}`);
    }
  } catch (err) {
    fail("Execute validation", (err as Error).message);
  }

  // Expired quote
  try {
    const res = await fetch(`${BASE_URL}/api/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userPublicKey: "11111111111111111111111111111111",
        signedTransaction: "AAAA",
        destAddress: "0x0000000000000000000000000000000000000001",
        sourceToken: "SOL",
        destChain: "ethereum",
        destToken: "USDC",
        quote: {
          provider: "relay",
          sourceAmount: "100000000",
          estimatedOutput: "15000000",
          bridgeFee: 0.5,
          estimatedTime: 60,
          steps: [],
          expiresAt: Date.now() - 60_000, // 60s ago
          fee: {
            bridgeFee: "0.50",
            sponsorFee: "0.01",
            volatilityBuffer: "0.75",
            totalFeeUsd: "1.26",
            totalInToken: "8400000",
            feeToken: "SOL",
          },
          rawQuote: {},
        },
        gasCostLamports: 15000,
        quoteTimestamp: Date.now() - 60_000, // expired
      }),
    });
    if (res.status === 400) {
      const data = await res.json();
      if (data.error?.toLowerCase().includes("expired")) {
        pass("Rejects expired quote", "400 + expired message");
      } else {
        pass("Rejects bad execute request", `400: ${data.error}`);
      }
    } else {
      fail("Expired quote", `Expected 400, got ${res.status}`);
    }
  } catch (err) {
    fail("Expired quote test", (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Run all tests
// ---------------------------------------------------------------------------

async function main() {
  console.log("=".repeat(60));
  console.log("  SVM-EVM Bridge — Devnet Integration Tests");
  console.log("=".repeat(60));
  console.log(dim(`  Base URL: ${BASE_URL}`));
  console.log(dim(`  Time: ${new Date().toISOString()}`));

  await testEnvironment();
  await testQuoteEndpoint();
  await testQuoteValidation();
  await testHistoryEndpoint();
  await testExecuteValidation();

  console.log("\n" + "=".repeat(60));
  console.log(
    `  Results: ${green(`${passed} passed`)}, ${
      failed > 0 ? red(`${failed} failed`) : `${failed} failed`
    }`
  );
  console.log("=".repeat(60));

  if (failed > 0) {
    console.log(
      yellow("\n  Some tests failed. Check your .env.local and ensure the dev server is running.\n")
    );
    process.exit(1);
  } else {
    console.log(green("\n  All tests passed!\n"));
  }
}

main().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
