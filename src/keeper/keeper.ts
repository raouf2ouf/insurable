// The keeper: watches covered loans and acts inside the rescue right's limits; settles price policies with signed readings.
import { encodeFunctionData, parseAbi, type Hex } from "viem";
import { publish } from "../bus.js";
import { config } from "../config.js";
import { RESCUE } from "../underwriter/loan.js";
import { authorizeAsBorrower, borrowerEquity, executeRescue, loadRounds, loanPosition, ltvBps, planRescue, pushRound, revertFork, setCover, setupLoanDemo, snapshotFork, startFork, tryOutsideLiquidation, type LoanDemo } from "./fork.js";
import { mayRate } from "../public.js";
import { hcs, hederaEvmLink, short } from "../underwriter/bind.js";
import { binance } from "../data/sources.js";
import { artifact, hederaClients, hederaEvm } from "../evm/chains.js";
import { giveFeedback } from "../identity/erc8004.js";
import { party } from "../hedera/accounts.js";
import { loadDeployment } from "../hedera/deployments.js";
import { FEEDS } from "../engine/recipe.js";
import { book, saveBook } from "../underwriter/book.js";
import { activeLoanPolicy } from "../engine/capacity.js";
import { CBBTC_USDC_MARKET, LOAN_BORROWER } from "../demo/buyers.js";

const lane = "keeper";
const PENALTY_USD = 33_234; // the real liquidation penalty this loan paid on mainnet, 2026-12-03 12:55:28 UTC

/**
 * The buyer's agent rates the underwriter in the ERC-8004 Reputation Registry, from its own account, on an outcome anyone can
 * check: the feedback file cites the x402 premium payment, the HCS entry and the transaction that paid or rescued.
 */
export async function rateAgent(buyer: string, serial: number, f: { value: number; tag1: string; tag2: string; say: string; extra: Record<string, unknown> }) {
  const dep = loadDeployment();
  const from = dep.buyers[buyer]?.id ?? buyer;
  const p = (await book()).find((x) => x.serial === serial);
  const proofOfPayment = p?.premiumTx ? { fromAddress: from, toAddress: party("agent").id, chainId: `hedera:${config.network}`, txHash: p.premiumTx } : undefined;
  try {
    const r = await giveFeedback(buyer, { value: f.value, decimals: 0, tag1: f.tag1, tag2: f.tag2, extra: { policySerial: serial, ...(proofOfPayment ? { proofOfPayment } : {}), ...f.extra } });
    publish({ lane, kind: "reputation", chain: "hedera", title: `ERC-8004: ${buyer} (${from}) rates agent #${dep.identity!.agentId}: ${f.say}`, link: hederaEvmLink(r.hash), detail: { tx: r.hash, index: r.index, file: r.file } });
    await hcs(lane, { t: "feedback", from, agentId: dep.identity!.agentId, tag1: f.tag1, tag2: f.tag2, value: f.value, index: r.index, tx: r.hash });
  } catch (e) {
    publish({ lane, kind: "error", title: `ERC-8004 feedback from ${buyer} failed: ${(e as Error).message.slice(0, 160)}` });
  }
}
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

/** The policy whose rescue right is registered on this fork: the replay rescues under it and rates with its premium. */
let coverSerial: number | null = null;

/** Binding the loan line on the Base side: the borrower authorizes the narrow rescue contract; the agent registers the cover. */
export async function bindLoan(serial: number, termDays: number) {
  const d = await prepareLoanFork();
  const a = await authorizeAsBorrower(d.rescue);
  publish({ lane, kind: "bind", chain: "base-fork", title: `borrower authorized rescue contract ${short(d.rescue)} in Morpho (signature simulated on the fork)`, detail: { tx: a } });
  const s = await setCover(d.rescue, serial, termDays);
  coverSerial = serial;
  forkSnapshot = null; // a new rescue right: the next replay starts from here
  publish({ lane, kind: "bind", chain: "base-fork", title: `rescue right for policy #${serial} registered: act at ${RESCUE.triggerLtv}% LTV, end between ${RESCUE.minAfterLtv}% and ${RESCUE.maxAfterLtv}%, fee ${RESCUE.feeBps / 100}%, sale within ${RESCUE.maxSlippageBps / 100}% of the oracle`, detail: { tx: s }, link: forkLink(s) });
}

let replaying = false;
export const isReplaying = () => replaying;
// The fork as it stood before the first replay (rescue right registered, loan untouched): every later replay starts there again.
let forkSnapshot: `0x${string}` | null = null;

/**
 * Replays the real Chainlink rounds of 2026-12-03 and lets the keeper do its job. `paceMs`: delay between rounds on screen.
 * It rescues under the policy whose rescue right is on the fork: the one covering this loan (button 1 writes it, or finds it). After a server restart (fresh fork,
 * no right registered yet) it registers the newest active loan policy in the book, so the rescue, the HCS entry and the rating
 * all name the same policy.
 */
export async function replayLoan(paceMs = 120): Promise<void> {
  if (replaying) return;
  replaying = true;
  try {
    const d = await prepareLoanFork();
    if (coverSerial === null) {
      const p = activeLoanPolicy(await book(), CBBTC_USDC_MARKET, LOAN_BORROWER);
      if (!p) throw new Error("no open policy covers this loan: press 1 first");
      await bindLoan(p.serial, Math.max(1, Math.ceil((Date.parse(p.endsAt) - Date.now()) / 86_400_000)));
    }
    const serial = coverSerial!;
    if (forkSnapshot) await revertFork(forkSnapshot);
    forkSnapshot = await snapshotFork();
    const { rounds } = loadRounds();
    publish({ lane, kind: "keeper", chain: "base-fork", title: `replaying ${rounds.length} real Chainlink BTC/USD rounds, 09:38 to 12:55 UTC, under policy #${serial}` });
    let rescued = false;
    let rescue: { costUsd: number; tx: string; hcs: number; ltvBefore: number; ltvAfter: number } | null = null;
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
        const logged = await hcs(lane, { t: "rescued", serial, chain: "base-fork", block: Number((await (await import("./fork.js")).forkPub().getBlockNumber())), tx: res.hash, ltvBefore: ltv, ltvAfter: res.ltvAfter / 100, repaidUsdc: Math.round(Number(plan.repay) / 1e6), feeUsdc: Math.round(Number(res.fee) / 1e6), costUsd, at: time(r.updatedAt) });
        rescued = true;
        rescue = { costUsd, tx: res.hash, hcs: logged.sequence, ltvBefore: ltv, ltvAfter: res.ltvAfter / 100 };
        await new Promise((x) => setTimeout(x, 1500));
      }
      await new Promise((x) => setTimeout(x, rescued ? paceMs / 3 : paceMs));
    }
    const last = rounds[rounds.length - 1];
    const ltv = (await ltvBps(d.rescue)) / 100;
    const p = await loanPosition();
    publish({ lane, kind: "keeper", chain: "base-fork", title: `${time(last.updatedAt)} UTC, BTC ${btc(last.answer)}: on Base that day this loan was liquidated at 12:55:28 for a $33,234 penalty. Here it sits at ${ltv.toFixed(2)}% LTV (debt ${(Number(p.debt) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })} USDC)` });
    const liq = await tryOutsideLiquidation();
    publish({ lane, kind: liq.ok ? "error" : "rescue", chain: "base-fork", title: liq.ok ? "outside liquidation possible" : `outside liquidator tries: Morpho says "${liq.reason}"` });
    if (rescue && !liq.ok) {
      // the saving is only real once the loan has passed the moment it was liquidated on mainnet
      const policy = (await book()).find((x) => x.serial === serial);
      const premiumUsd = Math.round(policy?.premiumUsd ?? 0); // whole dollars already for new policies; older book entries kept cents
      const net = PENALTY_USD - rescue.costUsd - premiumUsd;
      const gate = mayRate(); // public site: at most one rating an hour
      if (!gate.ok) publish({ lane, kind: "reputation", title: `ERC-8004 rating not sent: the public site sends at most one an hour (next after ${new Date(gate.nextAt).toISOString().slice(11, 16)} UTC). Net saving measured: $${net.toLocaleString("en-US")}` });
      else await rateAgent(policy?.buyer ?? "btc-borrower", serial, {
        value: net, tag1: "net-saving-usd", tag2: "morpho-loan-rescue",
        say: `net saving $${net.toLocaleString("en-US")} (penalty $${PENALTY_USD.toLocaleString("en-US")} − rescue cost $${rescue.costUsd.toLocaleString("en-US")} − premium $${premiumUsd.toLocaleString("en-US")})`,
        extra: {
          measured: { penaltyAvoidedUsd: PENALTY_USD, rescueCostUsd: rescue.costUsd, premiumUsd, ltvBefore: rescue.ltvBefore, ltvAfter: rescue.ltvAfter, outsideLiquidation: liq.reason },
          rescueTx: { chain: "base-mainnet-fork", txHash: rescue.tx },
          hcs: { topic: loadDeployment().topic, sequence: rescue.hcs },
        },
      });
    }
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
 * Same on the local node and on testnet: MockPyth stands in for Pyth until there is a Hermes API key. Labelled as a replay on screen.
 */
export async function replayDepegClaim(policy: Hex, serial: number, recipeId: string) {
  const dep = loadDeployment();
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
  const settled = await hcs(lane, { t: "settled", serial, recipeId, clean: true, how: "paid", tx: hash, replay: "USDC/USDT 2023-03-11 closes on MockPyth" });
  await rateAgent(p?.buyer ?? "dao-treasury", serial, {
    value: 100, tag1: "claim-paid", tag2: "USDC/USD",
    say: "claim paid in full by the policy contract (100/100)",
    extra: { payoutTx: { chainId: `eip155:${hederaEvm.id}`, txHash: hash, from: policy }, hcs: { topic: dep.topic, sequence: settled.sequence }, replay: "USDC/USDT 2023-03-11 closes on MockPyth" },
  });
}

void artifact;
