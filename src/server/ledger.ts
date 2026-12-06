// Every request the agent has decided, and the book's numbers, from real records only:
//   - the HCS decision log (mirror node): every quote and refusal with its checks, every bind, premium, rescue, settlement and
//     feedback. It survives restarts and is the source of every count;
//   - the book (.state/book-<network>.json): which policies are in force, their cover, family and cap;
//   - the words people and agents typed, kept locally in .state/requests-<network>.json. They are NOT put on HCS: a stranger's
//     free text does not belong on a public, permanent log. Decisions logged before this store existed show no words, except our
//     own agents, whose standing request is known (labelled as such).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ROOT, config } from "../config.js";
import { mirror, txLink } from "../hedera/client.js";
import { loadDeployment } from "../hedera/deployments.js";
import { book, reserve } from "../underwriter/book.js";
import { FAMILY_SHARE_MAX, totalCapitalUsd } from "../engine/capacity.js";
import { BUYERS, CBBTC_USDC_MARKET } from "../demo/buyers.js";
import { KNOWN_POOLS } from "../engine/recipe.js";

/** Our demo agents send this header with their requests; anything without it is an outside agent, whatever handle it claims. */
export const DEMO_TOKEN = randomUUID();

export type Who = "ours" | "person" | "outside";
export interface Asked {
  id: string; // quote id
  lane: string;
  who: Who;
  request: string;
  at: string;
  account?: string; // a person's wallet, when known (asked with it, or paid from it)
  walked?: boolean; // an agent read the quote and declined the price
}

const storePath = () => resolve(ROOT, `.state/requests-${config.network}.json`);
let store: Record<string, Asked> | null = null;
const load = () => (store ??= existsSync(storePath()) ? JSON.parse(readFileSync(storePath(), "utf8")) : {});
function save() {
  mkdirSync(resolve(ROOT, ".state"), { recursive: true });
  writeFileSync(storePath(), JSON.stringify(store, null, 1));
}

export function remember(a: Asked) {
  load()[a.id] = { ...a, request: a.request.slice(0, 600) };
  save();
}
/** The words stored for one quote (local only, never on HCS). */
export function askedFor(id: string): Asked | undefined {
  return load()[id];
}
export function markWalked(id: string) {
  const s = load();
  if (s[id]) { s[id].walked = true; save(); }
}
export function markAccount(id: string, account: string) {
  const s = load();
  if (s[id] && !s[id].account) { s[id].account = account; save(); }
}

// ------------------------------------------------------------------ the HCS log, read incrementally from the mirror node

interface Entry { seq: number; at: string; link?: string; e: Record<string, unknown> & { t?: string } }
let log: Entry[] = [];
let logTopic = "";

async function readLog(): Promise<Entry[]> {
  const topic = loadDeployment().topic;
  if (topic !== logTopic) { log = []; logTopic = topic; }
  type Msg = { sequence_number: number; consensus_timestamp: string; message: string; chunk_info?: { initial_transaction_id?: { account_id: string; transaction_valid_start: string } } };
  let next: string | null = `/topics/${topic}/messages?limit=100&order=asc${log.length ? `&sequencenumber=gt:${log[log.length - 1].seq}` : ""}`;
  while (next) {
    const page: { messages: Msg[]; links: { next: string | null } } = await mirror(next);
    for (const m of page.messages) {
      let e: Entry["e"] = {};
      try { e = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { e = { t: "text" }; }
      const id = m.chunk_info?.initial_transaction_id;
      log.push({ seq: m.sequence_number, at: new Date(Number(m.consensus_timestamp) * 1000).toISOString(), link: id ? txLink(`${id.account_id}@${id.transaction_valid_start}`) : undefined, e });
    }
    next = page.links.next ? page.links.next.replace(/^\/api\/v1/, "") : null;
  }
  return log;
}

// ------------------------------------------------------------------ family names

// Families are keyed by feed, market id or pool id (src/underwriter/pipeline.ts, family()). For people, name the ones we know;
// for any other id, fall back to the newest policy's title in that family, so a raw id never leads a row.
const KNOWN_MARKETS: Record<string, string> = { [CBBTC_USDC_MARKET.slice(0, 10)]: "Morpho cbBTC/USDC (Base)" };
const POOL_NAMES: Record<string, string> = Object.fromEntries(Object.entries(KNOWN_POOLS).map(([name, id]) => [id.slice(0, 10), name]));
function familyName(family: string, titles: string[]): string {
  const [kind, id = ""] = family.split(" ");
  if (kind === "loans" && KNOWN_MARKETS[id]) return `${KNOWN_MARKETS[id]} loans`;
  if (kind === "morpho-market" && KNOWN_MARKETS[id]) return `${KNOWN_MARKETS[id]} withdrawals`;
  if (kind === "defillama-pool" && POOL_NAMES[id]) return `${POOL_NAMES[id]} ${titles.some((t) => /\bTVL\b/.test(t)) ? "TVL" : "APY"}`;
  if (/^[A-Z0-9]+\/[A-Z]+$/.test(family)) return `${family} price`;
  return titles[titles.length - 1] ?? family;
}

// ------------------------------------------------------------------ rows and stats

/** The line's stations that carry a check, in order: a refusal "stops" at the first failed one. */
export const STATIONS = ["measurable trigger", "buyer does not control it", "loss can be valued", "independent reading", "data to price it", "not already triggered", "capacity", "price at most 25% of cover"];

export type Outcome = "refused" | "not bought" | "walked away" | "written" | "rescued" | "paid out" | "expired";
export interface Row {
  q: string; seq: number; at: string; link?: string;
  who: Who; lane: string; name: string; account?: string;
  request: string | null; words: "stored" | "standing request" | "hidden" | null; // "hidden": the public site does not show strangers' words
  verdict: "quote" | "refuse"; checks: Record<string, boolean>; stoppedAt?: string;
  product?: string; coverUsd?: number; premiumUsd?: number;
  serial?: number; outcome: Outcome; premiumHbar?: number; via?: string;
}

export async function ledger() {
  const entries = await readLog();
  const asked = load();
  const b = await book();
  const ours = new Map(BUYERS.map((x) => [x.handle, x]));
  // a "person" paying from one of our demo buyers' accounts is us testing the person flow (src/human/testnet-check.ts), not a stranger
  const ourAccounts = new Map(Object.entries(loadDeployment().buyers ?? {}).map(([h, a]) => [a.id, h]));
  const boundByQ = new Map<string, Entry["e"]>(), premiumByQ = new Map<string, Entry["e"]>();
  const rescued = new Set<number>(), paid = new Set<number>();
  const rescues: { serial: number; costUsd: number; link?: string }[] = [];
  const claims: { serial: number; link?: string }[] = [];
  let premiumTinybars = 0, payments = 0, byTransfer = 0;
  for (const { e, link } of entries) {
    if (e.t === "bound") boundByQ.set(String(e.q), e);
    if (e.t === "premium") { premiumByQ.set(String(e.q), e); premiumTinybars += Number(e.tinybars ?? 0); payments++; if (e.via === "transfer") byTransfer++; }
    if (e.t === "rescued") { rescued.add(Number(e.serial)); rescues.push({ serial: Number(e.serial), costUsd: Number(e.costUsd ?? 0), link }); }
    if (e.t === "settled" && e.how === "paid") { paid.add(Number(e.serial)); claims.push({ serial: Number(e.serial), link }); }
  }
  const rows: Row[] = [];
  for (const { seq, at, link, e } of entries) {
    if (e.t !== "quote" && e.t !== "refused") continue;
    const q = String(e.q), lane = String(e.buyer ?? "");
    const a = asked[q];
    const agent = ours.get(lane);
    // before the store existed nothing outside called the API: our handles on the log are ours, "you-N" lanes are people
    const bound0 = boundByQ.get(q);
    const account = a?.account ?? (bound0 ? String(bound0.to ?? bound0.payer ?? "") || undefined : undefined);
    const ourTest = (a?.who ?? (lane.startsWith("you-") ? "person" : "")) === "person" && account && ourAccounts.has(account) ? ourAccounts.get(account)! : null;
    const who: Who = ourTest ? "ours" : a?.who ?? (lane.startsWith("you-") ? "person" : agent ? "ours" : "outside");
    const checks = (e.checks ?? {}) as Record<string, boolean>;
    const stoppedAt = e.t === "refused" ? STATIONS.find((s) => checks[s] === false) ?? "no recipe" : undefined;
    const bound = boundByQ.get(q), prem = premiumByQ.get(q);
    const serial = bound ? Number(bound.serial) : undefined;
    const pol = serial !== undefined ? b.find((p) => p.serial === serial) : undefined;
    let outcome: Outcome = e.t === "refused" ? "refused" : "not bought";
    if (e.t === "quote" && a?.walked) outcome = "walked away";
    if (serial !== undefined) outcome = paid.has(serial) ? "paid out" : rescued.has(serial) ? "rescued" : pol?.status === "expired" ? "expired" : "written";
    rows.push({
      q, seq, at, link, who, lane,
      name: ourTest ? `Wallet-flow test` : who === "ours" && agent ? agent.name : who === "person" ? "A person" : `Outside agent "${lane.slice(0, 40)}"`,
      account,
      request: a?.request ?? (who === "ours" && agent && !ourTest ? agent.request : null),
      words: a?.request ? "stored" : who === "ours" && agent && !ourTest ? "standing request" : null,
      verdict: e.t === "quote" ? "quote" : "refuse", checks, stoppedAt,
      product: e.product as string | undefined, coverUsd: e.coverUsd as number | undefined, premiumUsd: e.premiumUsd as number | undefined,
      serial, outcome, premiumHbar: prem ? Number(prem.tinybars) / 1e8 : undefined, via: prem?.via as string | undefined,
    });
  }
  rows.reverse();

  // capacity per trigger family, computed as the quoting code does (src/engine/capacity.ts): active cover vs 40% of total capital
  // (the free balance plus the caps held in open policies)
  const res = await reserve();
  const active = b.filter((p) => p.status === "active");
  const total = totalCapitalUsd(res.usd, b);
  const families = [...new Set(active.map((p) => p.family))].map((family) => {
    const usedUsd = active.filter((p) => p.family === family).reduce((s, p) => s + p.coverUsd, 0);
    const titles = active.filter((p) => p.family === family).sort((x, y) => x.boundAt.localeCompare(y.boundAt)).map((p) => p.title);
    return { family, name: familyName(family, titles), usedUsd, limitUsd: FAMILY_SHARE_MAX * total, share: total > 0 ? usedUsd / total : 0 };
  }).sort((x, y) => y.share - x.share);

  const decided = rows.length;
  const stops: Record<string, number> = {};
  for (const r of rows) if (r.stoppedAt) stops[r.stoppedAt] = (stops[r.stoppedAt] ?? 0) + 1;
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  return {
    network: config.network, moneyScale: config.moneyScale, topic: logTopic, entries: entries.length, lastSeq: entries.length ? entries[entries.length - 1].seq : 0,
    rows: rows.slice(0, 300),
    stats: {
      decided,
      byWho: { ours: count((r) => r.who === "ours"), person: count((r) => r.who === "person"), outside: count((r) => r.who === "outside") },
      quoted: count((r) => r.verdict === "quote"), refused: count((r) => r.verdict === "refuse"),
      written: boundByQ.size, notBought: count((r) => r.outcome === "not bought"), walked: count((r) => r.outcome === "walked away"),
      stops: STATIONS.concat("no recipe").map((s) => ({ station: s, n: stops[s] ?? 0 })),
      premiums: { hbar: premiumTinybars / 1e8, payments, byTransfer },
      inForce: { policies: active.length, coverUsd: active.reduce((s, p) => s + p.coverUsd, 0), capHbar: active.reduce((s, p) => s + p.capHbar, 0) },
      claims: claims.length, claimList: claims, rescues: rescues.length, rescueList: rescues,
      reserve: { hbar: res.hbar, usd: res.usd, totalUsd: total }, families, familyShareMax: FAMILY_SHARE_MAX,
    },
  };
}
