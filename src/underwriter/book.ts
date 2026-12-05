// The book: the reserve, the policies in force, and each recipe's track record. HCS is the record; the local file is a cache
// of what this process bound, rebuilt from the topic when missing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, config } from "../config.js";
import type { BookPolicy, Track } from "../engine/capacity.js";
import { binance } from "../data/sources.js";
import { mirror } from "../hedera/client.js";
import { party } from "../hedera/accounts.js";

const bookPath = () => resolve(ROOT, `.state/book-${config.network}.json`);

export interface BoundPolicy extends BookPolicy {
  quoteId: string;
  buyer: string;
  serial: number;
  contract: string;
  title: string;
  premiumUsd: number;
  capHbar: number;
  boundAt: string;
  endsAt: string;
  premiumTx?: string; // the x402 settlement (Hedera transaction id)
  holder?: string; // the Hedera account holding the NFT and receiving any payout
  via?: "x402" | "transfer"; // how the premium arrived: x402 (Blocky402 or local facilitator) or a plain transfer with the quote id as memo
}

export async function book(): Promise<BoundPolicy[]> {
  return existsSync(bookPath()) ? JSON.parse(readFileSync(bookPath(), "utf8")) : [];
}

export async function saveBook(b: BoundPolicy[]) {
  mkdirSync(resolve(ROOT, ".state"), { recursive: true });
  writeFileSync(bookPath(), JSON.stringify(b, null, 2));
}

/** HBAR per USD of cover. Testnet and local money is scaled (MONEY_SCALE: 1:10,000 local, 1:20,000 testnet) and labelled so on screen. */
export async function hbarUsd(): Promise<number> {
  const s = await binance("HBARUSDT", "1h", Math.floor(Date.now() / 1000) - 6 * 3600);
  return s.points[s.points.length - 1].v;
}

export const usdToHbar = async (usd: number) => (usd * config.moneyScale) / (await hbarUsd());

export async function reserve(): Promise<{ hbar: number; usd: number; hbarUsd: number }> {
  const agent = party("agent");
  const px = await hbarUsd();
  let hbar = 0;
  try {
    const j = await mirror<{ balances: { balance: number }[] }>(`/balances?account.id=${agent.id}`);
    hbar = (j.balances[0]?.balance ?? 0) / 1e8;
  } catch {
    hbar = 0;
  }
  // what the reserve can cover, in unscaled USD of cover
  return { hbar, hbarUsd: px, usd: (hbar * px) / config.moneyScale };
}

/** Clean settlements for a recipe, read back from the HCS decision log (mirror node). */
export async function trackRecord(recipeId: string): Promise<Track> {
  let settledClean = 0;
  try {
    const { loadDeployment } = await import("../hedera/deployments.js");
    const topic = loadDeployment().topic;
    let next: string | null = `/topics/${topic}/messages?limit=100&order=asc`;
    while (next) {
      const page: { messages: { message: string }[]; links: { next: string | null } } = await mirror(next);
      for (const m of page.messages) {
        try {
          const e = JSON.parse(Buffer.from(m.message, "base64").toString("utf8"));
          if (e.t === "settled" && e.recipeId === recipeId && e.clean) settledClean++;
        } catch {
          // chunked or foreign message: skip
        }
      }
      next = page.links.next ? page.links.next.replace(/^\/api\/v1/, "") : null;
    }
  } catch {
    // no topic yet: no track record
  }
  return { settledClean };
}
