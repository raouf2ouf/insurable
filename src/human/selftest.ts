// The person flow end to end on the local node, through the same code the page runs (src/wallet/browser.ts) and the local test
// wallet: ask, association check, x402 refused before association (nothing charged), association, x402 payment, a second payment
// refused, the plain-transfer fallback, and the refund when a transfer arrives for a quote that is already bound.
// Needs a running local server (npm run demo). Spends only local-node HBAR. Usage: npm run selftest:person
import { setBase, testWallet, payX402, plainTransfer, testWalletTransfer, type PayStep } from "../wallet/browser.js";

const BASE = process.env.BASE ?? "http://127.0.0.1:4402";
setBase(BASE);
const MIRROR = process.env.HEDERA_LOCAL_MIRROR ?? "http://127.0.0.1:5551";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond: boolean, what: string) => { console.log(`${cond ? "PASS" : "FAIL"}  ${what}`); if (!cond) failures++; };

async function get<T>(p: string): Promise<T> { return (await fetch(BASE + p)).json() as Promise<T>; }
async function mirror<T>(p: string): Promise<T> { return (await fetch(`${MIRROR}/api/v1${p}`)).json() as Promise<T>; }
const balance = async (id: string) => (await mirror<{ balance: { balance: number } }>(`/accounts/${id}`)).balance.balance;

async function ask(request: string): Promise<{ id: string; verdict: string; premiumTinybars: string | null }> {
  const r = await fetch(`${BASE}/api/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, session: `selftest-${Date.now()}` }) });
  const j = await r.json() as { lane?: string; error?: string };
  if (!j.lane) throw new Error(`ask refused: ${j.error}`);
  for (let i = 0; i < 200; i++) {
    const { quote } = await get<{ quote: string | null }>(`/api/lane/${j.lane}`);
    if (quote) return get(`/api/quote/${quote}`);
    await sleep(2000);
  }
  throw new Error("no decision within 400 s");
}

async function main() {
  const state = await get<{ hedera: { policyToken: string }; person: { nodeAccountId: string } }>("/api/state");
  const token = state.hedera.policyToken;
  const node = state.person.nodeAccountId;
  const w = await testWallet(true);
  console.log(`test wallet ${w.account}, policy token ${token}`);

  // the mirror node trails consensus by a few seconds: wait until it knows the new account
  let r0 = await get<{ exists: boolean; blocker?: string; associated: boolean; autoSlot: boolean }>(`/api/account/${w.account}`);
  for (let i = 0; i < 15 && !r0.exists; i++) { await sleep(1000); r0 = await get(`/api/account/${w.account}`); }
  ok(!r0.associated && !r0.autoSlot && r0.blocker === "not-associated", "a fresh wallet (no automatic associations) is reported as not able to receive the policy NFT");

  const q1 = await ask("Pay me $1,000 if ETH/USD closes below $500 on any day in the next 30 days.");
  ok(q1.verdict === "quote", `first request quoted (${q1.id})`);
  if (q1.verdict !== "quote") throw new Error("need a quote to continue");

  const before = await balance(w.account);
  const steps: PayStep["step"][] = [];
  const early = await payX402(q1.id, w, node, (s) => steps.push(s.step));
  ok(early.step === "error" && early.code === "not-associated", `x402 before association is refused: ${early.step === "error" ? early.message : early.step}`);
  await sleep(4000);
  ok((await balance(w.account)) === before, "and nothing was charged (balance unchanged on the mirror node)");

  const assoc = await w.associate(token, node);
  await sleep(4000);
  const r1 = await get<{ associated: boolean; ready: boolean }>(`/api/account/${w.account}?quote=${q1.id}`);
  ok(r1.associated && r1.ready, `after the association (${assoc}) the account is ready`);

  const paid = await payX402(q1.id, w, node, (s) => steps.push(s.step));
  const res = paid.step === "done" ? paid.result as { policy: { serial: number; holder: string }; premiumTx: string | null } : null;
  ok(!!res && res.policy.holder === w.account, `x402 payment wrote policy #${res?.policy.serial} for ${res?.policy.holder} (premium tx ${res?.premiumTx})`);
  if (res) {
    await sleep(4000);
    const nft = await mirror<{ account_id: string }>(`/tokens/${token}/nfts/${res.policy.serial}`);
    ok(nft.account_id === w.account, `the mirror node shows NFT #${res.policy.serial} in ${nft.account_id}`);
  }
  const again = await payX402(q1.id, w, node, () => {});
  ok(again.step === "error" && again.code === "already-bound", "a second payment for the same quote is refused before signing");

  // the fallback: a plain transfer with the quote id as memo
  const q2 = await ask("Pay me $1,000 if BTC/USD closes below $10,000 on any day in the next 30 days.");
  ok(q2.verdict === "quote", `second request quoted (${q2.id})`);
  if (q2.verdict === "quote") {
    const t = await plainTransfer(q2.id, w.account);
    ok(t.memo === `insurable ${q2.id}` && t.tinybars === q2.premiumTinybars, `transfer details: ${t.hbar} HBAR to ${t.payTo}, memo "${t.memo}"`);
    const tx = await testWalletTransfer(q2.id);
    let st: { state: string; policy?: { serial: number; holder: string }; note?: string } = { state: "waiting" };
    for (let i = 0; i < 60 && (st.state === "waiting" || st.state === "received"); i++) { await sleep(2000); st = await get(`/api/transfer/${q2.id}`); }
    ok(st.state === "bound" && st.policy?.holder === w.account, `plain transfer ${tx} wrote policy #${st.policy?.serial} (${st.state}${st.note ? `: ${st.note}` : ""})`);
  }

  // a transfer for a quote that gets bound first (here: over x402) is refunded automatically
  const q3 = await ask("Pay me $1,000 if SOL/USD closes below $10 on any day in the next 30 days.");
  ok(q3.verdict === "quote", `third request quoted (${q3.id})`);
  if (q3.verdict === "quote") {
    await plainTransfer(q3.id, w.account);
    const p3 = await payX402(q3.id, w, node, () => {});
    ok(p3.step === "done", "third quote bound over x402 first");
    const b0 = await balance(w.account);
    await testWalletTransfer(q3.id);
    let st: { state: string; refundTx?: string | null } = { state: "waiting" };
    for (let i = 0; i < 60 && (st.state === "waiting" || st.state === "received"); i++) { await sleep(2000); st = await get(`/api/transfer/${q3.id}`); }
    await sleep(4000);
    const b1 = await balance(w.account);
    ok(st.state === "refunded" && !!st.refundTx, `the late transfer was refunded (${st.refundTx})`);
    ok(b0 - b1 < 5_000_000, `the wallet is back within fees: ${((b0 - b1) / 1e8).toFixed(4)} HBAR spent on fees`);
  }
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
