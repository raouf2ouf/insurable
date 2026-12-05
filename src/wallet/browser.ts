// In the browser: a person pays the premium from their own Hedera wallet over x402.
//
// x402 "exact" on Hedera wants a TransferTransaction (buyer -> agent) whose transaction id belongs to the facilitator's fee payer,
// signed by the buyer only; the facilitator adds its signature and submits. Wallets sign over WalletConnect with
// `hedera_signTransaction`, which takes ONE TransactionBody. The facilitator checks the buyer's signature on every node's copy of
// the transaction, so this page builds the transfer for a single node: one body, one signature, nothing left unsigned.
//
// Two wallets speak the same interface:
//   - WalletConnect (HashPack and other Hedera wallets), testnet;
//   - the local test wallet (local node only, where no real wallet can connect), labelled as such on the page.
// The extension discovery messages (hedera-extension-*) follow @hashgraph/hedera-wallet-connect (Apache-2.0), which defines them.
import { SignClient } from "@walletconnect/sign-client";
import { AccountId, Hbar, TokenAssociateTransaction, TokenId, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import QRCode from "qrcode";

export interface Wallet {
  kind: "walletconnect" | "test";
  name: string;
  account: string; // 0.0.x
  network: string; // hedera:testnet, hedera:mainnet, or "local"
  /** hedera_signTransaction: sign one TransactionBody (base64), get a SignatureMap (base64). Never submits. */
  signBody(bodyB64: string): Promise<string>;
  /** Link the policy token to this account (the person pays the small fee). Returns the transaction id. */
  associate(token: string, nodeAccountId: string): Promise<string>;
  disconnect(): Promise<void>;
}

let BASE = "";
/** Where the agent's API is: the page's own origin by default (the self-test sets the full URL). */
export function setBase(base: string) { BASE = base.replace(/\/$/, ""); }

const b64 = (u: Uint8Array) => { let s = ""; for (const c of u) s += String.fromCharCode(c); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------------------------------------------------------------- the x402 payment

export type PayStep =
  | { step: "asking" }
  | { step: "sign"; hbar: string; payTo: string; feePayer: string }
  | { step: "binding" }
  | { step: "done"; result: unknown }
  | { step: "error"; code: "refused" | "expired" | "not-associated" | "insufficient-hbar" | "already-bound" | "failed"; message: string; detail?: unknown };

/** Builds the transfer x402 expects, for one node, and returns it frozen with its body bytes. */
export function buildPayment(req: PaymentRequirements, payer: string, nodeAccountId: string) {
  const feePayer = String((req.extra as { feePayer?: string })?.feePayer ?? "");
  if (!feePayer) throw new Error("the payment requirements name no fee payer");
  if (req.asset !== "0.0.0") throw new Error(`this page pays in HBAR only, not ${req.asset}`);
  const amount = BigInt(req.amount);
  const tx = new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(payer), Hbar.fromTinybars((-amount).toString()))
    .addHbarTransfer(AccountId.fromString(req.payTo), Hbar.fromTinybars(amount.toString()))
    .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
    .setNodeAccountIds([AccountId.fromString(nodeAccountId)])
    .freeze();
  const list = proto.TransactionList.decode(tx.toBytes());
  if (list.transactionList.length !== 1) throw new Error("expected a single-node transaction");
  const signed = proto.SignedTransaction.decode(list.transactionList[0].signedTransactionBytes!);
  return { tx, bodyBytes: signed.bodyBytes!, feePayer, amount };
}

/** Adds the wallet's signature map to the single-node transaction and returns it as base64 bytes. */
export function attachSignature(txBytes: Uint8Array, sigMapB64: string): string {
  const list = proto.TransactionList.decode(txBytes);
  const sig = proto.SignatureMap.decode(unb64(sigMapB64));
  if (!sig.sigPair?.length) throw new Error("the wallet returned no signature");
  const out = list.transactionList.map((t) => {
    const s = proto.SignedTransaction.decode(t.signedTransactionBytes!);
    const pairs = [...(s.sigMap?.sigPair ?? []), ...sig.sigPair!];
    return { signedTransactionBytes: proto.SignedTransaction.encode({ bodyBytes: s.bodyBytes, sigMap: { sigPair: pairs } }).finish() };
  });
  return b64(proto.TransactionList.encode({ transactionList: out }).finish());
}

/** POST /api/bind/:quote: answers 402, the wallet signs the transfer, the page retries with the payment; the server verifies,
 *  writes the policy, then settles. Nothing is charged unless the policy is written. */
export async function payX402(quote: string, w: Wallet, nodeAccountId: string, on: (s: PayStep) => void): Promise<PayStep> {
  const url = `/api/bind/${quote}`;
  const done = (s: PayStep) => { on(s); return s; };
  on({ step: "asking" });
  const first = await fetch(BASE + url, { method: "POST" });
  if (first.status !== 402) {
    const j = await first.json().catch(() => ({}));
    return done({ step: "error", code: first.status === 409 ? "already-bound" : "failed", message: j.error ?? `unexpected ${first.status}` });
  }
  const header = first.headers.get("PAYMENT-REQUIRED");
  const required: PaymentRequired = header ? decodePaymentRequiredHeader(header) : await first.json();
  const req = required.accepts.find((a) => a.scheme === "exact" && a.network.startsWith("hedera:") && a.asset === "0.0.0");
  if (!req) return done({ step: "error", code: "failed", message: "the agent asked for a payment this page can't make" });
  const { tx, bodyBytes, feePayer, amount } = buildPayment(req, w.account, nodeAccountId);
  on({ step: "sign", hbar: (Number(amount) / 1e8).toFixed(4), payTo: req.payTo, feePayer });
  let sigMap: string;
  try {
    sigMap = await w.signBody(b64(bodyBytes));
  } catch (e) {
    return done({ step: "error", code: "refused", message: `the wallet did not sign: ${(e as Error).message}` });
  }
  const transaction = attachSignature(tx.toBytes(), sigMap);
  const payload = { x402Version: 2, resource: required.resource, accepted: req, payload: { transaction } };
  on({ step: "binding" });
  const second = await fetch(BASE + url, { method: "POST", headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as never) } });
  const j = await second.json().catch(() => ({}));
  if (second.ok) return done({ step: "done", result: j });
  const msg = String(j.error ?? `payment failed (${second.status})`);
  const code = j.blocker === "not-associated" ? "not-associated"
    : /expired|TRANSACTION_EXPIRED|valid start/i.test(msg) ? "expired"
    : /insufficient|INSUFFICIENT_PAYER_BALANCE/i.test(msg) ? "insufficient-hbar"
    : second.status === 409 && /already/.test(msg) ? "already-bound" : "failed";
  return done({ step: "error", code, message: msg, detail: j });
}

/** The fallback: a plain transfer with the quote id as memo (not x402). Asks the server for the details and starts its watch. */
export async function plainTransfer(quote: string, account: string) {
  const r = await fetch(`${BASE}/api/transfer/${quote}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account }) });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error ?? `transfer setup failed (${r.status})`), { detail: j });
  return j as { payTo: string; tinybars: string; hbar: string; memo: string; expiresAt: number };
}

// ---------------------------------------------------------------- the local test wallet (local node only)

/** The local test wallet; `fresh` makes a new account (no token links yet) instead of reusing this server's last one. */
export async function testWallet(fresh = false): Promise<Wallet> {
  const r = await fetch(`${BASE}/api/dev/wallet${fresh ? "?fresh" : ""}`);
  if (!r.ok) throw new Error((await r.json()).error);
  const { id } = await r.json();
  const post = async (p: string, body: unknown) => {
    const x = await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await x.json();
    if (!x.ok) throw new Error(j.error);
    return j;
  };
  return {
    kind: "test", name: "local test wallet", account: id, network: "local",
    signBody: async (body) => (await post("/api/dev/wallet/sign", { transactionBody: body })).signatureMap,
    associate: async () => (await post("/api/dev/wallet/associate", {})).txId,
    disconnect: async () => {},
  };
}

/** Local node only: send the plain transfer from the test wallet, as a person would from their wallet's send screen. */
export async function testWalletTransfer(quote: string): Promise<string> {
  const x = await fetch(`${BASE}/api/dev/wallet/transfer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quote }) });
  const j = await x.json();
  if (!x.ok) throw new Error(j.error);
  return j.txId;
}

// ---------------------------------------------------------------- WalletConnect (HashPack and other Hedera wallets)

const METHODS = ["hedera_signTransaction", "hedera_signAndExecuteTransaction", "hedera_getNodeAddresses"];
const EVENTS = ["chainChanged", "accountsChanged"];

interface Extension { id: string; name?: string; icon?: string }

/** Hedera wallet extensions answer a postMessage query (the protocol of @hashgraph/hedera-wallet-connect). */
export function findExtensions(waitMs = 700): Promise<Extension[]> {
  return new Promise((resolve) => {
    const found: Extension[] = [];
    const on = (e: MessageEvent) => {
      if (e.data?.type === "hedera-extension-response" && e.data.metadata?.id && !found.some((f) => f.id === e.data.metadata.id)) found.push(e.data.metadata);
    };
    window.addEventListener("message", on);
    window.postMessage({ type: "hedera-extension-query" }, "*");
    setTimeout(() => { window.removeEventListener("message", on); resolve(found); }, waitMs);
  });
}

export type ConnectStep = { step: "pairing"; uri: string; qr: string; extension?: Extension } | { step: "approved"; account: string; network: string };

let client: Awaited<ReturnType<typeof SignClient.init>> | null = null;

export async function connectWalletConnect(projectId: string, on: (s: ConnectStep) => void, preferExtension = true): Promise<Wallet> {
  client ??= await SignClient.init({
    projectId,
    metadata: { name: "Insurable", description: "Tell it what you are afraid of losing; it says whether that is insurable, at what price, or why not.", url: location.origin, icons: [`${location.origin}/icon.svg`] },
  });
  const c = client;
  const { uri, approval } = await c.connect({
    optionalNamespaces: { hedera: { chains: ["hedera:testnet", "hedera:mainnet"], methods: METHODS, events: EVENTS } },
  });
  if (!uri) throw new Error("WalletConnect gave no pairing link");
  const ext = preferExtension ? (await findExtensions())[0] : undefined;
  if (ext) window.postMessage({ type: `hedera-extension-connect-${ext.id}`, pairingString: uri }, "*");
  on({ step: "pairing", uri, qr: await QRCode.toDataURL(uri, { margin: 1, width: 240 }), extension: ext });
  const session = await approval();
  const acct = session.namespaces.hedera?.accounts?.[0]; // hedera:testnet:0.0.x
  if (!acct) throw new Error("the wallet shared no Hedera account");
  const [ns, net, account] = acct.split(":");
  const network = `${ns}:${net}`;
  on({ step: "approved", account, network });
  const request = <T>(method: string, params: Record<string, unknown>) => {
    if (ext) window.postMessage({ type: `hedera-extension-open-${ext.id}` }, "*");
    return c.request<T>({ topic: session.topic, chainId: network, request: { method, params } });
  };
  return {
    kind: "walletconnect", name: session.peer.metadata.name || ext?.name || "Hedera wallet", account, network,
    signBody: async (transactionBody) => (await request<{ signatureMap: string }>("hedera_signTransaction", { signerAccountId: acct, transactionBody })).signatureMap,
    associate: async (token, nodeAccountId) => {
      const tx = new TokenAssociateTransaction()
        .setAccountId(AccountId.fromString(account))
        .setTokenIds([TokenId.fromString(token)])
        .setTransactionId(TransactionId.generate(AccountId.fromString(account)))
        .setNodeAccountIds([AccountId.fromString(nodeAccountId)])
        .freeze();
      const r = await request<{ transactionId?: string }>("hedera_signAndExecuteTransaction", { signerAccountId: acct, transactionList: b64(tx.toBytes()) });
      return r.transactionId ?? tx.transactionId!.toString();
    },
    disconnect: async () => { await c.disconnect({ topic: session.topic, reason: { code: 6000, message: "user disconnected" } }).catch(() => {}); },
  };
}
