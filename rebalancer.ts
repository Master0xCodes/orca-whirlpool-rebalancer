import 'dotenv/config';
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction, LAMPORTS_PER_SOL, SystemProgram, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { PriceMath, WhirlpoolContext, PDAUtil, buildWhirlpoolClient, TickUtil } from "@orca-so/whirlpools-sdk";
import { AnchorProvider, BN } from "@coral-xyz/anchor";
import { Decimal } from "decimal.js";
import axios from "axios";
import * as fs from "fs";
import { getAssociatedTokenAddressSync, getAccount, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as bs58 from "bs58";

interface Wallet {
  publicKey: PublicKey;
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]>;
}

class KeypairWallet implements Wallet {
  constructor(readonly publicKey: PublicKey, private keypair: Keypair) {}

  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof Transaction) {
      tx.partialSign(this.keypair);
      return tx as T;
    } else {
      tx.sign([this.keypair]);
      return tx as T;
    }
  }

  async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
    return Promise.all(txs.map((tx) => this.signTransaction(tx)));
  }
}

// Wallet config — load from environment variables
const TEST_WALLET_PRIVATE_KEY = process.env.TEST_WALLET_PRIVATE_KEY;
if (!TEST_WALLET_PRIVATE_KEY) {
  console.error("TEST_WALLET_PRIVATE_KEY environment variable is not set.");
  process.exit(1);
}
let testWallet: Keypair;
try {
  testWallet = Keypair.fromSecretKey(bs58.decode(TEST_WALLET_PRIVATE_KEY));
} catch (error) {
  console.error(`Failed to initialize wallet: ${error instanceof Error ? error.message : "Unknown error"}`);
  console.error("Please verify TEST_WALLET_PRIVATE_KEY is a valid base58-encoded Solana private key");
  process.exit(1);
}
const WALLET_ADDRESS_STR = process.env.WALLET_ADDRESS;
if (!WALLET_ADDRESS_STR) {
  console.error("WALLET_ADDRESS environment variable is not set.");
  process.exit(1);
}
const WALLET_ADDRESS = new PublicKey(WALLET_ADDRESS_STR);
if (!testWallet.publicKey.equals(WALLET_ADDRESS)) {
  console.error(`Private key does not match WALLET_ADDRESS: Expected ${WALLET_ADDRESS.toBase58()}, got ${testWallet.publicKey.toBase58()}`);
  process.exit(1);
}
const POOL_ADDRESS = new PublicKey("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const FEE_TIER = 3000;
const TICK_SPACING = 60;
const RANGE_PERCENT = 0.015;
const NEW_POSITION_RANGE_PERCENT = 0.01;
const BUFFER_ZONE_PERCENT = 0.002;
const POLL_INTERVAL_MS = 5000; // 5 seconds
const CONNECTION_URL = "https://api.mainnet-beta.solana.com";
const ORCA_WHIRLPOOL_PROGRAM_ID = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const JUPITER_API = "https://quote-api.jup.ag/v6/quote";
const LOG_FILE = "rebalance.log";
const LIQUIDITY_SHARE = 0.0001;
const FEE_RATE = 0.003;
const SWAP_FEE = 0.002;
const TX_FEE_SOL = 0.000005;
const MIN_GAS_RESERVE = 0.01 * LAMPORTS_PER_SOL;
const MIN_USDC_REQUIRED = 0;
const MIN_SOL_POSITION = 0.005 * LAMPORTS_PER_SOL;
const MIN_RENT_RESERVE = 0.002 * LAMPORTS_PER_SOL;
const BALANCE_USAGE_PERCENT = 0.9;

// Mainnet connection
const connection = new Connection(CONNECTION_URL, "confirmed");

// Anchor provider with test wallet
const provider = new AnchorProvider(connection, new KeypairWallet(testWallet.publicKey, testWallet), { commitment: "confirmed" });
const context = WhirlpoolContext.withProvider(provider, ORCA_WHIRLPOOL_PROGRAM_ID);
const client = buildWhirlpoolClient(context);

// Wallet state
let walletState: {
  solBalance: number;
  usdcBalance: number;
  totalFeesSol: number;
  totalFeesUsdc: number;
  rebalanceCount: number;
  lastFeeUpdate: number;
  dailyFeesSol: number;
  dailyFeesUsdc: number;
  position: { positionAddress: PublicKey; tickLower: number; tickUpper: number; feesOwed: { sol: number; usdc: number }; liquidity: BN } | null;
  lastPoolFeeGrowth: { sol: number; usdc: number } | null;
  phase: "INITIAL" | "POSITION_OPEN" | "SHUTDOWN";
} = {
  solBalance: 0,
  usdcBalance: 0,
  totalFeesSol: 0,
  totalFeesUsdc: 0,
  rebalanceCount: 0,
  lastFeeUpdate: Date.now(),
  dailyFeesSol: 0,
  dailyFeesUsdc: 0,
  position: null,
  lastPoolFeeGrowth: null,
  phase: "INITIAL",
};

// Price and APR cache
let lastPrice: { sol: number; usdc: number } = { sol: 0, usdc: 0 };
let lastPriceTime: number = 0;
let lastOrcaApr: number = 0;
let lastOrcaAprTime: number = 0;
const CACHE_DURATION_MS = 10000; // 10 seconds
const APR_CACHE_DURATION_MS = 1800000; // 30 minutes

// Log to console and file
function log(message: string, section: string = "") {
  const timestamp = new Date().toISOString();
  const prefix = section ? `[${timestamp}] ${section}: ` : `[${timestamp}] `;
  const logMessage = `${prefix}${message}\n`;
  console.log(logMessage.trim());
  fs.appendFileSync(LOG_FILE, logMessage);
}

// Fetch SOL and USDC prices
async function getPrices(): Promise<{ sol: number; usdc: number }> {
  const now = Date.now();
  if (lastPrice.sol !== 0 && lastPrice.usdc !== 0 && now - lastPriceTime < CACHE_DURATION_MS) {
    log(`Using cached prices: SOL $${lastPrice.sol.toFixed(2)}, USDC $${lastPrice.usdc.toFixed(2)}`, "Price");
    return lastPrice;
  }

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log(`Fetching SOL and USDC prices from CoinGecko (Attempt ${attempt})...`, "Price");
      const response = await axios.get(
        `https://api.coingecko.com/api/v3/simple/price?ids=solana,usd-coin&vs_currencies=usd`,
        { timeout: 5000 }
      );
      lastPrice = {
        sol: response.data.solana.usd,
        usdc: response.data["usd-coin"].usd || 1,
      };
      lastPriceTime = now;
      log(`Fetched prices: SOL $${lastPrice.sol.toFixed(2)}, USDC $${lastPrice.usdc.toFixed(2)}`, "Price");
      return lastPrice;
    } catch (error) {
      log(`CoinGecko failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Price");
      if (attempt === maxRetries) {
        log(`Using fallback prices: SOL $${lastPrice.sol || 160}, USDC $1.00`, "Price");
        return { sol: lastPrice.sol || 160, usdc: 1 };
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw new Error("Unexpected error in getPrices");
}

// Fetch Orca's estimated APR
async function getOrcaApr(): Promise<number> {
  const now = Date.now();
  if (lastOrcaApr !== 0 && now - lastOrcaAprTime < APR_CACHE_DURATION_MS) {
    log(`Using cached Orca APR: ${lastOrcaApr.toFixed(2)}%`, "APR");
    return lastOrcaApr;
  }

  try {
    log(`Fetching Orca pool APR...`, "APR");
    const response = await axios.get(`https://api.mainnet.orca.so/v1/whirlpool/list`, { timeout: 5000 });
    const pools = response.data.pools;
    const pool = pools.find((p: any) => p.address === POOL_ADDRESS.toBase58());
    if (pool && pool.apy) {
      lastOrcaApr = pool.apy * 100; // Convert to percentage
      lastOrcaAprTime = now;
      log(`Fetched Orca APR: ${lastOrcaApr.toFixed(2)}%`, "APR");
      return lastOrcaApr;
    }
    throw new Error("Orca pool or APR not found");
  } catch (error) {
    log(`Failed to fetch Orca APR: ${error instanceof Error ? error.message : "Unknown error"}`, "APR");
    const fallbackApr = 10;
    log(`Using fallback Orca APR: ${fallbackApr.toFixed(2)}%`, "APR");
    lastOrcaApr = fallbackApr;
    lastOrcaAprTime = now;
    return fallbackApr;
  }
}

// Fetch wallet SOL and USDC balances
async function getWalletBalances(): Promise<{ sol: number; usdc: number }> {
  try {
    log(`Fetching wallet balances for ${WALLET_ADDRESS.toBase58()}...`, "Balance");
    const solBalance = await connection.getBalance(WALLET_ADDRESS);
    const usdcAta = getAssociatedTokenAddressSync(USDC_MINT, WALLET_ADDRESS);
    let usdcBalance = 0;
    try {
      const usdcAccount = await getAccount(connection, usdcAta);
      usdcBalance = Number(usdcAccount.amount) / 1e6;
    } catch (error) {
      log(`No USDC ATA found or error: ${error instanceof Error ? error.message : "Unknown error"}`, "Balance");
    }
    log(`- SOL: ${(solBalance / LAMPORTS_PER_SOL).toFixed(6)} (~$${((solBalance / LAMPORTS_PER_SOL) * lastPrice.sol).toFixed(2)})`, "Balance");
    log(`- USDC: ${usdcBalance.toFixed(2)} (~$${usdcBalance.toFixed(2)})`, "Balance");
    if (solBalance < MIN_GAS_RESERVE) {
      log(`⚠️ WARNING: SOL balance below gas reserve (${(MIN_GAS_RESERVE / LAMPORTS_PER_SOL).toFixed(6)} SOL)`, "Balance");
    }
    return { sol: solBalance, usdc: usdcBalance };
  } catch (error) {
    log(`Failed to fetch wallet balances: ${error instanceof Error ? error.message : "Unknown error"}`, "Balance");
    throw error;
  }
}

// Estimate daily fees using on-chain position data
async function estimateDailyFees(): Promise<{ sol: number; usdc: number }> {
  try {
    const now = Date.now();
    const elapsedMs = now - walletState.lastFeeUpdate;
    const dayMs = 24 * 60 * 60 * 1000;

    if (elapsedMs >= dayMs) {
      walletState.dailyFeesSol = 0;
      walletState.dailyFeesUsdc = 0;
      walletState.lastFeeUpdate = now;
      log(`Reset daily fees due to 24-hour interval`, "Fees");
    }

    let feesSol = 0;
    let feesUsdc = 0;

    if (walletState.position) {
      const position = await client.getPosition(walletState.position.positionAddress);
      const positionData = position.getData();
      feesSol = Number(positionData.feeOwedA) / LAMPORTS_PER_SOL;
      feesUsdc = Number(positionData.feeOwedB) / 1e6;
      log(`Position fees: ${feesSol.toFixed(6)} SOL, ${feesUsdc.toFixed(2)} USDC`, "Fees");

      const whirlpool = await client.getPool(POOL_ADDRESS);
      const poolData = whirlpool.getData();
      const feeGrowthGlobalSol = Number(poolData.feeGrowthGlobalA) / 1e15;
      const feeGrowthGlobalUsdc = Number(poolData.feeGrowthGlobalB) / 1e15;

      if (walletState.lastPoolFeeGrowth && walletState.position) {
        const deltaSol = feeGrowthGlobalSol - walletState.lastPoolFeeGrowth.sol;
        const deltaUsdc = feeGrowthGlobalUsdc - walletState.lastPoolFeeGrowth.usdc;
        const volumeSol = deltaSol / FEE_RATE * lastPrice.sol;
        const volumeUsdc = deltaUsdc / FEE_RATE;
        const totalVolume = (volumeSol + volumeUsdc) / 2;
        const totalFeesUsd = totalVolume * FEE_RATE;
        const yourFeesUsd = totalFeesUsd * LIQUIDITY_SHARE;
        const cycleFeesUsd = yourFeesUsd * (POLL_INTERVAL_MS / dayMs);

        feesSol += (cycleFeesUsd / 2) / lastPrice.sol;
        feesUsdc += cycleFeesUsd / 2;
        log(`Estimated cycle fees: ${feesSol.toFixed(6)} SOL, ${feesUsdc.toFixed(2)} USDC`, "Fees");
      }

      walletState.lastPoolFeeGrowth = { sol: feeGrowthGlobalSol, usdc: feeGrowthGlobalUsdc };
      log(`Estimated liquidity share: ${(LIQUIDITY_SHARE * 100).toFixed(2)}%`, "Fees");
    }

    walletState.dailyFeesSol += feesSol;
    walletState.dailyFeesUsdc += feesUsdc;

    return { sol: feesSol, usdc: feesUsdc };
  } catch (error) {
    log(`Failed to estimate fees: ${error instanceof Error ? error.message : "Unknown error"}`, "Fees");
    return { sol: 0, usdc: 0 };
  }
}

// Calculate daily APR
function calculateDailyApr(dailyFeesUsd: number, initialValueUsd: number): number {
  if (initialValueUsd === 0) return 0;
  return (dailyFeesUsd / initialValueUsd) * 100;
}

// Calculate range
async function calculateRange(currentPrice: number, isNewPosition: boolean = false): Promise<{
  lowerPrice: number;
  upperPrice: number;
  lowerTick: number;
  upperTick: number;
}> {
  const rangePercent = isNewPosition ? NEW_POSITION_RANGE_PERCENT : RANGE_PERCENT;
  const lowerPrice = currentPrice * (1 - rangePercent);
  const upperPrice = currentPrice * (1 + rangePercent);
  let lowerTick = PriceMath.priceToTickIndex(new Decimal(lowerPrice), 9, 6);
  let upperTick = PriceMath.priceToTickIndex(new Decimal(upperPrice), 9, 6);
  lowerTick = Math.round(lowerTick / TICK_SPACING) * TICK_SPACING;
  upperTick = Math.round(upperTick / TICK_SPACING) * TICK_SPACING;
  if (upperTick - lowerTick < TICK_SPACING) {
    upperTick = lowerTick + TICK_SPACING;
  }
  if (lowerTick > upperTick) {
    [lowerTick, upperTick] = [upperTick, lowerTick];
  }
  return { lowerPrice, upperPrice, lowerTick, upperTick };
}

// Check for existing position
async function checkPosition(): Promise<{ positionAddress: PublicKey; tickLower: number; tickUpper: number; feesOwed: { sol: number; usdc: number }; liquidity: BN } | null> {
  try {
    log(`Checking for open positions in pool ${POOL_ADDRESS.toBase58()}...`, "Position");
    const tokenAccounts = await connection.getParsedTokenAccountsByOwner(WALLET_ADDRESS, { programId: TOKEN_PROGRAM_ID });

    for (const tokenAccount of tokenAccounts.value) {
      const mint = new PublicKey(tokenAccount.account.data.parsed.info.mint);
      const positionPda = PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, mint);

      try {
        const position = await client.getPosition(positionPda.publicKey);
        const positionData = position.getData();
        if (positionData.whirlpool.equals(POOL_ADDRESS)) {
          const feesOwed = {
            sol: Number(positionData.feeOwedA) / LAMPORTS_PER_SOL,
            usdc: Number(positionData.feeOwedB) / 1e6,
          };
          log(`Found open position: ${positionPda.publicKey.toBase58()}`, "Position");
          log(`- Range: Ticks ${positionData.tickLowerIndex} to ${positionData.tickUpperIndex}`, "Position");
          log(`- Fees owed: ${feesOwed.sol.toFixed(6)} SOL, ${feesOwed.usdc.toFixed(2)} USDC`, "Position");
          log(`- Liquidity: ${positionData.liquidity.toString()}`, "Position");
          walletState.position = {
            positionAddress: positionPda.publicKey,
            tickLower: positionData.tickLowerIndex,
            tickUpper: positionData.tickUpperIndex,
            feesOwed,
            liquidity: positionData.liquidity,
          };
          return walletState.position;
        }
      } catch (error) {
        continue;
      }
    }

    log(`No position found for wallet ${WALLET_ADDRESS.toBase58()}`, "Position");
    walletState.position = null;
    return null;
  } catch (error) {
    log(`Error checking position: ${error instanceof Error ? error.message : "Unknown error"}`, "Position");
    return null;
  }
}

// Send transaction with retries
async function sendTransactionWithRetry(transaction: Transaction, maxRetries: number = 3): Promise<string> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log(`Sending transaction (Attempt ${attempt})...`, "Transaction");
      const txId = await connection.sendRawTransaction(transaction.serialize(), {
        skipPreflight: true,
        maxRetries: 5,
      });
      await connection.confirmTransaction(txId, "confirmed");
      log(`Transaction confirmed: ${txId}`, "Transaction");
      return txId;
    } catch (error) {
      log(`Transaction attempt ${attempt} failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Transaction");
      if (attempt === maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw new Error("Unexpected error in sendTransactionWithRetry");
}

// Open a new position
async function openNewPosition(solBalance: number, usdcBalance: number): Promise<void> {
  try {
    log(`Opening new position with ±1% range...`, "Position");
    const prices = await getPrices();
    const { lowerPrice, upperPrice, lowerTick, upperTick } = await calculateRange(prices.sol, true);

    const usableSol = Math.max(0, solBalance - MIN_GAS_RESERVE - MIN_RENT_RESERVE) * BALANCE_USAGE_PERCENT;
    const solValueUsd = (usableSol / LAMPORTS_PER_SOL) * prices.sol;
    const targetValueUsd = usdcBalance > 0 ? Math.min(solValueUsd, usdcBalance * prices.usdc) : solValueUsd;
    const solAmount = usdcBalance > 0 ? Math.min(usableSol, ((targetValueUsd / 2) / prices.sol) * LAMPORTS_PER_SOL) : Math.min(usableSol, MIN_SOL_POSITION);
    const usdcAmount = Math.min(usdcBalance, (targetValueUsd / 2)) * 1e6;

    if (solAmount < MIN_SOL_POSITION || usdcAmount < MIN_USDC_REQUIRED * 1e6) {
      throw new Error(`Insufficient funds: Need ~${MIN_SOL_POSITION / LAMPORTS_PER_SOL} SOL and ~${MIN_USDC_REQUIRED} USDC, have ${(solBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL, ${usdcBalance.toFixed(2)} USDC`);
    }

    const whirlpool = await client.getPool(POOL_ADDRESS);
    const positionMintKeypair = Keypair.generate();
    const positionPda = PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, positionMintKeypair.publicKey);
    const positionTokenAccount = getAssociatedTokenAddressSync(positionMintKeypair.publicKey, WALLET_ADDRESS);

    const liquidity = new BN(10000);

    log(`Account public keys for openPosition:`, "Position");
    log(`- funder: ${WALLET_ADDRESS.toBase58()}`, "Position");
    log(`- owner: ${WALLET_ADDRESS.toBase58()}`, "Position");
    log(`- position: ${positionPda.publicKey.toBase58()}`, "Position");
    log(`- positionMint: ${positionMintKeypair.publicKey.toBase58()}`, "Position");
    log(`- positionTokenAccount: ${positionTokenAccount.toBase58()}`, "Position");
    log(`- whirlpool: ${POOL_ADDRESS.toBase58()}`, "Position");
    log(`- tokenProgram: ${TOKEN_PROGRAM_ID.toBase58()}`, "Position");
    log(`- systemProgram: ${SystemProgram.programId.toBase58()}`, "Position");
    log(`- rent: ${SYSVAR_RENT_PUBKEY.toBase58()}`, "Position");
    log(`- associatedTokenProgram: ${ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()}`, "Position");

    const openPositionIx = await context.program.instruction.openPosition(
      positionPda.bump,
      lowerTick,
      upperTick,
      {
        accounts: {
          funder: WALLET_ADDRESS,
          owner: WALLET_ADDRESS,
          position: positionPda.publicKey,
          positionMint: positionMintKeypair.publicKey,
          positionTokenAccount,
          whirlpool: POOL_ADDRESS,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        },
        signers: [positionMintKeypair, testWallet],
      }
    );

    const transaction = new Transaction().add(openPositionIx);
    transaction.feePayer = WALLET_ADDRESS;
    transaction.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    transaction.partialSign(positionMintKeypair);
    const signedTx = await provider.wallet.signTransaction(transaction);
    const txId = await sendTransactionWithRetry(signedTx);

    log(`Opened new position: ${positionPda.publicKey.toBase58()}`, "Position");
    log(`- Range: Ticks ${lowerTick} to ${upperTick} ($${lowerPrice.toFixed(2)} - $${upperPrice.toFixed(2)})`, "Position");
    log(`- Deposited: ${(solAmount / LAMPORTS_PER_SOL).toFixed(6)} SOL, ${(usdcAmount / 1e6).toFixed(2)} USDC`, "Position");
    log(`- Transaction ID: ${txId}`, "Position");

    walletState.position = {
      positionAddress: positionPda.publicKey,
      tickLower: lowerTick,
      tickUpper: upperTick,
      feesOwed: { sol: 0, usdc: 0 },
      liquidity,
    };
    walletState.solBalance -= solAmount;
    walletState.usdcBalance -= usdcAmount / 1e6;
  } catch (error) {
    log(`Failed to open position: ${error instanceof Error ? error.message : "Unknown error"}`, "Position");
    throw error;
  }
}

// Rebalance
async function rebalance(lowerTick: number, upperTick: number): Promise<void> {
  try {
    log(`Rebalancing (Event #${++walletState.rebalanceCount})...`, "Rebalance");

    if (!walletState.position) {
      throw new Error("No open position to rebalance");
    }

    const prices = await getPrices();
    const positionAddress = walletState.position.positionAddress;
    const whirlpool = await client.getPool(POOL_ADDRESS);
    const position = await client.getPosition(positionAddress);
    const positionData = position.getData();

    // Collect fees
    log(`- Collecting fees from position ${positionAddress.toBase58()}`, "Rebalance");
    const collectFeesIx = await context.program.instruction.collectFees({
      accounts: {
        whirlpool: POOL_ADDRESS,
        position: positionAddress,
        positionTokenAccount: getAssociatedTokenAddressSync(positionData.positionMint, WALLET_ADDRESS),
        tokenOwnerAccountA: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintA, WALLET_ADDRESS),
        tokenOwnerAccountB: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintB, WALLET_ADDRESS),
        tokenVaultA: whirlpool.getData().tokenVaultA,
        tokenVaultB: whirlpool.getData().tokenVaultB,
        tokenProgram: TOKEN_PROGRAM_ID,
        positionAuthority: WALLET_ADDRESS,
      },
    });

    // Close position
    log(`- Closing position ${positionAddress.toBase58()}`, "Rebalance");
    const closePositionIx = await context.program.instruction.closePosition({
      accounts: {
        positionAuthority: WALLET_ADDRESS,
        receiver: WALLET_ADDRESS,
        position: positionAddress,
        positionMint: positionData.positionMint,
        positionTokenAccount: getAssociatedTokenAddressSync(positionData.positionMint, WALLET_ADDRESS),
        tokenProgram: TOKEN_PROGRAM_ID,
      },
    });

    const feeTx = new Transaction().add(collectFeesIx, closePositionIx);
    feeTx.feePayer = WALLET_ADDRESS;
    feeTx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    const signedFeeTx = await provider.wallet.signTransaction(feeTx);
    const feeTxId = await sendTransactionWithRetry(signedFeeTx);

    const feesOwed = {
      sol: Number(positionData.feeOwedA) / LAMPORTS_PER_SOL,
      usdc: Number(positionData.feeOwedB) / 1e6,
    };
    const feesUsd = feesOwed.sol * prices.sol + feesOwed.usdc;
    log(`- Harvested fees: ${feesOwed.sol.toFixed(6)} SOL, ${feesOwed.usdc.toFixed(2)} USDC (~$${feesUsd.toFixed(2)})`, "Rebalance");
    log(`- Fee/Close Transaction ID: ${feeTxId}`, "Rebalance");

    walletState.totalFeesSol += feesOwed.sol;
    walletState.totalFeesUsdc += feesOwed.usdc;
    walletState.position = null;

    // Update balances
    const { sol: newSolBalance, usdc: newUsdcBalance } = await getWalletBalances();
    walletState.solBalance = newSolBalance;
    walletState.usdcBalance = newUsdcBalance;

    // Swap to ~50/50 ratio
    const usableSol = Math.max(0, walletState.solBalance - MIN_GAS_RESERVE) * BALANCE_USAGE_PERCENT;
    const solValueUsd = (usableSol / LAMPORTS_PER_SOL) * prices.sol;
    const targetValueUsd = Math.min(solValueUsd, walletState.usdcBalance);
    const targetSolUsd = targetValueUsd / 2;
    const currentSolUsd = (walletState.solBalance / LAMPORTS_PER_SOL) * prices.sol;
    let swapFeeUsd = 0;

    if (Math.abs(currentSolUsd - targetSolUsd) > 0.1) {
      const isSolHeavy = currentSolUsd > targetSolUsd;
      const swapAmountUsd = Math.abs(currentSolUsd - targetSolUsd) * 0.95;
      let inputMint: PublicKey, outputMint: PublicKey, inputAmount: BN;

      if (isSolHeavy) {
        inputMint = SOL_MINT;
        outputMint = USDC_MINT;
        inputAmount = new BN((swapAmountUsd / prices.sol) * LAMPORTS_PER_SOL);
      } else {
        inputMint = USDC_MINT;
        outputMint = SOL_MINT;
        inputAmount = new BN(swapAmountUsd * 1e6);
      }

      log(`- Fetching swap quote from Jupiter...`, "Rebalance");
      const quoteResponse = await axios.get(JUPITER_API, {
        params: {
          inputMint: inputMint.toBase58(),
          outputMint: outputMint.toBase58(),
          amount: inputAmount.toString(),
          slippageBps: 50,
        },
      });
      const quote = quoteResponse.data;

      const swapTxResponse = await axios.post("https://quote-api.jup.ag/v6/swap", {
        quoteResponse: quote,
        userPublicKey: WALLET_ADDRESS.toBase58(),
        wrapAndUnwrapSol: true,
      });
      const swapTx = VersionedTransaction.deserialize(Buffer.from(swapTxResponse.data.swapTransaction, "base64"));
      const signedSwapTx = await provider.wallet.signTransaction(swapTx);
      const swapTxId = await connection.sendRawTransaction(signedSwapTx.serialize(), {
        skipPreflight: true,
        maxRetries: 5,
      });
      await connection.confirmTransaction(swapTxId, "confirmed");

      const outputAmount = isSolHeavy ? quote.outAmount / 1e6 : quote.outAmount / LAMPORTS_PER_SOL;
      swapFeeUsd = swapAmountUsd * SWAP_FEE;
      log(`- Swapped ${swapAmountUsd.toFixed(2)} ${isSolHeavy ? "SOL" : "USDC"} to ${outputAmount.toFixed(6)} ${isSolHeavy ? "USDC" : "SOL"} (0.2% fee: $${swapFeeUsd.toFixed(2)})`, "Rebalance");
      log(`- Swap Transaction ID: ${swapTxId}`, "Rebalance");

      walletState.solBalance = isSolHeavy ? walletState.solBalance - inputAmount.toNumber() : walletState.solBalance + quote.outAmount;
      walletState.usdcBalance = isSolHeavy ? walletState.usdcBalance + (quote.outAmount / 1e6) : walletState.usdcBalance - swapAmountUsd;
    }

    await openNewPosition(walletState.solBalance, walletState.usdcBalance);

    const txFeeUsd = 3 * TX_FEE_SOL * prices.sol;
    const totalRebalanceCostUsd = swapFeeUsd + txFeeUsd;
    log(`- Total rebalancing cost: $${totalRebalanceCostUsd.toFixed(4)} (Swap: $${swapFeeUsd.toFixed(2)}, Tx: $${txFeeUsd.toFixed(4)})`, "Rebalance");
  } catch (error) {
    log(`Rebalancing failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Rebalance");
    throw error;
  }
}

// Shutdown function
async function shutdown(): Promise<void> {
  try {
    log(`Initiating shutdown: Closing position and harvesting yield...`, "Shutdown");

    if (!walletState.position) {
      log(`No open position to close.`, "Shutdown");
      return;
    }

    const positionAddress = walletState.position.positionAddress;
    const whirlpool = await client.getPool(POOL_ADDRESS);
    const position = await client.getPosition(positionAddress);
    const positionData = position.getData();

    const tickArrayLower = PDAUtil.getTickArray(ORCA_WHIRLPOOL_PROGRAM_ID, POOL_ADDRESS, TickUtil.getStartTickIndex(positionData.tickLowerIndex, TICK_SPACING)).publicKey;
    const tickArrayUpper = PDAUtil.getTickArray(ORCA_WHIRLPOOL_PROGRAM_ID, POOL_ADDRESS, TickUtil.getStartTickIndex(positionData.tickUpperIndex, TICK_SPACING)).publicKey;

    log(`Collecting fees from position ${positionAddress.toBase58()}`, "Shutdown");
    const collectFeesIx = await context.program.instruction.collectFees({
      accounts: {
        whirlpool: POOL_ADDRESS,
        position: positionAddress,
        positionTokenAccount: getAssociatedTokenAddressSync(positionData.positionMint, WALLET_ADDRESS),
        tokenOwnerAccountA: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintA, WALLET_ADDRESS),
        tokenOwnerAccountB: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintB, WALLET_ADDRESS),
        tokenVaultA: whirlpool.getData().tokenVaultA,
        tokenVaultB: whirlpool.getData().tokenVaultB,
        tokenProgram: TOKEN_PROGRAM_ID,
        positionAuthority: WALLET_ADDRESS,
      },
    });

    log(`Withdrawing liquidity from position ${positionAddress.toBase58()}`, "Shutdown");
    const withdrawLiquidityIx = await context.program.instruction.decreaseLiquidity(
      positionData.liquidity,
      new BN(0),
      new BN(0),
      {
        accounts: {
          whirlpool: POOL_ADDRESS,
          position: positionAddress,
          positionTokenAccount: getAssociatedTokenAddressSync(positionData.positionMint, WALLET_ADDRESS),
          tokenOwnerAccountA: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintA, WALLET_ADDRESS),
          tokenOwnerAccountB: getAssociatedTokenAddressSync(whirlpool.getData().tokenMintB, WALLET_ADDRESS),
          tokenVaultA: whirlpool.getData().tokenVaultA,
          tokenVaultB: whirlpool.getData().tokenVaultB,
          tickArrayLower,
          tickArrayUpper,
          tokenProgram: TOKEN_PROGRAM_ID,
          positionAuthority: WALLET_ADDRESS,
        },
      }
    );

    log(`Closing position ${positionAddress.toBase58()}`, "Shutdown");
    const closePositionIx = await context.program.instruction.closePosition({
      accounts: {
        positionAuthority: WALLET_ADDRESS,
        receiver: WALLET_ADDRESS,
        position: positionAddress,
        positionMint: positionData.positionMint,
        positionTokenAccount: getAssociatedTokenAddressSync(positionData.positionMint, WALLET_ADDRESS),
        tokenProgram: TOKEN_PROGRAM_ID,
      },
    });

    const shutdownTx = new Transaction().add(collectFeesIx, withdrawLiquidityIx, closePositionIx);
    shutdownTx.feePayer = WALLET_ADDRESS;
    shutdownTx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    const signedShutdownTx = await provider.wallet.signTransaction(shutdownTx);
    const shutdownTxId = await sendTransactionWithRetry(signedShutdownTx);

    const feesOwed = {
      sol: Number(positionData.feeOwedA) / LAMPORTS_PER_SOL,
      usdc: Number(positionData.feeOwedB) / 1e6,
    };
    const prices = await getPrices();
    const feesUsd = feesOwed.sol * prices.sol + feesOwed.usdc;
    log(`Harvested fees: ${feesOwed.sol.toFixed(6)} SOL, ${feesOwed.usdc.toFixed(2)} USDC (~$${feesUsd.toFixed(2)})`, "Shutdown");
    log(`Position closed. Transaction ID: ${shutdownTxId}`, "Shutdown");

    walletState.position = null;
    const { sol, usdc } = await getWalletBalances();
    walletState.solBalance = sol;
    walletState.usdcBalance = usdc;
    log(`Final wallet balances: ${(walletState.solBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL, ${walletState.usdcBalance.toFixed(2)} USDC`, "Shutdown");
  } catch (error) {
    log(`Shutdown failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Shutdown");
    throw error;
  }
}

// Main test mode loop
async function testMode() {
  log(`Starting beta production mode with test wallet ${WALLET_ADDRESS.toBase58()}...`, "Setup");

  let prices: { sol: number; usdc: number };
  try {
    prices = await getPrices();
    walletState.solBalance = (await getWalletBalances()).sol;
    walletState.usdcBalance = (await getWalletBalances()).usdc;
    walletState.position = await checkPosition();
  } catch (error) {
    log(`Setup failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Setup");
    return;
  }

  let lowerPrice: number, upperPrice: number, lowerTick: number, tickUpper: number;
  if (walletState.position) {
    const range = await calculateRange(prices.sol);
    lowerPrice = range.lowerPrice;
    upperPrice = range.upperPrice;
    lowerTick = walletState.position.tickLower;
    tickUpper = walletState.position.tickUpper;
    walletState.phase = "POSITION_OPEN";
  } else {
    const range = await calculateRange(prices.sol, true);
    lowerPrice = range.lowerPrice;
    upperPrice = range.upperPrice;
    lowerTick = range.lowerTick;
    tickUpper = range.upperTick;
  }

  setInterval(async () => {
    try {
      log("=== Monitoring Cycle ===", "Monitor");

      // Step 1: Fetch prices
      prices = await getPrices();
      log(`Current prices: SOL $${prices.sol.toFixed(2)}, USDC $${prices.usdc.toFixed(2)}`, "Monitor");

      // Step 2: Fetch wallet balances
      const { sol, usdc } = await getWalletBalances();
      walletState.solBalance = sol;
      walletState.usdcBalance = usdc;

      // Step 3: Check position only if none is known or in INITIAL/SHUTDOWN
      let position = walletState.position;
      if (!position || walletState.phase === "INITIAL" || walletState.phase === "SHUTDOWN") {
        position = await checkPosition();
      }

      // Step 4: Calculate range and buffer zone
      const range = await calculateRange(prices.sol);
      log(`Calculated ±1.5% range: $${range.lowerPrice.toFixed(2)} - $${range.upperPrice.toFixed(2)}`, "Monitor");
      log(`Ticks: ${range.lowerTick} to ${range.upperTick}`, "Monitor");
      const bufferLower = lowerPrice * (1 + BUFFER_ZONE_PERCENT);
      const bufferUpper = upperPrice * (1 - BUFFER_ZONE_PERCENT);
      log(`Buffer zone: $${bufferLower.toFixed(2)} - $${bufferUpper.toFixed(2)}`, "Monitor");

      // Step 5: Calculate performance metrics
      const initialValueUsd = (walletState.solBalance / LAMPORTS_PER_SOL) * prices.sol + walletState.usdcBalance;
      const { sol: cycleFeesSol, usdc: cycleFeesUsdc } = await estimateDailyFees();
      walletState.totalFeesSol += cycleFeesSol;
      walletState.totalFeesUsdc += cycleFeesUsdc;
      const totalFeesUsd = walletState.totalFeesSol * prices.sol + walletState.totalFeesUsdc;
      const dailyFeesUsd = walletState.dailyFeesSol * prices.sol + walletState.dailyFeesUsdc;
      const dailyApr = calculateDailyApr(dailyFeesUsd, initialValueUsd);
      const orcaApr = await getOrcaApr();
      const totalLpBalanceUsd = (walletState.solBalance / LAMPORTS_PER_SOL) * prices.sol + walletState.usdcBalance + totalFeesUsd;
      const pendingYieldUsd = position ? (position.feesOwed.sol * prices.sol + position.feesOwed.usdc) : 0;

      log("Performance metrics:", "Monitor");
      log(`- Wallet balances: ${(walletState.solBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL, ${walletState.usdcBalance.toFixed(2)} USDC`, "Monitor");
      log(`- Position status: ${position ? `Open (${position.positionAddress.toBase58()})` : "Closed"}`, "Monitor");
      log(`- Total LP balance: $${totalLpBalanceUsd.toFixed(2)}`, "Monitor");
      log(`- Pending yield: ${position ? `${position.feesOwed.sol.toFixed(6)} SOL, ${position.feesOwed.usdc.toFixed(2)} USDC (~$${pendingYieldUsd.toFixed(2)})` : "0.000000 SOL, 0.00 USDC (~$0.00)"}`, "Monitor");
      log(`- Total fees harvested: ${walletState.totalFeesSol.toFixed(6)} SOL, ${walletState.totalFeesUsdc.toFixed(2)} USDC (~$${totalFeesUsd.toFixed(2)})`, "Monitor");
      log(`- Estimated daily fees: ${walletState.dailyFeesSol.toFixed(6)} SOL, ${walletState.dailyFeesUsdc.toFixed(2)} USDC (~$${dailyFeesUsd.toFixed(2)})`, "Monitor");
      log(`- Estimated daily APR: ${dailyApr.toFixed(4)}%`, "Monitor");
      log(`- Orca estimated APR: ${orcaApr.toFixed(2)}% (annual)`, "Monitor");

      // Step 6: Phase logic
      if (walletState.phase === "INITIAL") {
        log(`Initial phase: Data collected. Moving to POSITION_OPEN phase.`, "Monitor");
        walletState.phase = "POSITION_OPEN";
      } else if (walletState.phase === "POSITION_OPEN") {
        if (!position) {
          log(`No open position. Opening new position...`, "Monitor");
          await openNewPosition(walletState.solBalance, walletState.usdcBalance);
          const newRange = await calculateRange(prices.sol, true);
          lowerPrice = newRange.lowerPrice;
          upperPrice = newRange.upperPrice;
          lowerTick = newRange.lowerTick;
          tickUpper = newRange.upperTick;
        } else {
          log(`Monitoring existing position: ${position.positionAddress.toBase58()}`, "Monitor");
          if (prices.sol <= bufferLower || prices.sol >= bufferUpper) {
            log(`🚨 Price in buffer zone! Rebalancing triggered.`, "Monitor");
            await rebalance(lowerTick, tickUpper);
            const newRange = await calculateRange(prices.sol);
            lowerPrice = newRange.lowerPrice;
            upperPrice = newRange.upperPrice;
            lowerTick = newRange.lowerTick;
            tickUpper = newRange.upperTick;
          } else {
            log(`Price within range. No rebalancing needed.`, "Monitor");
            log(`Distance from buffer zone: ${(prices.sol - bufferLower).toFixed(2)} USD (lower) / ${(bufferUpper - prices.sol).toFixed(2)} USD (upper)`, "Monitor");
          }
        }
      } else if (walletState.phase === "SHUTDOWN") {
        log(`Shutdown phase: Closing position and exiting...`, "Monitor");
        await shutdown();
        log(`Script shutdown complete. Exiting.`, "Monitor");
        process.exit(0);
      }

      log("=====================", "Monitor");
    } catch (error) {
      log(`Monitoring cycle failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Monitor");
    }
  }, POLL_INTERVAL_MS);
}

// Run test mode
testMode().catch((error) => log(`Test mode failed: ${error instanceof Error ? error.message : "Unknown error"}`, "Setup"));

// Handle Ctrl+C for shutdown
process.on("SIGINT", async () => {
  log(`Received SIGINT. Initiating shutdown...`, "System");
  walletState.phase = "SHUTDOWN";
});