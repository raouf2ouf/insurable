// The underwriter's ERC-8004 identity and reputation on Hedera's EVM. An insurer is worth its claims record, so buyers rate it
// only on things that can be checked: a claim paid by the policy contract, or the measured saving of a rescue. Each feedback
// file carries the x402 premium payment and the HCS entry it refers to.
import { keccak256, parseEventLogs, toBytes, type Hex } from "viem";
import { config } from "../config.js";
import { artifact, hederaClients, hederaEvm } from "../evm/chains.js";
import { party } from "../hedera/accounts.js";
import { buyerKeys, loadDeployment, type HederaDeployment } from "../hedera/deployments.js";

export type Identity = NonNullable<HederaDeployment["identity"]>;

const dataUri = (o: unknown) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString("base64")}`;
export const agentRegistry = (identityRegistry: string) => `eip155:${hederaEvm.id}:${identityRegistry}`;
const publicUrl = () => process.env.PUBLIC_URL ?? `http://localhost:${config.port}`;

const LOGO = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#111"/><path d="M32 10l18 7v13c0 12-8 21-18 24-10-3-18-12-18-24V17z" fill="none" stroke="#7cf" stroke-width="4"/></svg>').toString("base64")}`;

/** The ERC-8004 registration file (agentURI), stored on-chain as a data URI. */
export function registrationFile(agentId: number, identityRegistry: string, topic: string) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Insurable",
    description:
      "Tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not. An underwriter agent: it researches the risk, then writes cover with a measurable trigger, a price and a limit, or refuses and names the check that failed. Premiums over x402 on Hedera; every decision on HCS.",
    image: LOGO,
    services: [
      { name: "web", endpoint: publicUrl() },
      { name: "underwrite", endpoint: `${publicUrl()}/api/quote`, version: "1" },
      { name: "decision-log", endpoint: `hcs://${config.network === "local" ? "local" : "testnet"}/${topic}` },
    ],
    x402Support: true,
    active: true,
    registrations: [{ agentId, agentRegistry: agentRegistry(identityRegistry) }],
    supportedTrust: ["reputation"],
  };
}

/** Setup: deploy both registries, register the agent (owner = the agent's account), then write its registration file. */
export async function deployIdentity(topic: string): Promise<Identity> {
  const agent = party("agent");
  const { pub, wallet } = hederaClients(agent.key as Hex);
  const idA = artifact("IdentityRegistry");
  const repA = artifact("ReputationRegistry");
  let h = await wallet.deployContract({ abi: idA.abi, bytecode: idA.bytecode, gas: 4_000_000n });
  const identityRegistry = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress!;
  h = await wallet.deployContract({ abi: repA.abi, bytecode: repA.bytecode, args: [identityRegistry], gas: 3_000_000n });
  const reputationRegistry = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress!;

  h = await wallet.writeContract({
    address: identityRegistry, abi: idA.abi, functionName: "register", gas: 600_000n,
    args: ["", [{ metadataKey: "hcsTopic", metadataValue: `0x${Buffer.from(topic).toString("hex")}` }]],
  });
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  const reg = parseEventLogs({ abi: idA.abi, logs: rc.logs, eventName: "Registered" })[0] as unknown as { args: { agentId: bigint } };
  const agentId = Number(reg.args.agentId);
  h = await wallet.writeContract({ address: identityRegistry, abi: idA.abi, functionName: "setAgentURI", args: [BigInt(agentId), dataUri(registrationFile(agentId, identityRegistry, topic))], gas: 1_500_000n });
  await pub.waitForTransactionReceipt({ hash: h });
  return { identityRegistry, reputationRegistry, agentId };
}

export interface FeedbackInput {
  value: number; // integer at `decimals`
  decimals: number;
  tag1: string;
  tag2: string;
  endpoint?: string;
  extra: Record<string, unknown>; // proofOfPayment, hcs references, measured numbers
}

/** A buyer agent rates the underwriter from its own account. The registry rejects the agent rating itself. */
export async function giveFeedback(buyer: string, f: FeedbackInput): Promise<{ hash: Hex; index: number; file: Record<string, unknown> }> {
  const dep = loadDeployment();
  if (!dep.identity) throw new Error("no ERC-8004 identity in the deployment: run setup");
  const key = buyerKeys()[buyer];
  if (!key) throw new Error(`no key for buyer ${buyer}`);
  const { pub, wallet, account } = hederaClients(key as Hex);
  const file = {
    agentRegistry: agentRegistry(dep.identity.identityRegistry),
    agentId: dep.identity.agentId,
    clientAddress: `eip155:${hederaEvm.id}:${account.address}`,
    createdAt: new Date().toISOString(),
    value: f.value,
    valueDecimals: f.decimals,
    tag1: f.tag1,
    tag2: f.tag2,
    ...(f.endpoint ? { endpoint: f.endpoint } : {}),
    ...f.extra,
  };
  const json = JSON.stringify(file);
  const rep = artifact("ReputationRegistry");
  const call = {
    address: dep.identity.reputationRegistry, abi: rep.abi, functionName: "giveFeedback",
    args: [BigInt(dep.identity.agentId), BigInt(f.value), f.decimals, f.tag1, f.tag2, f.endpoint ?? "", dataUri(file), keccak256(toBytes(json))],
  } as const;
  // Hedera charges at least 80% of the gas limit and the relay wants limit x price in the account up front: a fixed 1.2M limit
  // cost a buyer about 2.3 HBAR per rating and failed on a borrower with 2.5 HBAR left. Size it from an estimate instead.
  const est = await pub.estimateContractGas({ ...call, account: wallet.account! } as never);
  const h = await wallet.writeContract({ ...call, gas: (est * 13n) / 10n } as never);
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error(`giveFeedback reverted (${h})`);
  const ev = parseEventLogs({ abi: rep.abi, logs: rc.logs, eventName: "NewFeedback" })[0] as unknown as { args: { feedbackIndex: bigint } } | undefined;
  return { hash: h, index: Number(ev?.args.feedbackIndex ?? 0), file };
}

/**
 * On-chain reputation read back from the registry: per tag, the count, the mean (getSummary) and the latest value (the last
 * unrevoked feedback with that tag, read with readFeedback). Read fresh each time: the header chip never shows a cached number.
 */
export async function reputation(): Promise<{ clients: number; tags: Record<string, { count: number; mean: number; last: number }> } | null> {
  const dep = loadDeployment();
  if (!dep.identity) return null;
  const { pub } = hederaClients(party("agent").key as Hex);
  const rep = artifact("ReputationRegistry");
  const at = dep.identity.reputationRegistry;
  const id = BigInt(dep.identity.agentId);
  const clients = (await pub.readContract({ address: at, abi: rep.abi, functionName: "getClients", args: [id] })) as Hex[];
  const tags: Record<string, { count: number; mean: number; last: number }> = {};
  if (clients.length === 0) return { clients: 0, tags };
  const last: Record<string, number> = {};
  for (const c of clients) {
    const n = Number(await pub.readContract({ address: at, abi: rep.abi, functionName: "getLastIndex", args: [id, c] }));
    for (let i = 1; i <= n; i++) {
      const [value, decimals, tag1, , revoked] = (await pub.readContract({ address: at, abi: rep.abi, functionName: "readFeedback", args: [id, c, BigInt(i)] })) as [bigint, number, string, string, boolean];
      if (!revoked) last[tag1] = Number(value) / 10 ** decimals;
    }
  }
  for (const t of ["claim-paid", "net-saving-usd"]) {
    const [n, mean] = (await pub.readContract({ address: at, abi: rep.abi, functionName: "getSummary", args: [id, clients, t, ""] })) as [bigint, bigint, number];
    if (n > 0n) tags[t] = { count: Number(n), mean: Number(mean) / 1e18, last: last[t] ?? Number(mean) / 1e18 };
  }
  return { clients: clients.length, tags };
}

export function identityLinks(i: Identity) {
  return {
    identity: config.hedera.explorer("contract", i.identityRegistry),
    reputation: config.hedera.explorer("contract", i.reputationRegistry),
  };
}
