// The fallback way to pay, when a wallet can't do x402: a plain HBAR transfer to the agent with the quote id as the memo, sent
// from any wallet. This is NOT x402: the money arrives before the policy is written, so if binding fails the agent refunds it.
// The agent watches its own account on the mirror node and matches the memo, the sender and the amount.
import { mirror } from "../hedera/client.js";

export const memoFor = (quoteId: string) => `insurable ${quoteId}`;

export interface Incoming {
  txId: string; // mirror form 0.0.x-sss-nnn
  sdkTxId: string; // SDK form 0.0.x@sss.nnn
  from: string;
  tinybars: number;
  at: string; // consensus timestamp
}

interface MirrorTx {
  transaction_id: string;
  consensus_timestamp: string;
  memo_base64?: string;
  result: string;
  transfers?: { account: string; amount: number }[];
}

const toSdk = (mirrorId: string) => {
  const [acct, s, n] = mirrorId.split("-");
  return `${acct}@${s}.${n}`;
};

/** Transfers to `payTo` with this memo since `since` (a consensus timestamp, "seconds.nanos"). */
export async function findTransfers(payTo: string, memo: string, since: string): Promise<Incoming[]> {
  const out: Incoming[] = [];
  let path: string | null = `/transactions?account.id=${payTo}&transactiontype=cryptotransfer&result=success&timestamp=gt:${since}&order=asc&limit=100`;
  for (let i = 0; path && i < 10; i++) {
    const page: { transactions: MirrorTx[]; links?: { next?: string | null } } = await mirror(path);
    for (const t of page.transactions) {
      if (!t.memo_base64 || Buffer.from(t.memo_base64, "base64").toString("utf8") !== memo) continue;
      const credit = t.transfers?.find((x) => x.account === payTo && x.amount > 0)?.amount ?? 0;
      if (credit <= 0) continue;
      out.push({ txId: t.transaction_id, sdkTxId: toSdk(t.transaction_id), from: t.transaction_id.split("-")[0], tinybars: credit, at: t.consensus_timestamp });
    }
    path = page.links?.next ? page.links.next.replace(/^\/api\/v1/, "") : null;
  }
  return out;
}

export interface Watch {
  quoteId: string;
  account: string; // the person's account, the only sender that binds
  tinybars: bigint;
  payTo: string;
  memo: string;
  since: string;
  expiresAt: number;
  state: "waiting" | "received" | "bound" | "refunded" | "expired" | "failed";
  seen: Set<string>;
  note?: string;
}

/** Polls the mirror node every few seconds until a matching transfer arrives or the watch expires. */
export function watch(w: Watch, onTransfer: (t: Incoming, w: Watch) => Promise<"done" | "continue">, onExpire: (w: Watch) => void, everyMs = 3000) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    if (Date.now() > w.expiresAt) {
      w.state = "expired";
      onExpire(w);
      return;
    }
    try {
      for (const t of await findTransfers(w.payTo, w.memo, w.since)) {
        if (w.seen.has(t.txId)) continue;
        w.seen.add(t.txId);
        if ((await onTransfer(t, w)) === "done") {
          stopped = true;
          return;
        }
      }
    } catch {
      // the mirror node trails consensus and sometimes errors: try again on the next tick
    }
    setTimeout(tick, everyMs);
  };
  setTimeout(tick, everyMs);
  return () => { stopped = true; };
}

/** Now, as a mirror-node consensus timestamp. */
export const nowTs = () => {
  const ms = Date.now() - 5_000; // a little slack for clock skew with the network
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1e6).padStart(9, "0")}`;
};
