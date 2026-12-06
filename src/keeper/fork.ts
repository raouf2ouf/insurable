// The deep showcase: a real Base Morpho loan, replayed on an anvil fork from the block before it crossed 80% LTV on 2026-12-03.
// The fork carries the real loan, the real Morpho market and the real Uniswap pools. The BTC price path is the real Chainlink
// rounds (data/replay), pushed into a replay feed installed at the Chainlink proxy address (the one mock, labelled).
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createPublicClient, createTestClient, createWalletClient, http, parseAbi, type Abi, type Hex, encodeFunctionData,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ROOT, config, need } from "../config.js";
import { artifact } from "../evm/chains.js";
import { MORPHO_ABI, RESCUE } from "../underwriter/loan.js";
import { CBBTC_USDC_MARKET, LOAN_BORROWER } from "../demo/buyers.js";

export const FEED = "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F" as const;
export const REPLAYER = "0x000000000000000000000000000000000000dEaD" as const;
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf" as const;
export const MARKET = {
  loanToken: USDC, collateralToken: CBBTC, oracle: "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9" as Hex,
  irm: "0x46415998764C29aB2a25CbeA6254146D50D22687" as Hex, lltv: 860000000000000000n,
};
const QUOTER_V2 = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a" as const; // Uniswap v3 QuoterV2 on Base
const SWAP_ROUTER_02 = "0x2626664c2603336E57B271c5C0b26F421741e481" as const;
const V4_POOL_MANAGER = "0x498581fF718922c3f8e6A244956aF099B2652b2b" as const;
const WETH = "0x4200000000000000000000000000000000000006" as const;

// anvil's published dev accounts (no value anywhere)
const AGENT_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const KEEPER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const OUTSIDER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const; // anvil account 2

export interface Round {
  roundId: string;
  answer: string;
  startedAt: number;
  updatedAt: number;
}

export function loadRounds(): { rounds: Round[]; crossedBlock: number; liquidationBlock: number } {
  return JSON.parse(readFileSync(resolve(ROOT, "data/replay/btc-usd-base-2026-12-03.json"), "utf8"));
}

let anvil: ChildProcess | null = null;

/** Starts anvil forking Base at `block`. Reads go to BASE_RPC_URL (archive, read-only); nothing is ever sent to mainnet. */
export async function startFork(block: number): Promise<void> {
  if (anvil) return;
  const port = new URL(config.evm.rpcUrl).port || "8546";
  const url = need("BASE_RPC_URL");
  const bin = process.env.ANVIL_BIN ?? `${process.env.HOME}/.foundry/bin/anvil`;
  anvil = spawn(bin, ["--fork-url", url, "--fork-block-number", String(block), "--port", port, "--chain-id", "8453"], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  anvil.stderr?.on("data", (d) => (err += String(d).split(url).join("<rpc>")));
  anvil.on("exit", (code) => { if (code) err += ` (exit ${code})`; });
  process.on("exit", stopFork);
  let last = "";
  for (let i = 0; i < 120; i++) {
    if (err.includes("exit")) throw new Error(`anvil: ${err.slice(0, 300)}`);
    try {
      const r = await fetch(config.evm.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
      if (r.ok) return;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = String((e as Error).cause ?? e).slice(0, 120);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`anvil fork did not start at ${config.evm.rpcUrl}: ${last} ${err.slice(0, 200)}`);
}

export function stopFork() {
  if (anvil && !anvil.killed) anvil.kill("SIGTERM");
  anvil = null;
}

const transport = () => http(config.evm.rpcUrl, { timeout: 60_000 });
export const forkPub = () => createPublicClient({ transport: transport() });
const test = () => createTestClient({ mode: "anvil", transport: transport() });
const wallet = (key: Hex) => createWalletClient({ account: privateKeyToAccount(key), transport: transport(), chain: { id: 8453, name: "base-fork", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.evm.rpcUrl] } } } });

async function asImpersonated(from: Hex, to: Hex, data: Hex): Promise<Hex> {
  const t = test();
  await t.setBalance({ address: from, value: 10n ** 18n });
  await t.impersonateAccount({ address: from });
  const hash = await t.request({ method: "eth_sendTransaction", params: [{ from, to, data }] } as never) as Hex;
  await forkPub().waitForTransactionReceipt({ hash });
  await t.stopImpersonatingAccount({ address: from });
  return hash;
}

export interface LoanDemo {
  rescue: Hex;
  agent: Hex;
  keeper: Hex;
}

/** Deploys the rescue contract on the fork and installs the replay feed with the last real round before the crossing. */
export async function setupLoanDemo(): Promise<LoanDemo> {
  const a = artifact("RescueRight");
  const ag = wallet(AGENT_KEY);
  const kp = privateKeyToAccount(KEEPER_KEY);
  const hash = await ag.deployContract({
    abi: a.abi, bytecode: a.bytecode,
    args: [ag.account.address, kp.address, config.evm.morpho, [SWAP_ROUTER_02, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", V4_POOL_MANAGER, WETH]],
  });
  const rescue = (await forkPub().waitForTransactionReceipt({ hash })).contractAddress!;
  const rf = artifact("ReplayFeed");
  await test().setCode({ address: FEED, bytecode: rf.deployedBytecode });
  const { rounds } = loadRounds();
  await pushRound(rounds[0], false);
  return { rescue, agent: ag.account.address, keeper: kp.address };
}

export async function pushRound(r: Round, warp = true): Promise<Hex> {
  if (warp) {
    const now = (await forkPub().getBlock()).timestamp;
    if (BigInt(r.updatedAt) > now) await test().setNextBlockTimestamp({ timestamp: BigInt(r.updatedAt) });
  }
  const data = encodeFunctionData({ abi: artifact("ReplayFeed").abi, functionName: "push", args: [BigInt(r.roundId), BigInt(r.answer), BigInt(r.startedAt), BigInt(r.updatedAt)] });
  return asImpersonated(REPLAYER, FEED, data);
}

/** The borrower's two signatures, simulated on the fork by impersonation: authorize the rescue contract in Morpho. */
export async function authorizeAsBorrower(rescue: Hex): Promise<Hex> {
  const data = encodeFunctionData({ abi: MORPHO_ABI, functionName: "setAuthorization", args: [rescue, true] });
  return asImpersonated(LOAN_BORROWER, config.evm.morpho, data);
}

export async function setCover(rescue: Hex, policySerial: number, termDays: number): Promise<Hex> {
  const ag = wallet(AGENT_KEY);
  const now = (await forkPub().getBlock()).timestamp;
  const hash = await ag.writeContract({
    address: rescue, abi: artifact("RescueRight").abi, functionName: "setCover", chain: null,
    args: [MARKET, LOAN_BORROWER, { triggerBps: RESCUE.triggerLtv * 100, maxAfterBps: RESCUE.maxAfterLtv * 100, minAfterBps: RESCUE.minAfterLtv * 100, feeBps: RESCUE.feeBps, maxSlippageBps: RESCUE.maxSlippageBps, expiry: now + BigInt(termDays * 86400), policyId: BigInt(policySerial) }],
  });
  await forkPub().waitForTransactionReceipt({ hash });
  return hash;
}

export async function ltvBps(rescue: Hex): Promise<number> {
  return Number(await forkPub().readContract({ address: rescue, abi: artifact("RescueRight").abi, functionName: "ltvBps", args: [MARKET, LOAN_BORROWER] }));
}

async function position() {
  const p = forkPub();
  const [pos, mkt, price] = await Promise.all([
    p.readContract({ address: config.evm.morpho, abi: MORPHO_ABI, functionName: "position", args: [CBBTC_USDC_MARKET, LOAN_BORROWER] }),
    p.readContract({ address: config.evm.morpho, abi: MORPHO_ABI, functionName: "market", args: [CBBTC_USDC_MARKET] }),
    p.readContract({ address: MARKET.oracle, abi: parseAbi(["function price() view returns (uint256)"]), functionName: "price" }),
  ]);
  const [, shares, coll] = pos;
  const [, , tba, tbs] = mkt;
  const debt = (shares * (tba + 1n) + tbs + 1_000_000n - 1n) / (tbs + 1_000_000n);
  return { debt, coll, price };
}

/** The borrower's equity in USDC units at the oracle price: collateral in Morpho plus cbBTC in the wallet (sweeps land there), minus debt. */
export async function borrowerEquity(): Promise<bigint> {
  const { debt, coll, price } = await position();
  const wallet = await forkPub().readContract({ address: CBBTC, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [LOAN_BORROWER] });
  return ((coll + wallet) * price) / 10n ** 36n - debt;
}

const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const SPLIT = [{ fee: 500, share: 60n }, { fee: 3000, share: 40n }];

async function quote(sell: bigint): Promise<bigint> {
  let out = 0n;
  let left = sell;
  for (let i = 0; i < SPLIT.length; i++) {
    const amt = i === SPLIT.length - 1 ? left : (sell * SPLIT[i].share) / 100n;
    left -= amt;
    const r = await forkPub().simulateContract({ address: QUOTER_V2, abi: QUOTER_ABI, functionName: "quoteExactInputSingle", args: [{ tokenIn: CBBTC, tokenOut: USDC, amountIn: amt, fee: SPLIT[i].fee, sqrtPriceLimitX96: 0n }] });
    out += r.result[0];
  }
  return out;
}

export interface RescuePlan {
  repay: bigint;
  sell: bigint;
  quoted: bigint;
  lossBps: number;
  iterations: number;
}

/** Sizes the rescue to the target LTV from live Uniswap quotes: R = (D - t C p) / (1 - t k), k = (1 + fee) / (1 - loss). */
export async function planRescue(): Promise<RescuePlan> {
  const { debt, coll, price } = await position();
  const t = BigInt(RESCUE.targetLtv) * 100n; // bps
  const fee = BigInt(RESCUE.feeBps);
  let lossBps = 100n;
  let repay = 0n, sell = 0n, quoted = 0n;
  let i = 0;
  for (; i < 4; i++) {
    const k = ((10_000n + fee) * 10n ** 18n) / (10_000n - lossBps - 20n); // 0.2% margin
    const value = (coll * price) / 10n ** 36n;
    repay = ((debt - (value * t) / 10_000n) * 10n ** 18n) / (10n ** 18n - (t * k) / 10_000n);
    sell = (((repay * k) / 10n ** 18n) * 10n ** 36n) / price + 1n;
    quoted = await quote(sell);
    const fair = (sell * price) / 10n ** 36n;
    const newLoss = ((fair - quoted) * 10_000n) / fair;
    if (newLoss <= lossBps) { lossBps = newLoss; if (quoted * 10_000n >= repay * (10_000n + fee)) break; }
    lossBps = newLoss + 5n;
  }
  return { repay, sell, quoted, lossBps: Number(lossBps), iterations: i + 1 };
}

export async function executeRescue(rescue: Hex, plan: RescuePlan): Promise<{ hash: Hex; fee: bigint; ltvAfter: number }> {
  const kp = wallet(KEEPER_KEY);
  const sales = SPLIT.map((s, i) => ({
    amount: i === SPLIT.length - 1 ? plan.sell - (plan.sell * SPLIT[0].share) / 100n : (plan.sell * s.share) / 100n,
    hops: [{ venue: 0, tokenOut: USDC, param: s.fee, param2: 0, target: "0x0000000000000000000000000000000000000000" as Hex }],
  }));
  const abi = artifact("RescueRight").abi as Abi;
  const sim = await forkPub().simulateContract({ account: kp.account, address: rescue, abi, functionName: "deleverage", args: [MARKET, LOAN_BORROWER, plan.repay, sales] });
  const hash = await kp.writeContract({ ...sim.request, chain: null } as never);
  await forkPub().waitForTransactionReceipt({ hash });
  return { hash, fee: sim.result as bigint, ltvAfter: await ltvBps(rescue) };
}

/** An outside liquidator tries the borrower at the current price: on the rescued loan Morpho refuses. */
export async function tryOutsideLiquidation(): Promise<{ ok: boolean; reason: string }> {
  try {
    await forkPub().simulateContract({
      account: OUTSIDER, address: config.evm.morpho,
      abi: parseAbi(["function liquidate((address,address,address,address,uint256) mp, address borrower, uint256 seized, uint256 repaidShares, bytes data) returns (uint256, uint256)"]),
      functionName: "liquidate", args: [[MARKET.loanToken, MARKET.collateralToken, MARKET.oracle, MARKET.irm, MARKET.lltv], LOAN_BORROWER, 10n ** 6n, 0n, "0x"],
    });
    return { ok: true, reason: "liquidatable" };
  } catch (e) {
    const m = (e as Error).message;
    return { ok: false, reason: m.includes("position is healthy") ? "position is healthy" : m.split("\n")[0].slice(0, 120) };
  }
}

export { position as loanPosition };

/** anvil snapshots: a replay can start again from the same fork state (a snapshot id is used up by its revert). */
export const snapshotFork = () => test().snapshot();
export async function revertFork(id: `0x${string}`) { await test().revert({ id }); }
