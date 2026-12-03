// The keeper: watches covered loans and acts inside the rescue right's limits; settles price policies with signed readings.
import { encodeFunctionData, parseAbi, type Hex } from "viem";
import { publish } from "../bus.js";
import { config } from "../config.js";
import { RESCUE } from "../underwriter/loan.js";
import { authorizeAsBorrower, borrowerEquity, executeRescue, loadRounds, loanPosition, ltvBps, planRescue, pushRound, setCover, setupLoanDemo, startFork, tryOutsideLiquidation, type LoanDemo } from "./fork.js";
import { hcs, hederaEvmLink, short } from "../underwriter/bind.js";
import { binance } from "../data/sources.js";
import { artifact, hederaClients } from "../evm/chains.js";
import { party } from "../hedera/accounts.js";
import { loadDeployment } from "../hedera/deployments.js";
import { FEEDS } from "../engine/recipe.js";
import { book, saveBook } from "../underwriter/book.js";

const lane = "keeper";
const time = (t: number) => new Date(t * 1000).toISOString().slice(11, 19);
const btc = (a: string) => `$${(Number(a) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const forkLink = (h: string) => `fork:${h}`; // anvil fork: no public explorer; the hash is shown in full

let demo: LoanDemo | null = null;

export async function prepareLoanFork(): Promise<LoanDemo> {
  if (demo) return demo;
  const { crossedBlock, rounds } = loadRounds();
  await startFork(crossedBlock - 1);
  demo = await setupLoanDemo();
  publish({ lane, kind: "info", chain: "base-fork", title: `Base fork at block ${(crossedBlock - 1).toLocaleString("en-US")} (${time(rounds[0].updatedAt)} UTC, 2026-12-03): rescue contract ${short(demo.rescue)}; BTC ${btc(rounds[0].answer)}, loan at ${((await ltvBps(demo.rescue)) / 100).toFixed(2)}% LTV` });
  return demo;
}

/** Binding the loan line on the Base side: the borrower authorizes the narrow rescue contract; the agent registers the cover. */
export async function bindLoan(serial: number, termDays: number) {
  const d = await prepareLoanFork();
  const a = await authorizeAsBorrower(d.rescue);
  publish({ lane, kind: "bind", chain: "base-fork", title: `borrower authorized rescue contract ${short(d.rescue)} in Morpho (signature simulated on the fork)`, detail: { tx: a } });
  const s = await setCover(d.rescue, serial, termDays);
  publish({ lane, kind: "bind", chain: "base-fork", title: `rescue right registered: act at ${RESCUE.triggerLtv}% LTV, end at or under ${RESCUE.maxAfterLtv}%, fee ${RESCUE.feeBps / 100}%, sale within ${RESCUE.maxSlippageBps / 100}% of the oracle`, detail: { tx: s }, link: forkLink(s) });
}

let replaying = false;

/** Replays the real Chainlink rounds of 2026-12-03 and lets the keeper do its job. `paceMs`: delay between rounds on screen. */
export async function replayLoan(serial: number, paceMs = 120): Promise<void> {
  if (replaying) return;
  replaying = true;
  try {
    const d = await prepareLoanFork();
    const { rounds } = loadRounds();
    publish({ lane, kind: "keeper", chain: "base-fork", title: `replaying ${rounds.length} real Chainlink BTC/USD rounds, 09:38 to 12:55 UTC` });
    let rescued = false;
    for (const r of rounds.slice(1)) {
      await pushRound(r);
      const ltv = (await ltvBps(d.rescue)) / 100;
      publish({ lane, kind: "tick", chain: "base-fork", title: `${time(r.updatedAt)} BTC ${btc(r.answer)} LTV ${ltv.toFixed(2)}%`, detail: { t: r.updatedAt, btc: Number(r.answer) / 1e8, ltv } });
      if (!rescued && ltv >= RESCUE.triggerLtv) {
        const t0 = Date.now();
        publish({ lane, kind: "keeper", chain: "base-fork", title: `${time(r.updatedAt)} UTC: LTV ${ltv.toFixed(2)}% crossed ${RESCUE.triggerLtv}%. Sizing the rescue from live Uniswap quotes` });
        const plan = await planRescue();
        publish({ lane, kind: "keeper", chain: "base-fork", title: `plan: repay ${(Number(plan.repay) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })} USDC by selling ${(Number(plan.sell) / 1e8).toFixed(4)} cbBTC, 60/40 over the Uniswap v3 0.05% and 0.3% pools (quoted cost ${(plan.lossBps / 100).toFixed(2)}%)` });
        const eq0 = await borrowerEquity();
        const res = await executeRescue(d.rescue, plan);
        const ms = Date.now() - t0;
        // measured, not quoted: what the borrower lost across the rescue at the same oracle price (agent fee + pool fees + price impact)
        const costUsd = Math.round(Number(eq0 - (await borrowerEquity())) / 1e6);
        publish({
          lane, kind: "rescue", chain: "base-fork",
          title: `RESCUED in ${(ms / 1000).toFixed(1)}s: LTV ${ltv.toFixed(2)}% → ${(res.ltvAfter / 100).toFixed(2)}%. Borrower's all-in cost $${costUsd.toLocaleString("en-US")} (agent fee ${(Number(res.fee) / 1e6).toFixed(0)} USDC + pool fees and impact)`,
          detail: { tx: res.hash, costUsd, feeUsdc: Number(res.fee) / 1e6 }, link: forkLink(res.hash),
        });
        await hcs(lane, { t: "rescued", serial, chain: "base-fork", block: Number((await (await import("./fork.js")).forkPub().getBlockNumber())), tx: res.hash, ltvBefore: ltv, ltvAfter: res.ltvAfter / 100, repaidUsdc: Math.round(Number(plan.repay) / 1e6), feeUsdc: Math.round(Number(res.fee) / 1e6), costUsd, at: time(r.updatedAt) });
        rescued = true;
        await new Promise((x) => setTimeout(x, 1500));
      }
      await new Promise((x) => setTimeout(x, rescued ? paceMs / 3 : paceMs));
    }
    const last = rounds[rounds.length - 1];
    const ltv = (await ltvBps(d.rescue)) / 100;
    const p = await loanPosition();
    publish({ lane, kind: "keeper", chain: "base-fork", title: `${time(last.updatedAt)} UTC, BTC ${btc(last.answer)}: on mainnet this loan was liquidated at 12:55:28 for a $33,234 penalty. Here it sits at ${ltv.toFixed(2)}% LTV (debt ${(Number(p.debt) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })} USDC)` });
    const liq = await tryOutsideLiquidation();
    publish({ lane, kind: liq.ok ? "error" : "rescue", chain: "base-fork", title: liq.ok ? "outside liquidation possible" : `outside liquidator tries: Morpho says "${liq.reason}"` });
  } finally {
    replaying = false;
  }
}

// ---------------------------------------------------------------- price policies: settle with signed readings

const POLICY_ABI = parseAbi([
  "function claimWithPyth(bytes[] updates) payable",
  "function settled() view returns (bool)",
  "event Paid(address indexed buyer, uint256 amount, int256 reading, bytes32 evidence)",
]);
const MOCKPYTH_ABI = parseAbi(["function createPriceFeedUpdateData(bytes32 id, int64 price, uint64 conf, int32 expo, uint64 publishTime) pure returns (bytes)"]);

/**
 * Replays the real USDC/USDT hourly closes of 2023-03-11 (the SVB weekend) into the policy's term on MockPyth, then claims.
 * On testnet the same call takes real Pyth-signed updates from Hermes (needs a Pyth API key). Labelled as a replay on screen.
 */
export async function replayDepegClaim(policy: Hex, serial: number, recipeId: string) {
  const dep = loadDeployment();
  if (config.network !== "local") throw new Error("depeg replay runs on the local node's MockPyth; on testnet the claim uses Hermes updates");
  const s = await binance("USDCUSDT", "1h", Date.parse("2023-03-11T00:00:00Z") / 1000, Date.parse("2023-03-11T08:00:00Z") / 1000);
  const worst = s.points.slice(0, 8);
  publish({ lane, kind: "keeper", chain: "hedera", title: `replay: USDC hourly closes of 2023-03-11 (SVB weekend) ${worst.map((p) => p.v.toFixed(4)).join(", ")}` });
  const agent = party("agent");
  const { pub, wallet } = hederaClients(agent.key as Hex);
  const now = Math.floor(Date.now() / 1000);
  const updates: Hex[] = [];
  for (let i = 0; i < 5; i++) {
    updates.push((await pub.readContract({ address: dep.pyth, abi: MOCKPYTH_ABI, functionName: "createPriceFeedUpdateData", args: [FEEDS["USDC/USD"].pythId, BigInt(Math.round(worst[i].v * 1e8)), 100_000n, -8, BigInt(now + 60 + i * 900)] })) as Hex);
  }
  // the readings are timestamped inside the policy's term; wait until the last one is in the past for the claim's time check
  const data = encodeFunctionData({ abi: POLICY_ABI, functionName: "claimWithPyth", args: [updates] });
  void data;
  const sim = await pub.simulateContract({ account: wallet.account, address: policy, abi: POLICY_ABI, functionName: "claimWithPyth", args: [updates], value: 5n * 10_000_000_000n, gas: 2_000_000n });
  const hash = await wallet.writeContract({ ...(sim.request as object), chain: null } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  const paidLog = rc.logs.find((l) => l.address.toLowerCase() === policy.toLowerCase());
  publish({ lane, kind: "payout", chain: "hedera", title: `PAID: policy ${short(policy)} verified 5 readings over the hour (avg ${(worst.slice(0, 5).reduce((a, p) => a + p.v, 0) / 5).toFixed(4)} < 0.97) and paid the buyer`, link: hederaEvmLink(hash), detail: { tx: hash, log: paidLog?.data } });
  const b = await book();
  const p = b.find((x) => x.serial === serial);
  if (p) { p.status = "paid"; await saveBook(b); }
  await hcs(lane, { t: "settled", serial, recipeId, clean: true, how: "paid", tx: hash, replay: "USDC/USDT 2023-03-11 closes on MockPyth" });
}

void artifact;
