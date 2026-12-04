// The agent's DeFi action on Hedera: it decides how much of its free HBAR reserve to hold in USDC and swaps it on SaucerSwap V2.
// The model proposes the share and says why; code bounds it (at most 50% of the free reserve, at most the size the live quote
// fills within 2% of the pool's small-size price), sets the minimum output from the quote, and sends the swap.
//
//   npx tsx src/hedera/reserve-swap.ts                      dry run: read-only quotes + the model's decision + the calldata
//   NETWORK=testnet npx tsx src/hedera/reserve-swap.ts --execute    the swap itself (needs the testnet agent account in .env)
import { z } from "zod";
import { createPublicClient, encodeFunctionData, encodePacked, http, parseAbi, type Hex } from "viem";
import { ContractExecuteTransaction, ContractId, Hbar, HbarUnit, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import { config } from "../config.js";
import { ask } from "../model/index.js";
import { binance } from "../data/sources.js";
import { realizedVol } from "../engine/backtest.js";
import { book } from "../underwriter/book.js";
import { SAUCERSWAP_TESTNET, longZero } from "./saucerswap-check.js";

const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const RELAY = process.env.HEDERA_TESTNET_RELAY ?? "https://testnet.hashio.io/api";
const USDC = SAUCERSWAP_TESTNET.tokens.USDC; // 0.0.5449, pinned by id (see saucerswap-check.ts)
const FEE = 3000; // the only WHBAR/USDC tier with depth on testnet (pre-flight, 2026-12-03)
const MAX_SHARE = 0.5;
const MAX_HBAR = 180; // hard cap on one swap, set by the manager for the first testnet swap
const MAX_IMPACT = 0.02;
const MIN_OUT_SLIPPAGE = 0.005;

const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
// SaucerSwap V2 SwapRouter = Uniswap v3 periphery SwapRouter: exactInput with a deadline, multicall, refundETH (HBAR in as msg.value)
const ROUTER_ABI = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function refundETH() payable",
]);

export const ReserveDecision = z.object({
  shareToUsdc: z.number().describe("share of the FREE reserve (not locked in policies) to swap from HBAR to USDC, 0 to 0.5"),
  reason: z.string().describe("two sentences: why this share, naming the numbers you used"),
});

const SYSTEM = `You manage the free reserve of an insurance agent on Hedera. Every written policy already holds its full payout in HBAR, so the free reserve is what backs new cover. If HBAR falls, the agent's capacity to write new cover in USD falls with it. Holding part of the free reserve in USDC keeps capacity steady; holding HBAR keeps the reserve in the asset payouts are made in. Decide the share of the free reserve to swap from HBAR to USDC on SaucerSwap now, between 0 and 0.5. Use the numbers given: HBAR volatility, how much of the book is written, the swap's price impact at each size. Code caps the size at what fills within 2% of the pool's price and sets the minimum output. Be terse.`;

async function mirror<T>(path: string): Promise<T> {
  const r = await fetch(`${MIRROR}${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`mirror ${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

const pub = createPublicClient({ transport: http(RELAY, { timeout: 30_000 }) });

async function quote(quoter: Hex, hbar: number): Promise<number> {
  const q = await pub.simulateContract({
    address: quoter, abi: QUOTER_ABI, functionName: "quoteExactInputSingle",
    args: [{ tokenIn: longZero(SAUCERSWAP_TESTNET.whbarToken), tokenOut: longZero(USDC), amountIn: BigInt(Math.round(hbar * 1e8)), fee: FEE, sqrtPriceLimitX96: 0n }],
  });
  return Number(q.result[0]) / 1e6;
}

/** The largest size the pool fills within MAX_IMPACT of its 1-HBAR price (bisection on live quotes). */
async function maxSize(quoter: Hex, upTo: number): Promise<{ hbar: number; unit: number }> {
  const unit = await quote(quoter, 1);
  let lo = 0, hi = upTo;
  for (let i = 0; i < 12 && hi - lo > 1; i++) {
    const mid = (lo + hi) / 2;
    const impact = 1 - (await quote(quoter, mid)) / (mid * unit);
    if (impact <= MAX_IMPACT) lo = mid; else hi = mid;
  }
  return { hbar: Math.floor(lo), unit };
}

async function main() {
  const execute = process.argv.includes("--execute");
  if (execute && config.network !== "testnet") throw new Error("--execute runs on Hedera testnet only (NETWORK=testnet)");
  const { party } = await import("./accounts.js");
  let agentId: string | undefined;
  let agentEvm: Hex | undefined;
  try {
    ({ id: agentId, evm: agentEvm } = party("agent"));
    if (config.network !== "testnet") agentId = agentEvm = undefined; // the local node's agent is not on testnet
  } catch {
    agentId = undefined;
  }
  const quoter = (await mirror<{ evm_address: Hex }>(`/contracts/${SAUCERSWAP_TESTNET.quoter}`)).evm_address;

  // the free reserve: the agent's HBAR minus what its open policies hold (they hold their caps in their own contracts, so the
  // agent balance is already free); without a testnet account yet, a planning figure stands in, labelled as such
  const reserveArg = process.argv.find((a) => a.startsWith("--reserve="));
  const reserveHbar = agentId
    ? ((await mirror<{ balance: { balance: number } }>(`/accounts/${agentId}`)).balance.balance / 1e8)
    : Number(reserveArg?.split("=")[1] ?? 1000);
  const keepForFees = 20;
  const free = Math.max(0, reserveHbar - keepForFees);

  const hbar = await binance("HBARUSDT", "1d", Math.floor(Date.now() / 1000) - 120 * 86400);
  const vol = realizedVol(hbar.points.slice(-30), 86400);
  const spot = hbar.points[hbar.points.length - 1].v;
  const active = (await book()).filter((p) => p.status === "active");
  const ladder = [];
  for (const h of [Math.min(10, free), free * 0.1, free * 0.25, free * 0.5].filter((x) => x > 0)) {
    const out = await quote(quoter, h);
    ladder.push({ hbarIn: Math.round(h), usdcOut: Math.round(out * 100) / 100 });
  }
  const cap = await maxSize(quoter, free * MAX_SHARE);

  const facts = {
    freeReserveHbar: Math.round(free), reserveSource: agentId ? `mirror node, account ${agentId}` : "planning figure (no testnet agent account yet)",
    hbarUsdReal: spot, hbarVol30dAnnualized: Math.round(vol * 100) / 100,
    poolPriceUsdcPerHbar: cap.unit, poolNote: "testnet pool price, unrelated to the real HBAR price",
    quotes: ladder, maxSizeWithin2pct: cap.hbar,
    book: { activePolicies: active.length, coverUsd: Math.round(active.reduce((a, p) => a + p.coverUsd, 0)) },
  };
  console.log("facts:", JSON.stringify(facts));

  const d = await ask({ purpose: "reserve split", system: SYSTEM, prompt: JSON.stringify(facts), schema: ReserveDecision });
  const share = Math.min(MAX_SHARE, Math.max(0, d.value.shareToUsdc));
  const amount = Math.min(Math.floor(free * share), cap.hbar, MAX_HBAR);
  console.log(`model: swap ${(d.value.shareToUsdc * 100).toFixed(0)}% of the free reserve — ${d.value.reason}`);
  const why = amount === MAX_HBAR && free * share > MAX_HBAR ? `cut to the ${MAX_HBAR} HBAR hard cap` : free * share > cap.hbar ? `cut to the ${cap.hbar} HBAR the pool fills within 2%` : "within the 2% impact limit";
  console.log(`code: ${share !== d.value.shareToUsdc ? `share clamped to ${share}; ` : ""}size ${amount} HBAR (${why})`);
  if (amount <= 0) return console.log("nothing to swap");

  const quoted = await quote(quoter, amount);
  const minOut = BigInt(Math.floor(quoted * (1 - MIN_OUT_SLIPPAGE) * 1e6));
  const router = (await mirror<{ evm_address: Hex }>(`/contracts/${SAUCERSWAP_TESTNET.router}`)).evm_address;
  const recipient = (agentEvm ?? "0x0000000000000000000000000000000000000000") as Hex;
  const path = encodePacked(["address", "uint24", "address"], [longZero(SAUCERSWAP_TESTNET.whbarToken), FEE, longZero(USDC)]);
  const swap = encodeFunctionData({ abi: ROUTER_ABI, functionName: "exactInput", args: [{ path, recipient, deadline: BigInt(Math.floor(Date.now() / 1000) + 300), amountIn: BigInt(amount) * 10n ** 8n, amountOutMinimum: minOut }] });
  const data = encodeFunctionData({ abi: ROUTER_ABI, functionName: "multicall", args: [[swap, encodeFunctionData({ abi: ROUTER_ABI, functionName: "refundETH" })]] });
  console.log(`swap: ${amount} HBAR -> quoted ${quoted.toFixed(2)} USDC (${USDC}), minimum ${(Number(minOut) / 1e6).toFixed(2)}, router ${SAUCERSWAP_TESTNET.router} (${router}), calldata ${data.length / 2 - 1} bytes`);
  if (!execute) return console.log("dry run: nothing sent");

  // ---- testnet only, with the agent's own key
  const { clientFor, txLink } = await import("./client.js");
  const { hcs } = await import("../underwriter/bind.js");
  const agent = party("agent");
  const c = clientFor(agent.id, agent.key);
  const assoc = await mirror<{ tokens: unknown[] }>(`/accounts/${agent.id}/tokens?token.id=${USDC}`);
  if (!assoc.tokens.length) {
    const a = await (await new TokenAssociateTransaction().setAccountId(agent.id).setTokenIds([USDC]).execute(c)).getReceipt(c);
    console.log(`associated ${USDC} with ${agent.id}: ${a.status}`);
  }
  const tx = await new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(SAUCERSWAP_TESTNET.router))
    .setGas(1_000_000)
    .setPayableAmount(Hbar.from(amount, HbarUnit.Hbar))
    .setFunctionParameters(Buffer.from(data.slice(2), "hex"))
    .execute(c);
  const r = await tx.getReceipt(c);
  const link = txLink(tx.transactionId.toString());
  console.log(`swap ${r.status}: ${link}`);
  await hcs("reserve", { t: "reserve-swap", hbarIn: amount, quotedUsdc: quoted, minUsdc: Number(minOut) / 1e6, share, reason: d.value.reason, tx: tx.transactionId.toString() });
  c.close();
}

await main();
process.exit(0); // the HCS client in bind.ts keeps the event loop alive
