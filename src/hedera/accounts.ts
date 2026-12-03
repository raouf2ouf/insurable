// Who is who. On the local node these are the node's own published dev accounts (hiero local-node README: public, no value).
// On testnet they come from .env (HEDERA_OPERATOR_ID/KEY, created by Raouf) and the accounts the setup script derives from it.
import { config } from "../config.js";

export interface Party {
  id: string; // 0.0.x
  key: string; // hex private key (ECDSA secp256k1)
  evm: `0x${string}`; // EVM address the contracts see
}

// local node: 0.0.1012..1021 are ECDSA accounts with EVM aliases (printed by `hedera start`)
const LOCAL: Record<string, Party> = {
  agent: { id: "0.0.1012", evm: "0x67d8d32e9bf1a9968a5ff53b87d777aa8ebbee69", key: "0x105d050185ccb907fba04dd92d8de9e32c18305e097ab41dadda21489a211524" },
  keeper: { id: "0.0.1013", evm: "0x05fba803be258049a27b820088bab1cad2058871", key: "0x2e1d968b041d84dd120a5860cee60cd83f9374ef527ca86996317ada3d0d03e7" },
};

export const LOCAL_OPERATOR = {
  id: "0.0.2",
  // genesis key of every hiero local node (public)
  key: "302e020100300506032b65700422042091132178e72057a1d7528025956fe39b0b847f200ab59b2fdd367017f3087137",
};

export function party(role: "agent" | "keeper"): Party {
  if (config.network === "local") return LOCAL[role];
  const p = process.env[`HEDERA_${role.toUpperCase()}_ID`];
  const k = process.env[`HEDERA_${role.toUpperCase()}_KEY`];
  const e = process.env[`HEDERA_${role.toUpperCase()}_EVM`];
  if (!p || !k || !e) throw new Error(`testnet ${role} account missing in .env (run the setup script with an operator account)`);
  return { id: p, key: k, evm: e as `0x${string}` };
}
