// x402 on Hedera, both sides. The agent sells binding (the premium) over x402; buyer agents pay with the official @x402/hedera
// client. Facilitator: in-process on the local node (same scheme code, fee payer = the keeper account); Blocky402 on testnet.
import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import {
  createClientHederaSigner, createHederaClient, createHederaPreflightTransfer, createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature, toFacilitatorHederaSigner, PrivateKey as X402Key,
} from "@x402/hedera";
import { ExactHederaScheme as ClientScheme } from "@x402/hedera/exact/client";
import { ExactHederaScheme as FacilitatorScheme } from "@x402/hedera/exact/facilitator";
import { wrapFetchWithPayment } from "@x402/fetch";
import { config } from "../config.js";
import { party } from "../hedera/accounts.js";

/** @x402/hedera bundles its own SDK copy: keys for it must come from its PrivateKey class. */
function keyOf(hex: string) {
  const h = hex.replace(/^0x/, "");
  return h.startsWith("30") && h.length > 64 ? X402Key.fromStringDer(h) : X402Key.fromStringECDSA(h);
}

const NETWORK = config.hedera.caip2;

interface Facilitator {
  verify(p: PaymentPayload, r: PaymentRequirements): Promise<{ isValid: boolean; invalidReason?: string; invalidMessage?: string }>;
  settle(p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse>;
  feePayer(): Promise<string>;
  name: string;
}

let facilitator: Facilitator | null = null;

export function getFacilitator(): Facilitator {
  if (facilitator) return facilitator;
  if (config.hedera.facilitator === "local") {
    const fee = party("keeper");
    const mirrorNodeUrl = config.hedera.mirrorUrl;
    const signer = toFacilitatorHederaSigner({
      getAddresses: () => [fee.id],
      signAndSubmitTransaction: createHederaSignAndSubmitTransaction((net) => createHederaClient(net, config.hedera.nodeUrl), keyOf(fee.key)),
      verifyPayerSignature: createHederaVerifyPayerSignature({ mirrorNodeUrl }),
      preflightTransfer: createHederaPreflightTransfer({ mirrorNodeUrl }),
    });
    const f = new x402Facilitator().register(NETWORK, new FacilitatorScheme(signer));
    facilitator = {
      name: "in-process facilitator (local node)",
      verify: (p, r) => f.verify(p, r),
      settle: (p, r) => f.settle(p, r),
      feePayer: async () => fee.id,
    };
  } else {
    const url = config.hedera.facilitator;
    const c = new HTTPFacilitatorClient({ url });
    let feePayer: string | null = null;
    facilitator = {
      name: `Blocky402 (${url})`,
      verify: (p, r) => c.verify(p, r),
      settle: (p, r) => c.settle(p, r),
      feePayer: async () => {
        if (feePayer) return feePayer;
        const s = (await c.getSupported()) as { kinds: { network: string; extra?: { feePayer?: string } }[] };
        feePayer = s.kinds.find((k) => k.network === NETWORK)?.extra?.feePayer ?? null;
        if (!feePayer) throw new Error("facilitator does not support hedera:testnet");
        return feePayer;
      },
    };
  }
  return facilitator;
}

/** What the agent asks for: an exact HBAR amount (tinybars) to its own account. */
export async function requirements(tinybars: bigint, description: string): Promise<PaymentRequirements> {
  return {
    scheme: "exact", network: NETWORK, amount: tinybars.toString(), asset: "0.0.0", payTo: party("agent").id, maxTimeoutSeconds: 180,
    extra: { feePayer: await getFacilitator().feePayer(), description },
  } as PaymentRequirements;
}

export type Gate =
  | { verified: false; status: 402; headers: Record<string, string>; body: PaymentRequired | { error: string } }
  | { verified: true; payload: PaymentPayload; req: PaymentRequirements; payer: string };

/** The x402 gate for one request: 402 with requirements, or verify the payment carried in the header (settled later). */
export async function gate(paymentHeader: string | undefined, req: PaymentRequirements, resourceUrl: string): Promise<Gate> {
  const required: PaymentRequired = { x402Version: 2, resource: { url: resourceUrl, description: String(req.extra?.description ?? ""), mimeType: "application/json" }, accepts: [req] };
  if (!paymentHeader) return { verified: false, status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required) }, body: required };
  const payload = decodePaymentSignatureHeader(paymentHeader);
  const v = await getFacilitator().verify(payload, req);
  if (!v.isValid) {
    return { verified: false, status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ ...required, error: v.invalidReason }) }, body: { error: `payment invalid: ${v.invalidReason} ${v.invalidMessage ?? ""}` } };
  }
  return { verified: true, payload, req, payer: (v as { payer?: string }).payer ?? "" };
}

/** Settles a verified payment. Called only after the paid work succeeded, so a failed bind never charges the buyer. */
export async function settle(payload: PaymentPayload, req: PaymentRequirements): Promise<{ ok: true; settlement: SettleResponse; headers: Record<string, string> } | { ok: false; error: string }> {
  const s = await getFacilitator().settle(payload, req);
  if (!s.success) return { ok: false, error: `settlement failed: ${s.errorReason} ${s.errorMessage ?? ""}` };
  return { ok: true, settlement: s, headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(s) } };
}

/** A buyer agent's fetch: pays 402s from its own Hedera account with the official client scheme. */
export function payingFetch(accountId: string, keyHex: string, maxTinybars: bigint) {
  const signer = createClientHederaSigner(accountId, keyOf(keyHex), { network: NETWORK, nodeUrl: config.hedera.nodeUrl });
  // HBAR is not a default x402 asset: allow it explicitly, capped per payment at the buyer's budget
  const client = new x402Client()
    .setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "0.0.0", maxAmountPerPayment: maxTinybars.toString() }] })
    .register("hedera:*", new ClientScheme(signer));
  return wrapFetchWithPayment(fetch, client);
}
