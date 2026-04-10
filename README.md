# Orca Whirlpool Rebalancer

**Status: Development — connects to Solana mainnet-beta and compiles cleanly. Rebalance logic is complete but not battle-tested with real capital.**

Automated concentrated liquidity position manager for Solana's Orca Whirlpool protocol. Monitors a SOL-USDC LP position every 5 seconds and automatically rebalances when the current price drifts outside the configured tick range — withdrawing liquidity, computing a new ±1.5% range around the current price, swapping tokens to the optimal ratio via Jupiter, and re-depositing.

## Why I Built This

I built this because concentrated liquidity positions on Orca Whirlpools need constant attention. When the SOL/USDC price drifts outside your configured tick range, your position stops earning fees entirely — you're just sitting on idle tokens until you manually withdraw, swap to the right ratio, and re-enter at a new range. In a volatile market, that can happen multiple times a day.

Manually rebalancing is impractical. Each rebalance is a multi-step process: close the position, calculate new tick bounds, get a swap quote from Jupiter, execute the swap, then open a new position at the updated range. Automating the full cycle means the position stays active and earning fees without me watching charts.

I also wanted to understand the mechanics under the hood — PDA derivation for position accounts, how `TickUtil` snaps price bounds to valid tick indices, and how Jupiter's swap routing actually works when you need precise token ratios for a new LP position.

## How It Works

1. On startup, loads the target Whirlpool pool and wallet keypair
2. Every 5 seconds, fetches the current SOL price and checks position tick bounds
3. If price is within bounds: logs accumulated fees and estimated daily APR
4. If price exits bounds: triggers the full rebalance cycle
   - Closes the current position (withdraws all liquidity + collects fees)
   - Computes new tick range centered ±1.5% around the current price
   - Queries Jupiter for the optimal swap to achieve the target token ratio
   - Opens a new position at the new range
5. SIGINT handler catches Ctrl+C for clean shutdown — withdraws liquidity and closes the position before exiting

## Architecture

```
Solana RPC (mainnet-beta)
        │
   rebalancer.ts — 5-second monitoring loop
        │  getWalletBalances()    — SOL + USDC account balances
        │  getPrices()            — CoinGecko SOL/USDC (10s cache)
        │  getOrcaApr()           — Orca pool APR API
        │
   Price inside tick range?
        │  YES → estimateDailyFees(), log status
        │
        │  NO  → rebalance()
        │           closePosition()  — withdraw all liquidity
        │           calculateRange() — new range ±1.5% of spot
        │           Jupiter API      — optimal swap quote
        │           openPosition()   — re-deposit at new range
        ▼
   rebalance.log — all operations logged to file
```

## Tech Stack

- **TypeScript / ts-node** — runtime and type safety
- **@solana/web3.js** — Solana RPC, keypair, transactions
- **@coral-xyz/anchor** — AnchorProvider for Whirlpool SDK
- **@orca-so/whirlpools-sdk** — Whirlpool position management (PDA derivation, tick math, open/close position)
- **@solana/spl-token** — Associated token account management
- **Jupiter API** — best-execution swap routing for rebalance swaps
- **CoinGecko API** — SOL/USDC price feed (public, no key needed)
- **decimal.js** — precise token math for tick price conversions

## Quick Start

```bash
git clone https://github.com/isaacincorporated/orca-whirlpool-rebalancer.git
cd orca-whirlpool-rebalancer
npm install
cp .env.example .env   # fill in TEST_WALLET_PRIVATE_KEY, WALLET_ADDRESS
npm start              # connects to mainnet-beta and begins monitoring
```

### Configuration

The rebalancer targets a hardcoded Orca SOL-USDC Whirlpool (0.3% fee tier). To change the target pool, update `WHIRLPOOL_ADDRESS` in `rebalancer.ts`.

| Parameter | Default | Description |
|-----------|---------|-------------|
| Rebalance trigger | ±1.5% drift | Rebalances when price exits this range |
| Check interval | 5 seconds | How often price is compared to range |
| Fee tier | 0.3% | Orca Whirlpool fee tier |
| Buffer zone | 0.2% | Reduces oscillation near range edges |

### Environment Variables

| Variable | Description |
|----------|-------------|
| `TEST_WALLET_PRIVATE_KEY` | Base58-encoded Solana private key |
| `WALLET_ADDRESS` | Corresponding public key |

## Key Challenges & What I Learned

- **Solana's account model is fundamentally different from Ethereum.** On Ethereum, a contract stores its own state. On Solana, everything is an account with rent requirements, and position state lives in PDAs derived from the program and position mint. Getting comfortable with PDA derivation and the Anchor provider pattern took real adjustment coming from EVM-based DeFi work.

- **Tick math is unforgiving.** Whirlpool positions use discrete tick indices — you can't open a position at an arbitrary price, only at multiples of the pool's tick spacing (60 for the 0.3% tier). `TickUtil.getInitializableTickIndex()` is required to snap calculated bounds to valid indices, otherwise the transaction rejects silently with no useful error.

- **The Anchor wallet interface isn't provided by the SDK.** `AnchorProvider` expects a `Wallet` with `signTransaction` and `signAllTransactions`, but `@coral-xyz/anchor` doesn't export a `Keypair`-based implementation. I had to write `KeypairWallet` manually to satisfy the interface, handling both legacy `Transaction` and `VersionedTransaction` types.

- **CoinGecko rate limits hit fast in a 5-second loop.** A direct price fetch every 5 seconds would exhaust the public API limit in under a minute. The 10-second cache in `getPrices()` keeps the bot under the rate limit while still reacting to meaningful price moves.

- **SOL balance gates are critical.** On Solana, every transaction costs rent and fees in SOL. Running out mid-rebalance (position closed but can't open a new one) would strand funds. The bot checks `MIN_GAS_RESERVE` and `MIN_RENT_RESERVE` before every rebalance and logs a warning when SOL drops too low.

## Other Projects

- **[defi-flashloan-system](https://github.com/isaacincorporated/defi-flashloan-system)** — Ethereum flash loan system for cross-DEX arbitrage
- **[ironbeam-order-flow-scalper](https://github.com/isaacincorporated/ironbeam-order-flow-scalper)** — Futures order flow scalper with real-time Level II data
- **[tradingview-automated-execution](https://github.com/isaacincorporated/tradingview-automated-execution)** — TradingView webhook to broker execution pipeline

## License

MIT
