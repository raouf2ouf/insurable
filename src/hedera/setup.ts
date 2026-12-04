// One-time setup of the Hedera side: decision-log topic, policy NFT collection, the policy factory, a MockPyth (labelled: real
// Pyth updates need a Hermes API key), the ERC-8004 registries, and the demo buyer agents' accounts. On testnet it first creates
// the agent and keeper accounts from the operator account in .env, within a fixed HBAR budget, and reuses them on a rerun.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Hex } from "viem";
import { ROOT, config } from "../config.js";
import { LOCAL_OPERATOR, party, savedRoles, saveRole } from "./accounts.js";
import { clientFor, createAccount, createPolicyNft, createTopic, hbarBalance } from "./client.js";
import { saveDeployment, saveBuyerKeys, buyerKeys, type HederaDeployment } from "./deployments.js";
import { artifact, hederaClients } from "../evm/chains.js";
import { BUYERS } from "../demo/buyers.js";
import { deployIdentity } from "../identity/erc8004.js";

const local = config.network === "local";
// testnet funding from the operator (HBAR). The operator must keep OPERATOR_FLOOR after funding, or setup refuses to start.
const FUND = { agent: 600, keeper: 10, buyer: 10 };
const OPERATOR_FLOOR = 250;

async function main() {
  const opId = local ? LOCAL_OPERATOR.id : process.env.HEDERA_OPERATOR_ID!;
  const opKey = local ? LOCAL_OPERATOR.key : process.env.HEDERA_OPERATOR_KEY!;
  if (!opId || !opKey) throw new Error("HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY missing in .env");
  const op = clientFor(opId, opKey);

  const depPath = resolve(ROOT, `deployments/hedera-${config.network}.json`);
  const prevBuyers: HederaDeployment["buyers"] = existsSync(depPath) ? JSON.parse(readFileSync(depPath, "utf8")).buyers ?? {} : {};
  const keys = buyerKeys();
  const missingBuyers = BUYERS.filter((b) => !(prevBuyers[b.handle] && keys[b.handle]));

  if (!local) {
    const roles = savedRoles();
    const need = (roles.agent ? 0 : FUND.agent) + (roles.keeper ? 0 : FUND.keeper) + missingBuyers.length * FUND.buyer;
    const bal = await hbarBalance(opId);
    console.log(`operator ${opId}: ${bal.toFixed(2)} HBAR; this setup moves ${need} HBAR out of it (floor ${OPERATOR_FLOOR})`);
    if (bal - need < OPERATOR_FLOOR) throw new Error(`refusing: the operator would keep ${(bal - need).toFixed(2)} HBAR, under the ${OPERATOR_FLOOR} HBAR floor`);
    for (const role of ["agent", "keeper"] as const) {
      if (roles[role]) {
        console.log(role, roles[role]!.id, "(reused)");
        continue;
      }
      const a = await createAccount(op, FUND[role]);
      saveRole(role, { id: a.id, key: a.key, evm: a.evm });
      console.log(role, a.id, `funded ${FUND[role]} HBAR`);
    }
  }

  const agent = party("agent");
  const ag = clientFor(agent.id, agent.key);
  const topic = await createTopic(ag, "underwriter: decision log (quotes, refusals, binds, rescues, payouts)", agent.key);
  console.log("topic", topic);
  const policyToken = await createPolicyNft(ag, agent.id, agent.key);
  console.log("policy NFT", policyToken);

  const { pub, wallet } = hederaClients(agent.key as Hex);
  // MockPyth on both networks until there is a Pyth API key for Hermes; every claim it settles is labelled a replay
  const mp = artifact("MockPyth");
  const hp = await wallet.deployContract({ abi: mp.abi, bytecode: mp.bytecode, args: [1n], gas: 3_000_000n });
  const pyth = (await pub.waitForTransactionReceipt({ hash: hp })).contractAddress!;
  console.log("MockPyth", pyth);
  const f = artifact("CoverFactory");
  const h = await wallet.deployContract({ abi: f.abi, bytecode: f.bytecode, args: [agent.evm], gas: 6_000_000n });
  const factory = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress!;
  const template = (await pub.readContract({ address: factory, abi: f.abi, functionName: "template" })) as `0x${string}`;
  console.log("factory", factory, "template", template);

  const identity = await deployIdentity(topic);
  console.log("ERC-8004 identity", identity.identityRegistry, "reputation", identity.reputationRegistry, "agentId", identity.agentId);

  const buyers: HederaDeployment["buyers"] = {};
  for (const b of BUYERS) {
    if (prevBuyers[b.handle] && keys[b.handle] && !local) {
      buyers[b.handle] = prevBuyers[b.handle];
      continue;
    }
    const a = await createAccount(op, local ? 2000 : FUND.buyer);
    buyers[b.handle] = { id: a.id, evm: a.evm };
    keys[b.handle] = a.key;
    saveBuyerKeys(keys);
    console.log("buyer", b.handle, a.id);
  }
  saveDeployment({ network: config.network, topic, policyToken, factory, template, pyth, buyers, identity });
  if (!local) console.log(`operator ${opId} after setup: ${(await hbarBalance(opId)).toFixed(2)} HBAR`);
  op.close();
  ag.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
