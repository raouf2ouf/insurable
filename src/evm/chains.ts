// viem clients for the two EVMs: Hedera's (policies, via the JSON-RPC relay) and Base (loans and the rescue, anvil fork or Sepolia).
import { createPublicClient, createWalletClient, defineChain, http, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, config } from "../config.js";

export const hederaEvm = config.network === "local"
  ? defineChain({ id: 298, name: "Hedera local", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [process.env.HEDERA_LOCAL_RELAY ?? "http://127.0.0.1:7546"] } } })
  : defineChain({ id: 296, name: "Hedera testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: [process.env.HEDERA_TESTNET_RELAY ?? "https://testnet.hashio.io/api"] } } });

export const baseEvm = defineChain({
  id: config.evm.chainId, name: config.evm.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.evm.rpcUrl] } },
});

export function hederaClients(keyHex: Hex) {
  const account = privateKeyToAccount(keyHex);
  const transport = http(hederaEvm.rpcUrls.default.http[0], { timeout: 60_000 });
  return {
    account,
    pub: createPublicClient({ chain: hederaEvm, transport }),
    wallet: createWalletClient({ chain: hederaEvm, transport, account }),
  };
}

export function baseClients(keyHex: Hex) {
  const account = privateKeyToAccount(keyHex);
  const transport = http(baseEvm.rpcUrls.default.http[0], { timeout: 60_000 });
  return {
    account,
    pub: createPublicClient({ chain: baseEvm, transport }),
    wallet: createWalletClient({ chain: baseEvm, transport, account }),
  };
}

/** ABI and creation bytecode from Foundry's out/ (built from contracts/src, the reviewed code). */
export function artifact(name: string): { abi: Abi; bytecode: Hex; deployedBytecode: Hex } {
  const j = JSON.parse(readFileSync(resolve(ROOT, `contracts/out/${name}.sol/${name}.json`), "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object, deployedBytecode: j.deployedBytecode.object };
}

/** On Hedera, msg.value and balances inside contracts are tinybars (1e8 per HBAR); the relay takes value in weibars (1e18). */
export const TINYBAR_PER_HBAR = 100_000_000n;
export const WEIBAR_PER_TINYBAR = 10_000_000_000n;
export const hbarToTinybar = (hbar: number) => BigInt(Math.round(hbar * 1e8));
