import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, config } from "../config.js";

export interface HederaDeployment {
  network: string;
  topic: string; // decision log
  policyToken: string; // HTS NFT
  factory: `0x${string}`;
  template: `0x${string}`;
  pyth: `0x${string}`;
  buyers: Record<string, { id: string; evm: `0x${string}` }>;
  /** ERC-8004 registries on Hedera's EVM and the underwriter's agentId */
  identity?: { identityRegistry: `0x${string}`; reputationRegistry: `0x${string}`; agentId: number };
}

const path = () => resolve(ROOT, `deployments/hedera-${config.network}.json`);
// private keys of the demo buyer agents: gitignored, never logged
const keysPath = () => resolve(ROOT, `.state/hedera-${config.network}-keys.json`);

export function loadDeployment(): HederaDeployment {
  if (!existsSync(path())) throw new Error(`no ${path()}: run npm run setup`);
  return JSON.parse(readFileSync(path(), "utf8"));
}

export function saveDeployment(d: HederaDeployment) {
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(path(), JSON.stringify(d, null, 2));
}

export function buyerKeys(): Record<string, string> {
  return existsSync(keysPath()) ? JSON.parse(readFileSync(keysPath(), "utf8")) : {};
}

export function saveBuyerKeys(k: Record<string, string>) {
  mkdirSync(resolve(ROOT, ".state"), { recursive: true });
  writeFileSync(keysPath(), JSON.stringify(k, null, 2), { mode: 0o600 });
}
