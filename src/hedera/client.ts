// Hedera native services the agent uses: HCS (decision log), HTS (policy NFTs), HBAR transfers, accounts. One code path for the
// local node and testnet; only the client endpoint differs (config.hedera).
import {
  AccountCreateTransaction, AccountId, Client, Hbar, PrivateKey, TokenCreateTransaction, TokenMintTransaction, TokenSupplyType,
  TokenType, TopicCreateTransaction, TopicMessageSubmitTransaction, TransferTransaction, NftId, TokenId, TopicId,
} from "@hiero-ledger/sdk";
import { config } from "../config.js";

export function keyOf(hex: string): PrivateKey {
  const h = hex.replace(/^0x/, "");
  return h.startsWith("30") && h.length > 64 ? PrivateKey.fromStringDer(h) : PrivateKey.fromStringECDSA(h);
}

export function clientFor(id: string, keyHex: string): Client {
  const c = config.hedera.nodeUrl
    ? Client.forNetwork({ [config.hedera.nodeUrl]: AccountId.fromString(config.hedera.nodeAccountId ?? "0.0.3") }).setMirrorNetwork(["127.0.0.1:5600"])
    : Client.forTestnet();
  c.setOperator(AccountId.fromString(id), keyOf(keyHex));
  c.setDefaultMaxTransactionFee(new Hbar(20));
  return c;
}

/** Hedera transaction ids in mirror-node/HashScan form: 0.0.2@1700000000.123 -> 0.0.2-1700000000-123 */
export function txLink(txId: string): string {
  const [acct, ts] = txId.split("@");
  const id = `${acct}-${ts.replace(".", "-")}`;
  return config.hedera.explorer("transaction", id);
}

export async function createAccount(op: Client, hbar: number): Promise<{ id: string; key: string; evm: `0x${string}` }> {
  const key = PrivateKey.generateECDSA();
  const tx = await new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key)
    .setInitialBalance(new Hbar(hbar))
    .setMaxAutomaticTokenAssociations(-1)
    .execute(op);
  const r = await tx.getReceipt(op);
  return { id: r.accountId!.toString(), key: "0x" + key.toStringRaw(), evm: `0x${key.publicKey.toEvmAddress()}` };
}

export async function createTopic(c: Client, memo: string, submitKeyHex: string): Promise<string> {
  const tx = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(keyOf(submitKeyHex).publicKey).execute(c);
  return (await tx.getReceipt(c)).topicId!.toString();
}

export async function createPolicyNft(c: Client, treasury: string, supplyKeyHex: string): Promise<string> {
  const k = keyOf(supplyKeyHex);
  const tx = await new TokenCreateTransaction()
    .setTokenName("Underwriter Policy")
    .setTokenSymbol("UWP")
    .setTokenType(TokenType.NonFungibleUnique)
    .setSupplyType(TokenSupplyType.Infinite)
    .setDecimals(0)
    .setInitialSupply(0)
    .setTreasuryAccountId(AccountId.fromString(treasury))
    .setSupplyKey(k.publicKey)
    .setTokenMemo("One NFT per policy; metadata points at its HCS record")
    .setMaxTransactionFee(new Hbar(40)) // token creation is priced at about $1, over 20 HBAR when HBAR is under $0.05
    .execute(c);
  return (await tx.getReceipt(c)).tokenId!.toString();
}

export interface Logged {
  topic: string;
  sequence: number;
  txId: string;
  link: string;
}

/** One decision-log entry. HCS messages are capped at 1024 bytes per chunk; the SDK chunks longer ones (max 20 chunks). */
export async function logToHcs(c: Client, topic: string, entry: object): Promise<Logged> {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(TopicId.fromString(topic)).setMessage(JSON.stringify(entry)).setMaxChunks(20).execute(c);
  const r = await tx.getReceipt(c);
  const txId = tx.transactionId.toString();
  return { topic, sequence: Number(r.topicSequenceNumber), txId, link: txLink(txId) };
}

export async function mintPolicy(c: Client, token: string, metadata: string): Promise<{ serial: number; txId: string; link: string }> {
  const tx = await new TokenMintTransaction().setTokenId(TokenId.fromString(token)).addMetadata(Buffer.from(metadata.slice(0, 100))).execute(c);
  const r = await tx.getReceipt(c);
  const txId = tx.transactionId.toString();
  return { serial: Number(r.serials[0]), txId, link: txLink(txId) };
}

export async function sendNft(c: Client, token: string, serial: number, from: string, to: string): Promise<{ txId: string; link: string }> {
  const tx = await new TransferTransaction().addNftTransfer(new NftId(TokenId.fromString(token), serial), AccountId.fromString(from), AccountId.fromString(to)).execute(c);
  await tx.getReceipt(c);
  const txId = tx.transactionId.toString();
  return { txId, link: txLink(txId) };
}

export async function sendHbar(c: Client, from: string, to: string, hbar: number): Promise<{ txId: string; link: string }> {
  const tx = await new TransferTransaction().addHbarTransfer(from, new Hbar(-hbar)).addHbarTransfer(to, new Hbar(hbar)).execute(c);
  await tx.getReceipt(c);
  const txId = tx.transactionId.toString();
  return { txId, link: txLink(txId) };
}

/** HBAR balance from the mirror node (the SDK's AccountBalanceQuery is deprecated). The mirror trails consensus by a few seconds. */
export async function hbarBalance(id: string): Promise<number> {
  const j = await mirror<{ balance: { balance: number } }>(`/accounts/${id}`);
  return j.balance.balance / 1e8;
}

/** Mirror node read (topic history for the track record, NFT owners, etc.). */
export async function mirror<T>(path: string): Promise<T> {
  const r = await fetch(`${config.hedera.mirrorUrl}/api/v1${path}`);
  if (!r.ok) throw new Error(`mirror ${path}: ${r.status}`);
  return (await r.json()) as T;
}
