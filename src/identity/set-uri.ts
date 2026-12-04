// Rewrites agent #N's ERC-8004 registration file on-chain (setAgentURI) to the one the server serves, reads tokenURI back, checks
// the two are identical, and logs the change on HCS. Used once on testnet to put the name Insurable on-chain without redeploying.
//   NETWORK=testnet npx tsx src/identity/set-uri.ts
import { createHash } from "node:crypto";
import { type Hex } from "viem";
import { artifact, hederaClients } from "../evm/chains.js";
import { party } from "../hedera/accounts.js";
import { loadDeployment } from "../hedera/deployments.js";
import { hcs, hederaEvmLink } from "../underwriter/bind.js";
import { registrationFile } from "./erc8004.js";

const dep = loadDeployment();
if (!dep.identity) throw new Error("no ERC-8004 identity in the deployment");
const { identityRegistry, agentId } = dep.identity;
const { pub, wallet } = hederaClients(party("agent").key as Hex);
const abi = artifact("IdentityRegistry").abi;
const decode = (uri: string) => Buffer.from(uri.replace(/^data:application\/json;base64,/, ""), "base64").toString("utf8");

const json = JSON.stringify(registrationFile(agentId, identityRegistry, dep.topic));
const before = decode((await pub.readContract({ address: identityRegistry, abi, functionName: "tokenURI", args: [BigInt(agentId)] })) as string);
console.log(`agent #${agentId} on-chain name before: ${JSON.parse(before).name}`);
if (before === json) {
  console.log("on-chain registration already matches the served file: nothing to send");
  process.exit(0);
}

const hash = await wallet.writeContract({
  address: identityRegistry, abi, functionName: "setAgentURI", gas: 1_500_000n,
  args: [BigInt(agentId), `data:application/json;base64,${Buffer.from(json).toString("base64")}`],
});
const rc = await pub.waitForTransactionReceipt({ hash });
if (rc.status !== "success") throw new Error(`setAgentURI reverted (${hash})`);
const after = decode((await pub.readContract({ address: identityRegistry, abi, functionName: "tokenURI", args: [BigInt(agentId)] })) as string);
const sha256 = createHash("sha256").update(after).digest("hex");
console.log(`setAgentURI ${rc.status}: ${hederaEvmLink(hash)}`);
console.log(`on-chain name after: ${JSON.parse(after).name}; tokenURI equals the registration file: ${after === json}; sha256 ${sha256}`);
if (after !== json) throw new Error("tokenURI differs from the registration file");
const l = await hcs("identity", { t: "agent-uri", agentId, registry: identityRegistry, name: JSON.parse(after).name, tx: hash, sha256 });
console.log(`logged on HCS #${l.sequence}: ${l.link}`);
process.exit(0);
