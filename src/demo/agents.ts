// The demo's buyer agents: each sends its request over HTTP, reads the quote, and pays the premium over x402 from its own Hedera
// account if the price fits its budget. They are simple on purpose: the underwriter is the agent under test.
import { config } from "../config.js";
import { publish } from "../bus.js";
import { buyer } from "./buyers.js";
import { buyerKeys, loadDeployment } from "../hedera/deployments.js";
import { payingFetch } from "../x402/index.js";
import { DEMO_TOKEN } from "../server/ledger.js";
import { activeLoanPolicy } from "../engine/capacity.js";
import type { BoundPolicy } from "../underwriter/book.js";

const BASE = () => `http://127.0.0.1:${config.port}`;

/** `readOnly` (the public site): the agent only reports the policy it holds; it never asks or pays. */
export async function runBuyer(handle: string, opts: { readOnly?: boolean } = {}): Promise<void> {
  const b = buyer(handle);
  const dep = loadDeployment();
  const acct = dep.buyers[handle];
  const key = buyerKeys()[handle];
  // a loan's agent that already holds an open policy on its loan does not buy a second one (one loss, one policy): no request,
  // no model call, no premium. The underwriter would refuse it anyway (capacity: "already covers this loan").
  if (b.context?.marketId && b.context?.borrower) {
    const st = (await (await fetch(`${BASE()}/api/state`)).json()) as { book: BoundPolicy[] };
    const held = activeLoanPolicy(st.book.filter((p) => p.holder === acct?.id || p.buyer === handle), String(b.context.marketId), String(b.context.borrower));
    if (held) {
      publish({ lane: handle, kind: "buyer", title: `${b.name}: already covered by #${held.serial} (until ${held.endsAt.slice(0, 10)}), so it does not buy again: one loss, one policy`, detail: { policy: held } });
      return;
    }
  }
  if (opts.readOnly) {
    publish({ lane: handle, kind: "buyer", title: `${b.name}: holds no open policy on its loan, and on the public site it does not buy one (that would write a policy from our accounts)` });
    return;
  }
  publish({ lane: handle, kind: "buyer", title: `${b.name} (${acct?.id}) asks: "${b.request}"` });
  const q = await (await fetch(`${BASE()}/api/quote`, { method: "POST", headers: { "content-type": "application/json", "x-insurable-demo": DEMO_TOKEN }, body: JSON.stringify({ buyer: handle, request: b.request, context: b.context }) })).json() as {
    id: string; verdict: string; premiumUsd?: number; coverUsd?: number; error?: string;
  };
  if (q.error) throw new Error(q.error);
  if (q.verdict !== "quote") {
    publish({ lane: handle, kind: "buyer", title: `${b.name}: refused, reads the counter-offer` });
    return;
  }
  // budget: a buyer pays up to 10% of cover
  if (q.premiumUsd! > q.coverUsd! * 0.1) {
    publish({ lane: handle, kind: "buyer", title: `${b.name}: premium over budget, walks away` });
    return;
  }
  const pay = payingFetch(acct.id, key, 10_000_000_000n);
  const r = await pay(`${BASE()}/api/bind/${q.id}`, { method: "POST" });
  const out = await r.json() as { error?: string; policy?: { serial: number } };
  if (!r.ok) throw new Error(`bind failed: ${out.error ?? r.status}`);
  publish({ lane: handle, kind: "buyer", title: `${b.name}: holds policy #${out.policy!.serial}` });
}
