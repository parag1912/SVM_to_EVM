# SVM-EVM Bridge

A Solana-to-EVM bridge aggregator that lets users swap tokens from Solana to Ethereum or Polygon with sponsored gas fees. The bridge aggregates quotes from Relay and deBridge, sponsors the Solana transaction fee, and collects a small fee from the user to cover costs.

## Architecture

```
User wallet (Phantom/Solflare)
  |
  v
Next.js App (API routes + React UI)
  |
  ├── POST /api/quote   – fetch quotes from Relay + deBridge, calculate fees
  ├── POST /api/execute  – safety checks, build tx, sponsor co-signs, send
  └── GET  /api/history  – cursor-paginated swap history
  |
  ├── lib/fees.ts        – fee calculation, profitability validation
  ├── lib/transaction.ts – sponsored tx building, safety gates
  ├── lib/bridges/       – Relay + deBridge integrations
  ├── lib/solana.ts      – RPC connection, sponsor keypair, fee estimation
  └── lib/tokens.ts      – token registry (SOL, USDC, USDT, ETH, POL, etc.)
```

## Safety Invariants

These are enforced at both quote time and execution time:

1. **Minimum profit**: Fee collected >= gas cost x 1.2 (20% minimum profit)
2. **Quote expiry**: Quotes expire after 30 seconds
3. **Slippage cap**: Maximum 1% slippage (100 bps)
4. **Token-2022 fees**: Transfer fees are detected and accounted for
5. **No accidental SOL gifting**: Sponsor only pays the transaction fee, never sends SOL to the user

## Prerequisites

- Node.js 18+
- PostgreSQL database (local via `prisma dev`, or Neon/Supabase for production)
- Solana wallet (Phantom or Solflare browser extension)

## Setup

### 1. Clone and install

```bash
cd svm-evm-bridge
npm install
```

### 2. Environment variables

Create `.env.local` with the following:

```env
# Solana RPC endpoint
# Use devnet for testing, mainnet-beta for production
# For production, use a paid RPC (Helius, Triton, QuickNode)
SOLANA_RPC_URL=https://api.devnet.solana.com

# Sponsor wallet private key (base58 encoded)
# This wallet pays for Solana gas fees and receives bridge fees
# Generate one with: solana-keygen new --outfile sponsor.json
# Then convert to base58
SPONSOR_PRIVATE_KEY=your_base58_private_key_here

# PostgreSQL connection string
# For local dev with Prisma Postgres: run `npx prisma dev` and it auto-configures
# For external DB: postgresql://user:password@host:5432/dbname?sslmode=require
DATABASE_URL=prisma+postgres://localhost:51213/?api_key=...

# Public vars
NEXT_PUBLIC_SOLANA_NETWORK=devnet
```

### 3. Database setup

```bash
# Start local Prisma Postgres (easiest for development)
npx prisma dev

# Or if using an external database, run migrations:
npx prisma migrate dev
```

### 4. Generate Prisma client

```bash
npx prisma generate
```

### 5. Run the development server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

## Testing

```bash
# Run all tests
npm test

# Watch mode
npm run test:watch
```

## Getting Test Tokens (Devnet)

### Test SOL

```bash
# Install Solana CLI if you haven't
# https://docs.solanalabs.com/cli/install

# Set to devnet
solana config set --url devnet

# Airdrop 2 SOL to your wallet
solana airdrop 2 YOUR_WALLET_ADDRESS

# Or airdrop to the sponsor wallet
solana airdrop 2 SPONSOR_WALLET_ADDRESS
```

You can also use the [Solana Faucet](https://faucet.solana.com/) in your browser.

### Test USDC (Devnet)

Devnet USDC mint: `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`

Options:
1. **SPL Token Faucet**: Use [spl-token-faucet.com](https://spl-token-faucet.com/) to mint devnet USDC
2. **Manual mint** (if you have mint authority):
   ```bash
   spl-token create-account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
   spl-token mint 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU 100
   ```

### Fund the Sponsor Wallet

The sponsor wallet needs SOL to pay for transaction fees:

```bash
solana airdrop 5 SPONSOR_WALLET_ADDRESS --url devnet
```

## Testing the Complete Flow on Devnet

1. **Set environment to devnet**:
   - Set `NEXT_PUBLIC_SOLANA_NETWORK=devnet` in `.env.local`
   - Set `SOLANA_RPC_URL=https://api.devnet.solana.com`

2. **Start the app**: `npm run dev`

3. **Connect wallet**: Click "Connect Wallet" and select Phantom/Solflare (make sure the wallet is set to devnet)

4. **Get test tokens**: Airdrop SOL to your wallet using the faucet

5. **Enter swap details**:
   - Source: SOL, Amount: 0.1
   - Destination: Ethereum, Token: USDC
   - EVM address: your Ethereum address (0x...)

6. **Get quote**: Click "Get Quote" and review the rates

7. **Execute**: Select a provider and click "Execute Swap"

8. **Verify**:
   - Watch the 3-step progress indicator (Sign -> Submit -> Confirm)
   - Check the swap appears in "Recent Swaps" below
   - View the transaction on [Solscan](https://solscan.io/?cluster=devnet)

9. **Check database**:
   ```bash
   npx prisma studio
   ```
   Open the Swap table to verify the record was created with correct status.

## Project Structure

```
src/
├── app/
│   ├── api/
│   │   ├── quote/route.ts     # POST - fetch + compare bridge quotes
│   │   ├── execute/route.ts   # POST - safety checks + execute swap
│   │   └── history/route.ts   # GET  - paginated swap history
│   ├── layout.tsx             # Root layout with WalletProvider + ErrorBoundary
│   ├── page.tsx               # Landing page + swap UI
│   └── globals.css
├── components/
│   ├── WalletProvider.tsx     # Solana wallet adapter setup
│   ├── SwapInterface.tsx      # Main swap form with quotes, execution, progress
│   ├── SwapHistory.tsx        # Paginated swap history table
│   └── ErrorBoundary.tsx      # App-level error boundary
├── lib/
│   ├── solana.ts              # RPC connection, sponsor keypair, fee estimation
│   ├── tokens.ts              # Token registry for Solana, Ethereum, Polygon
│   ├── fees.ts                # Fee calculation, safety validators
│   ├── transaction.ts         # Sponsored tx building, execution lifecycle
│   ├── price.ts               # SOL price from CoinGecko (cached)
│   ├── prisma.ts              # Prisma client singleton
│   └── bridges/
│       ├── index.ts           # Quote aggregator
│       ├── relay.ts           # Relay bridge integration
│       └── debridge.ts        # deBridge DLN integration
├── generated/prisma/          # Generated Prisma client
__tests__/
├── fees.test.ts               # Fee calculation + safety validator tests
└── transaction.test.ts        # Transaction building + safety gate tests
```

## Key Design Decisions

- **Fee-first instruction ordering**: The fee payment instruction is always placed before the bridge instruction in the transaction. This ensures we get paid even if the bridge instruction fails.
- **Sponsor as feePayer**: The bridge operator's wallet is set as `feePayer` on the Solana transaction, meaning the user never needs SOL for gas.
- **Dual safety gates**: Profitability and quote freshness are checked both at the API level (execute route) and inside the transaction builder, providing defense in depth.
- **Quote aggregation**: Both Relay and deBridge are queried in parallel with a 5-second timeout per provider. The best rate is shown first.
