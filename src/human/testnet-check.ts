// The person flow on Hedera testnet, with Blocky402 as the facilitator, through the page's own wallet code (src/wallet/browser.ts).
// A demo buyer account stands in for a person's wallet: it signs the exact TransactionBody a wallet signs over WalletConnect
// (hedera_signTransaction), so this checks what only a live run can: that Blocky402 verifies and settles the one-node transfer
// the page builds, with its own fee payer. Then the plain-transfer fallback (not x402) on the testnet mirror node.
// Spends from the agent's and that buyer's existing accounts only (a premium of a few hundredths of an HBAR, the policy's cap
// from the agent's reserve, fees). Never touches the operator. The buyer's key stays in .state and is never printed.
//   NETWORK=testnet npx tsx src/human/testnet-check.ts [buyer-handle]   (needs a testnet server: NETWORK=testnet npm run server)
import { AccountId, Hbar, TransferTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { config } from "../config.js";
import { buyerKeys, loadDeployment } from "../hedera/deployments.js";
import { clientFor, keyOf } from "../hedera/client.js";
import { setBase, payX402, plainTransfer, type Wallet } from "../wallet/browser.js";

if (config.network !== "testnet") throw new Error("run with NETWORK=testnet");
const handle = process.argv[2] ?? "founder";
const BASE = process.env.BASE ?? `http://127.0.0.1:${config.port}`;
setBase(BASE);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond: boolean, what: string) => { console.log(`${cond ? "PASS" : "FAIL"}  ${what}`); if (!cond) failures++; };
const get = async <T>(p: string): Promise<T> => (await fetch(BASE + p)).json() as Promise<T>;

const dep = loadDeployment();
const account = dep.buyers[handle]?.id;
const keyHex = buyerKeys()[handle];
if (!account || !keyHex) throw new Error(`no testnet buyer ${handle}`);
const key = keyOf(keyHex);

const wallet: Wallet = {
  kind: "walletconnect", name: `${handle} (demo buyer key, signing like a wallet)`, account, network: "hedera:testnet",
  async signBody(bodyB64) {
    const body = Buffer.from(bodyB64, "base64");
    const t = proto.TransactionBody.decode(body);
    if (!t.cryptoTransfer) throw new Error("refusing to sign anything but a transfer");
    const sig = await key.sign(body);
    const pair = key.type === "secp256k1" ? { pubKeyPrefix: key.publicKey.toBytesRaw(), ECDSASecp256k1: sig } : { pubKeyPrefix: key.publicKey.toBytesRaw(), ed25519: sig };
    return Buffer.from(proto.SignatureMap.encode({ sigPair: [pair] }).finish()).toString("base64");
  },
  associate: async () => { throw new Error("demo buyers have automatic associations"); },
  disconnect: async () => {},
};

async function ask(request: string) {
  const r = await fetch(`${BASE}/api/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, session: `testnet-check-${Date.now()}`, account }) });
  const j = (await r.json()) as { lane?: string; error?: string };
  if (!j.lane) throw new Error(`ask refused: ${j.error}`);
  for (let i = 0; i < 200; i++) {
    const { quote } = await get<{ quote: string | null }>(`/api/lane/${j.lane}`);
    if (quote) return get<{ id: string; verdict: string; premiumTinybars: string | null }>(`/api/quote/${quote}`);
    await sleep(2000);
  }
  throw new Error("no decision within 400 s");
}

async function main() {
  const state = await get<{ network: string; person: { nodeAccountId: string; facilitator: string } }>("/api/state");
  if (state.network !== "testnet") throw new Error("the server is not on testnet");
  const r0 = await get<{ ready: boolean; balanceTinybar: string }>(`/api/account/${account}`);
  console.log(`wallet ${account} (${handle}), ${(Number(r0.balanceTinybar) / 1e8).toFixed(4)} HBAR; facilitator ${state.person.facilitator}`);

  const q1 = await ask("Pay me $1,000 if BTC/USD closes below $20,000 on any day in the next 30 days.");
  ok(q1.verdict === "quote", `quoted ${q1.id}: ${q1.premiumTinybars} tinybars`);
  if (q1.verdict !== "quote") throw new Error("need a quote");
  const steps: string[] = [];
  const paid = await payX402(q1.id, wallet, state.person.nodeAccountId, (s) => steps.push(s.step));
  const res = paid.step === "done" ? (paid.result as { policy: { serial: number; holder: string }; premiumTx: string | null; links: { label: string; url: string }[] }) : null;
  ok(!!res && res.policy.holder === account, `x402 through ${state.person.facilitator}: ${paid.step === "error" ? `${paid.code}: ${paid.message}` : `policy #${res?.policy.serial} for ${res?.policy.holder}`}`);
  if (res) {
    console.log(`      premium ${res.premiumTx}`);
    for (const l of res.links) console.log(`      ${l.label}: ${l.url}`);
  }

  const q2 = await ask("Pay me $1,000 if ETH/USD closes below $500 on any day in the next 30 days.");
  ok(q2.verdict === "quote", `quoted ${q2.id}: ${q2.premiumTinybars} tinybars`);
  if (q2.verdict === "quote") {
    const t = await plainTransfer(q2.id, account);
    const c = clientFor(account, keyHex);
    let txId = "";
    try {
      const tx = await new TransferTransaction()
        .addHbarTransfer(AccountId.fromString(account), Hbar.fromTinybars((-BigInt(t.tinybars)).toString()))
        .addHbarTransfer(AccountId.fromString(t.payTo), Hbar.fromTinybars(t.tinybars))
        .setTransactionMemo(t.memo)
        .execute(c);
      await tx.getReceipt(c);
      txId = tx.transactionId.toString();
    } finally {
      c.close();
    }
    let st: { state: string; policy?: { serial: number; holder: string }; note?: string; links?: { label: string; url: string }[] } = { state: "waiting" };
    for (let i = 0; i < 90 && (st.state === "waiting" || st.state === "received"); i++) { await sleep(2000); st = await get(`/api/transfer/${q2.id}`); }
    ok(st.state === "bound" && st.policy?.holder === account, `plain transfer ${txId} (memo "${t.memo}") → ${st.state}${st.policy ? ` policy #${st.policy.serial}` : ""}${st.note ? `: ${st.note}` : ""}`);
    for (const l of st.links ?? []) console.log(`      ${l.label}: ${l.url}`);
  }
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
