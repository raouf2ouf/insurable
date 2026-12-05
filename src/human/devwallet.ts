// Local node only: a test wallet for the person flow, because HashPack can't reach a local Hedera node. It is an ordinary
// account created on the local node with NO automatic token associations (like a fresh personal wallet), so the association
// step runs too. It signs exactly what the page asks a real wallet to sign over WalletConnect (hedera_signTransaction: the
// transaction body; hedera_signAndExecuteTransaction: a transaction list), so the page's x402 code path is the same for both.
// The page labels it "local test wallet". It refuses to exist on testnet.
import { AccountCreateTransaction, Hbar, PrivateKey, TransferTransaction, TokenAssociateTransaction } from "@hiero-ledger/sdk";
import { proto } from "@hiero-ledger/proto";
import { config } from "../config.js";
import { LOCAL_OPERATOR } from "../hedera/accounts.js";
import { clientFor } from "../hedera/client.js";

let wallet: { id: string; key: PrivateKey; evm: string } | null = null;

function localOnly() {
  if (config.network !== "local") throw new Error("the test wallet exists only on the local node");
}

/** The test wallet's account, created on first use with 50 HBAR and no automatic associations. */
export async function devWallet(fresh = false): Promise<{ id: string; evm: string }> {
  localOnly();
  if (wallet && !fresh) return { id: wallet.id, evm: wallet.evm };
  const key = PrivateKey.generateECDSA();
  const op = clientFor(LOCAL_OPERATOR.id, LOCAL_OPERATOR.key);
  try {
    const r = await (await new AccountCreateTransaction().setECDSAKeyWithAlias(key).setInitialBalance(new Hbar(50)).setMaxAutomaticTokenAssociations(0).execute(op)).getReceipt(op);
    wallet = { id: r.accountId!.toString(), key, evm: `0x${key.publicKey.toEvmAddress()}` };
  } finally {
    op.close();
  }
  return { id: wallet.id, evm: wallet.evm };
}

/** hedera_signTransaction: signs a base64 TransactionBody and returns a base64 SignatureMap, like a wallet. Never submits. */
export async function devSign(bodyB64: string): Promise<string> {
  localOnly();
  if (!wallet) throw new Error("no test wallet yet");
  const body = Buffer.from(bodyB64, "base64");
  // a wallet shows the person what they sign; this one at least refuses anything that is not a plain transfer
  const decoded = proto.TransactionBody.decode(body);
  if (!decoded.cryptoTransfer) throw new Error("the test wallet only signs transfers");
  const sig = await wallet.key.sign(body);
  const map = proto.SignatureMap.encode({ sigPair: [{ pubKeyPrefix: wallet.key.publicKey.toBytesRaw(), ECDSASecp256k1: sig }] }).finish();
  return Buffer.from(map).toString("base64");
}

/** The token association, as hedera_signAndExecuteTransaction would do it in a wallet: signs as payer and submits. */
export async function devAssociate(token: string): Promise<string> {
  localOnly();
  if (!wallet) throw new Error("no test wallet yet");
  const c = clientFor(wallet.id, wallet.key.toStringRaw());
  try {
    const tx = await new TokenAssociateTransaction().setAccountId(wallet.id).setTokenIds([token]).execute(c);
    await tx.getReceipt(c);
    return tx.transactionId.toString();
  } finally {
    c.close();
  }
}

/** A plain transfer with a memo, as a person would send from any wallet's "send" screen. */
export async function devTransfer(to: string, tinybars: bigint, memo: string): Promise<string> {
  localOnly();
  if (!wallet) throw new Error("no test wallet yet");
  const c = clientFor(wallet.id, wallet.key.toStringRaw());
  try {
    const tx = await new TransferTransaction()
      .addHbarTransfer(wallet.id, Hbar.fromTinybars((-tinybars).toString()))
      .addHbarTransfer(to, Hbar.fromTinybars(tinybars.toString()))
      .setTransactionMemo(memo)
      .execute(c);
    await tx.getReceipt(c);
    return tx.transactionId.toString();
  } finally {
    c.close();
  }
}

