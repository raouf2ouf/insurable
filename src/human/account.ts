// Can this Hedera account buy a policy right now? Read from the mirror node before any money moves: the account exists, holds
// enough HBAR for the premium, and can receive the policy NFT (associated with the token, or a free automatic-association slot).
// Binding mints and writes the policy before the premium settles, so an account that can't receive the NFT must be caught here.
import type { Hex } from "viem";
import { mirror } from "../hedera/client.js";
import { loadDeployment } from "../hedera/deployments.js";

export const ACCOUNT_ID = /^0\.0\.\d{1,12}$/;

export interface Readiness {
  account: string;
  exists: boolean;
  evm?: Hex;
  keyType?: string;
  balanceTinybar?: number;
  token: string;
  /** already holds an association with the policy token */
  associated: boolean;
  /** a free automatic-association slot would take the NFT without an association step */
  autoSlot: boolean;
  /** enough HBAR for the premium plus a margin for fees (when a premium is given) */
  funded: boolean;
  ready: boolean;
  /** first thing blocking the purchase, in words a person can act on */
  blocker?: "no-account" | "not-associated" | "insufficient-hbar";
}

interface MirrorAccount {
  account: string;
  evm_address?: string;
  deleted?: boolean;
  balance?: { balance: number };
  max_automatic_token_associations?: number;
  key?: { _type: string; key: string } | null;
}
interface MirrorTokens { tokens: { token_id: string; automatic_association?: boolean }[]; links?: { next?: string | null } }

/** Fee margin a person keeps on top of the premium: the association (if needed) and network fees, in tinybars. */
const FEE_MARGIN = 10_000_000; // 0.1 HBAR

export async function readiness(account: string, premiumTinybar?: bigint): Promise<Readiness> {
  if (!ACCOUNT_ID.test(account)) throw new Error("not a Hedera account id (0.0.x)");
  const token = loadDeployment().policyToken;
  const base: Readiness = { account, exists: false, token, associated: false, autoSlot: false, funded: false, ready: false, blocker: "no-account" };
  let a: MirrorAccount;
  try {
    a = await mirror<MirrorAccount>(`/accounts/${account}`);
  } catch {
    return base;
  }
  if (a.deleted) return base;
  const held = await mirror<MirrorTokens>(`/accounts/${account}/tokens?token.id=${token}`);
  const associated = held.tokens.some((t) => t.token_id === token);
  const max = a.max_automatic_token_associations ?? 0;
  let autoSlot = max === -1;
  if (!autoSlot && max > 0 && !associated) {
    // count the slots already used by automatic associations
    let used = 0;
    let next: string | null | undefined = `/accounts/${account}/tokens?limit=100`;
    for (let i = 0; next && i < 20; i++) {
      const page: MirrorTokens = await mirror<MirrorTokens>(next.replace(/^\/api\/v1/, ""));
      used += page.tokens.filter((t) => t.automatic_association).length;
      next = page.links?.next;
    }
    autoSlot = used < max;
  }
  const balance = a.balance?.balance ?? 0;
  const funded = premiumTinybar === undefined || balance >= Number(premiumTinybar) + FEE_MARGIN;
  const canReceive = associated || autoSlot;
  return {
    account, exists: true, evm: (a.evm_address ?? undefined) as Hex | undefined, keyType: a.key?._type, balanceTinybar: balance, token,
    associated, autoSlot, funded, ready: canReceive && funded,
    blocker: !canReceive ? "not-associated" : !funded ? "insufficient-hbar" : undefined,
  };
}
