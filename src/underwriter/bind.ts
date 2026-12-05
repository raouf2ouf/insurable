// Turning a paid quote into a policy. Every money path here is a reviewed contract call with parameters; nothing the model wrote runs.
import { createHash } from "node:crypto";
import { keccak256, parseAbi, toBytes, type Hex } from "viem";
import type { Client } from "@hiero-ledger/sdk";
import { config, scaleName } from "../config.js";
import { usd } from "../engine/pricing.js";
import { party } from "../hedera/accounts.js";
import { clientFor, logToHcs, mintPolicy, sendNft, type Logged } from "../hedera/client.js";
import { loadDeployment } from "../hedera/deployments.js";
import { artifact, hederaClients, WEIBAR_PER_TINYBAR } from "../evm/chains.js";
import { FEEDS } from "../engine/recipe.js";
import { describeTrigger } from "../engine/checks.js";
import { RESCUE } from "./loan.js";
import { book, reserve, saveBook, usdToHbar, type BoundPolicy } from "./book.js";
import { FAMILY_SHARE_MAX } from "../engine/capacity.js";
import { family, type Decision } from "./pipeline.js";
import { publish } from "../bus.js";

let agentClient: Client | null = null;
export function agentHedera(): Client {
  if (!agentClient) {
    const a = party("agent");
    agentClient = clientFor(a.id, a.key);
  }
  return agentClient;
}

/** The decision log: every quote, refusal, bind, rescue and payout, as a compact JSON message on HCS. */
export async function hcs(lane: string, entry: Record<string, unknown>): Promise<Logged> {
  const l = await logToHcs(agentHedera(), loadDeployment().topic, entry);
  publish({ lane, kind: "hcs", title: `HCS #${l.sequence}: ${entry.t}`, link: l.link, chain: "hedera", detail: entry });
  return l;
}

export function decisionDigest(d: Decision): string {
  const { steps, ...rest } = d;
  void steps;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

export async function logDecision(d: Decision): Promise<Logged> {
  const base = { q: d.id, buyer: d.buyer, sha256: decisionDigest(d), checks: Object.fromEntries(d.checks.map((c) => [c.name, c.pass])) };
  if (d.verdict === "quote") {
    return hcs(d.buyer, {
      t: "quote", ...base, product: d.product, recipeId: d.recipeId, composed: d.composed, coverUsd: d.coverUsd!, premiumUsd: d.premiumUsd!,
      floor: Number(d.floor!.rate.toFixed(5)), loading: d.loading!.applied, backtest: d.backtest && `${d.backtest.hits}/${d.backtest.windows}`, term: d.recipe!.termDays,
    });
  }
  return hcs(d.buyer, { t: "refused", ...base, failed: d.checks.filter((c) => !c.pass).map((c) => c.name) });
}

const toTinybar = (hbar: number) => BigInt(Math.max(1, Math.round(hbar * 1e8)));

/** The premium the buyer pays over x402, in tinybars (scaled play money on local and testnet). */
export async function premiumTinybars(d: Decision): Promise<bigint> {
  return toTinybar(await usdToHbar(d.premiumUsd!));
}

const FACTORY_ABI = parseAbi([
  "function recipeCap(bytes32) view returns (uint256)",
  "function setRecipeCap(bytes32 recipeId, uint256 cap, string reason)",
  "function recipeFamily(bytes32) view returns (bytes32)",
  "function familyCap(bytes32) view returns (uint256)",
  "function setFamily(bytes32 recipeId, bytes32 family, uint256 cap)",
  "event PolicyWritten(address indexed policy, bytes32 indexed recipeId, uint64 indexed policySerial, address buyer, uint256 cap)",
]);

function terms(d: Decision, serial: number, buyerEvm: Hex, capTinybar: bigint, notionalTinybar: bigint, now: number) {
  const r = d.recipe!;
  const dep = loadDeployment();
  const t = r.trigger;
  const price = t.kind === "price";
  const expo = price ? -8 : t.kind === "protocol-metric" && t.metric === "utilization" ? -4 : -2;
  const scale = 10 ** -expo;
  // loan gap: the reading is the LTV at liquidation in %, the threshold is the LLTV
  return {
    kind: price ? 0 : 1,
    cmp: r.condition.cmp === "below" ? 0 : 1,
    payout: r.payout.kind === "fixed" ? 0 : r.payout.kind === "linear" ? 1 : 2,
    expo,
    threshold: BigInt(Math.round(r.condition.threshold * scale)),
    ref: BigInt(Math.round((r.payout.ref ?? 0) * scale)),
    windowSecs: price && r.condition.mode === "average" ? Math.round(r.condition.windowHours * 3600) : 0,
    minSamples: price && r.condition.mode === "average" ? Math.max(2, Math.round(r.condition.windowHours * 4)) : 1,
    start: BigInt(now),
    end: BigInt(now + Math.round(r.termDays * 86400)),
    notional: notionalTinybar,
    cap: capTinybar,
    feedId: (price ? FEEDS[t.feed!].pythId : `0x${"00".repeat(32)}`) as Hex,
    recipeId: d.recipeId!,
    policySerial: BigInt(serial),
    buyer: buyerEvm,
    attester: (price ? "0x0000000000000000000000000000000000000000" : party("keeper").evm) as Hex,
    pyth: (price ? dep.pyth : "0x0000000000000000000000000000000000000000") as Hex,
  };
}

/**
 * What the policy pays and when, in one sentence, from the same fields terms() writes into the policy contract (CoverPolicy.sol):
 * the kind of proof (Pyth-signed readings checked by the contract, or a named attester), the condition, the payout formula and
 * the cap. Shown on every quote card, so the words on screen are the contract's terms, not the model's.
 */
export function paysWhen(d: Decision): string {
  const r = d.recipe!;
  const t = r.trigger, c = r.condition;
  const days = `${r.termDays} day${r.termDays === 1 ? "" : "s"}`;
  const cap = usd(d.coverUsd ?? r.coverUsd);
  const cmp = c.cmp === "below" ? "below" : "above";
  if (t.kind === "loan-ltv") {
    return `If this loan is liquidated on Morpho anyway (LTV past the ${c.threshold}% LLTV) within ${days}, the policy contract pays the liquidation penalty reported by the agent's keeper (${party("keeper").id}), with the liquidation transaction as evidence, up to ${cap}. Before that, the rescue right lets the keeper bring the loan from ${RESCUE.triggerLtv}% back to ${RESCUE.targetLtv}% LTV, for ${RESCUE.feeBps / 100}% of the debt it repays.`;
  }
  const amount = r.payout.kind === "fixed" ? `the full ${cap}` : r.payout.kind === "linear" ? `${usd(r.notionalUsd ?? d.coverUsd ?? r.coverUsd)} × (${c.cmp === "below" ? `${r.payout.ref} − reading` : `reading − ${r.payout.ref}`}) / ${r.payout.ref}, up to ${cap}` : `the reported loss, up to ${cap}`;
  if (t.kind === "price") {
    const px = (x: number) => (x >= 10 ? usd(x) : `$${x}`);
    const when = c.mode === "average" ? `the average of Pyth-signed ${t.feed} prices over any ${c.windowHours}h window in the next ${days} is ${cmp} ${px(c.threshold)}` : `any Pyth-signed ${t.feed} price in the next ${days} is ${cmp} ${px(c.threshold)}`;
    return `Pays ${amount} if ${when}. Anyone can claim with the signed prices; the policy contract checks them itself (MockPyth on ${config.network}).`;
  }
  return `Pays ${amount} if the agent's keeper (${party("keeper").id}) reports ${describeTrigger(r)} within ${days}, with public evidence logged on HCS; the policy contract checks the reported reading against the threshold.`;
}

export interface Bound {
  policy: BoundPolicy;
  links: { label: string; url: string; chain: string }[];
}

/**
 * Writes the policy for a paid quote. `buyer` is the account that receives the NFT and any payout: a person's wallet (the account
 * that paid, read from the payment, never from the model or the request text), or one of the demo buyer agents by default.
 */
export async function bind(d: Decision, x402: { txId?: string; payer: string; via?: "x402" | "transfer" }, buyer?: { id: string; evm: Hex }): Promise<Bound> {
  if (d.verdict !== "quote") throw new Error("only a quote can be bound");
  const dep = loadDeployment();
  const agent = party("agent");
  const buyerAcct = buyer ?? dep.buyers[d.buyer];
  if (!buyerAcct) throw new Error(`no Hedera account for buyer ${d.buyer}`);
  const links: Bound["links"] = [];
  const lane = d.buyer;

  // 1. the policy NFT (HTS), minted to the agent's treasury then sent to the buyer
  const minted = await mintPolicy(agentHedera(), dep.policyToken, `uw:${d.id}`);
  publish({ lane, kind: "bind", title: `HTS policy NFT ${dep.policyToken} #${minted.serial} minted`, link: minted.link, chain: "hedera" });
  links.push({ label: `policy NFT #${minted.serial}`, url: minted.link, chain: "hedera" });

  // 2. the policy contract: a clone of the reviewed template, holding its whole cap
  const capHbar = await usdToHbar(d.coverUsd!);
  const capTinybar = toTinybar(capHbar);
  const notionalTinybar = toTinybar(await usdToHbar(d.recipe!.notionalUsd ?? d.coverUsd!));
  const { pub, wallet } = hederaClients(agent.key as Hex);
  const onchainCap = (await pub.readContract({ address: dep.factory, abi: FACTORY_ABI, functionName: "recipeCap", args: [d.recipeId!] })) as bigint;
  const allowed = toTinybar(await usdToHbar(d.capacity!.allowedUsd));
  if (onchainCap < capTinybar) {
    // the capacity the code computed (reviewed seed, or composed seed x 2^clean settlements from HCS) goes on chain before the write
    const h = await wallet.writeContract({ address: dep.factory, abi: FACTORY_ABI, functionName: "setRecipeCap", args: [d.recipeId!, allowed > capTinybar ? allowed : capTinybar, d.capacity!.binding], chain: null });
    await pub.waitForTransactionReceipt({ hash: h });
    publish({ lane, kind: "bind", title: `recipe capacity set on chain: ${d.capacity!.binding}`, link: hederaEvmLink(h), chain: "hedera" });
  }
  // the family's concentration limit goes on chain too: 40% of the reserve, the same rule capacity() applies off-chain
  const fam = family(d.recipe!);
  const famKey = keccak256(toBytes(fam));
  // the same 40% as the quoting code: of total capital, i.e. the free balance plus the caps held in open policies
  const famCap = toTinybar(FAMILY_SHARE_MAX * ((await reserve()).hbar + (await book()).filter((p) => p.status === "active").reduce((a, p) => a + p.capHbar, 0)));
  const [curFam, curCap] = await Promise.all([
    pub.readContract({ address: dep.factory, abi: FACTORY_ABI, functionName: "recipeFamily", args: [d.recipeId!] }) as Promise<Hex>,
    pub.readContract({ address: dep.factory, abi: FACTORY_ABI, functionName: "familyCap", args: [famKey] }) as Promise<bigint>,
  ]);
  if (curFam !== famKey || curCap !== famCap) {
    const h = await wallet.writeContract({ address: dep.factory, abi: FACTORY_ABI, functionName: "setFamily", args: [d.recipeId!, famKey, famCap], chain: null });
    await pub.waitForTransactionReceipt({ hash: h });
    publish({ lane, kind: "bind", title: `family limit set on chain: ${fam} open cover ≤ ${(Number(famCap) / 1e8).toFixed(2)} HBAR (40% of total capital, ${scaleName()})`, link: hederaEvmLink(h), chain: "hedera" });
  }
  const now = Math.floor(Date.now() / 1000);
  const tm = terms(d, minted.serial, buyerAcct.evm, capTinybar, notionalTinybar, now);
  const f = artifact("CoverFactory");
  const sim = await pub.simulateContract({ account: wallet.account, address: dep.factory, abi: f.abi, functionName: "write", args: [tm], value: capTinybar * WEIBAR_PER_TINYBAR, gas: 1_500_000n });
  const hash = await wallet.writeContract({ ...(sim.request as object), chain: null } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`factory.write reverted: ${hash}`);
  const policyAddr = sim.result as Hex;
  publish({ lane, kind: "bind", title: `policy ${short(policyAddr)} written from the reviewed template, holding ${capHbar.toFixed(2)} HBAR (the ${usd(d.coverUsd!)} cover at ${scaleName()})`, link: hederaEvmLink(hash), chain: "hedera" });
  links.push({ label: `policy contract ${short(policyAddr)}`, url: config.hedera.explorer("contract", policyAddr), chain: "hedera" });

  const sent = await sendNft(agentHedera(), dep.policyToken, minted.serial, agent.id, buyerAcct.id);
  publish({ lane, kind: "bind", title: `policy NFT #${minted.serial} sent to ${buyerAcct.id}`, link: sent.link, chain: "hedera" });

  const policy: BoundPolicy = {
    quoteId: d.id, buyer: d.buyer, holder: buyerAcct.id, via: x402.via ?? "x402", serial: minted.serial, contract: policyAddr, title: d.recipe!.title, recipeId: d.recipeId!, family: family(d.recipe!),
    ...(d.loan ? { loan: { chainId: d.loan.chainId, marketId: d.loan.marketId, borrower: d.loan.borrower } } : {}),
    coverUsd: d.coverUsd!, premiumUsd: d.premiumUsd!, capHbar, status: "active", boundAt: new Date(now * 1000).toISOString(), endsAt: new Date((now + d.recipe!.termDays * 86400) * 1000).toISOString(),
  };
  const b = await book();
  b.push(policy);
  await saveBook(b);
  // paymentTx: the plain transfer that paid, when it came first. Over x402 the premium settles only after this bind (verify ->
  // bind -> settle), so it is null here and the next "premium" entry carries the settlement.
  const l = await hcs(lane, { t: "bound", q: d.id, serial: minted.serial, policy: policyAddr, recipeId: d.recipeId, capHbar: Number(capHbar.toFixed(4)), via: x402.via ?? "x402", paymentTx: x402.txId ?? null, payer: x402.payer, to: buyerAcct.id });
  links.push({ label: `HCS #${l.sequence} bound`, url: l.link, chain: "hedera" });
  return { policy, links };
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export function hederaEvmLink(hash: string) {
  return config.network === "local" ? `http://localhost:8090/#/devnet/transaction/${hash}` : `https://hashscan.io/testnet/transaction/${hash}`;
}
