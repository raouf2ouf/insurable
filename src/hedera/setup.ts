// One-time setup of the Hedera side: decision-log topic, policy NFT collection, the policy factory (and, on the local node, a
// MockPyth), seed capacity for the reviewed recipes, and the demo buyer agents' accounts.
import { type Hex } from "viem";
import { config } from "../config.js";
import { LOCAL_OPERATOR, party } from "./accounts.js";
import { clientFor, createAccount, createPolicyNft, createTopic } from "./client.js";
import { saveDeployment, saveBuyerKeys, buyerKeys, type HederaDeployment } from "./deployments.js";
import { artifact, hederaClients } from "../evm/chains.js";
import { BUYERS } from "../demo/buyers.js";
import { deployIdentity } from "../identity/erc8004.js";

const PYTH_HEDERA = "0xA2aa501b19aff244D90cc15a4Cf739D2725B5729"; // Pyth on Hedera testnet and mainnet (docs.pyth.network contract addresses)

async function main() {
  const agent = party("agent");
  const opId = config.network === "local" ? LOCAL_OPERATOR.id : process.env.HEDERA_OPERATOR_ID!;
  const opKey = config.network === "local" ? LOCAL_OPERATOR.key : process.env.HEDERA_OPERATOR_KEY!;
  const op = clientFor(opId, opKey);
  const ag = clientFor(agent.id, agent.key);

  const topic = await createTopic(ag, "underwriter: decision log (quotes, refusals, binds, rescues, payouts)", agent.key);
  console.log("topic", topic);
  const policyToken = await createPolicyNft(ag, agent.id, agent.key);
  console.log("policy NFT", policyToken);

  const { pub, wallet } = hederaClients(agent.key as Hex);
  let pyth: `0x${string}` = PYTH_HEDERA;
  if (config.network === "local") {
    const mp = artifact("MockPyth");
    const h = await wallet.deployContract({ abi: mp.abi, bytecode: mp.bytecode, args: [1n] });
    pyth = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress!;
    console.log("MockPyth", pyth);
  }
  const f = artifact("CoverFactory");
  const h = await wallet.deployContract({ abi: f.abi, bytecode: f.bytecode, args: [agent.evm], gas: 6_000_000n });
  const factory = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress!;
  const template = (await pub.readContract({ address: factory, abi: f.abi, functionName: "template" })) as `0x${string}`;
  console.log("factory", factory, "template", template);

  const identity = await deployIdentity(topic);
  console.log("ERC-8004 identity", identity.identityRegistry, "reputation", identity.reputationRegistry, "agentId", identity.agentId);

  const keys = buyerKeys();
  const buyers: HederaDeployment["buyers"] = {};
  for (const b of BUYERS) {
    const a = await createAccount(op, config.network === "local" ? 2000 : 20);
    buyers[b.handle] = { id: a.id, evm: a.evm };
    keys[b.handle] = a.key;
    console.log("buyer", b.handle, a.id);
  }
  saveBuyerKeys(keys);
  saveDeployment({ network: config.network, topic, policyToken, factory, template, pyth, buyers, identity });
  op.close();
  ag.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
