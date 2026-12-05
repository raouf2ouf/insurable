// One switch: NETWORK=local (Hedera local node) or NETWORK=testnet (Hedera testnet). The Base side is an anvil fork of Base mainnet
// in both modes: the showcase loan exists only there, and nothing is ever sent to mainnet.
// Secrets come from .env (gitignored) and are never logged.
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");

function loadDotEnv() {
  const p = resolve(ROOT, ".env");
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

export type NetworkName = "local" | "testnet";

export interface HederaNet {
  /** CAIP-2 id used in x402 messages. The local node speaks the testnet dialect. */
  caip2: "hedera:testnet";
  /** consensus node endpoint, e.g. 127.0.0.1:50211 (local) or undefined (SDK's testnet list) */
  nodeUrl?: string;
  nodeAccountId?: string;
  mirrorUrl: string;
  explorer: (kind: "transaction" | "topic" | "token" | "account" | "contract", id: string) => string;
  /** x402 facilitator: "local" = in-process, else a base URL (Blocky402) */
  facilitator: "local" | string;
  usdcToken?: string; // testnet USDC; on local the agent mints its own test USDC
  saucerswapRouter?: string;
}

export interface EvmNet {
  name: "base-fork";
  chainId: number;
  rpcUrl: string;
  explorer: (kind: "tx" | "address", id: string) => string;
  morpho: `0x${string}`;
  uniswapV3Router?: `0x${string}`;
  uniswapV4PoolManager: `0x${string}`;
}

export interface Config {
  network: NetworkName;
  hedera: HederaNet;
  evm: EvmNet;
  modelBackend: "cli" | "api";
  model: string;
  port: number;
  /** testnet and local money are play money: $1 of cover is reserved and paid as `moneyScale` USD worth of HBAR */
  moneyScale: number;
}

const NETWORK = (process.env.NETWORK ?? "local") as NetworkName;

const hederaLocal: HederaNet = {
  caip2: "hedera:testnet",
  nodeUrl: process.env.HEDERA_LOCAL_NODE ?? "127.0.0.1:50211",
  nodeAccountId: "0.0.3",
  mirrorUrl: process.env.HEDERA_LOCAL_MIRROR ?? "http://127.0.0.1:5551",
  explorer: (kind, id) => `http://localhost:8090/#/devnet/${kind}/${id}`,
  facilitator: "local",
};

const hederaTestnet: HederaNet = {
  caip2: "hedera:testnet",
  mirrorUrl: "https://testnet.mirrornode.hedera.com",
  explorer: (kind, id) => `https://hashscan.io/testnet/${kind}/${id}`,
  facilitator: "https://api.testnet.blocky402.com",
  usdcToken: "0.0.429274",
  saucerswapRouter: "0.0.1414040",
};

const baseFork: EvmNet = {
  name: "base-fork",
  chainId: 8453,
  rpcUrl: process.env.ANVIL_URL ?? "http://127.0.0.1:18545", // 8545-8547 belong to the Hedera local node
  explorer: (kind, id) => `local-fork:${kind}/${id}`,
  morpho: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  uniswapV3Router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  uniswapV4PoolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
};

export const config: Config = {
  network: NETWORK,
  hedera: NETWORK === "testnet" ? hederaTestnet : hederaLocal,
  evm: baseFork,
  modelBackend: (process.env.MODEL_BACKEND as "cli" | "api") ?? (process.env.ANTHROPIC_API_KEY_UNDERWRITER ? "api" : "cli"),
  model: process.env.MODEL ?? "claude-opus-5-5",
  port: Number(process.env.PORT ?? 4402),
  // 1:10,000 on the local node; 1:20,000 on testnet, so the demo fits the 1,000 testnet HBAR budget with HBAR near $0.05
  moneyScale: Number(process.env.MONEY_SCALE ?? (NETWORK === "testnet" ? 5e-5 : 1e-4)),
};

/** How on-screen text names the money scale: every HBAR amount says what it stands for. */
export const scaleName = () => (config.network === "local" ? "local-node scale" : config.network === "testnet" ? "testnet scale" : "scale");

export function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing ${name} in .env`);
  return v;
}
