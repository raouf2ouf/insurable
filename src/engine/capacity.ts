// How much the agent may write. Every policy is fully collateralized: its contract holds its cap, moved out of the agent's balance
// when it is written. So the limits are:
//   - free reserve: the agent's balance must hold the new cap (the balance already excludes the caps held in policies, so written
//     cover is not subtracted again);
//   - trigger family: no family may take more than 40% of total capital, which is the balance plus the caps held in open policies;
//   - recipe: a per-policy capacity (reviewed recipes start at their seed, composed ones at a small seed that doubles per clean
//     settled policy);
//   - one loss, one policy: a loan already covered by an open policy gets no second one, whoever asks.
import { COMPOSED_MAX_CAP_USD, COMPOSED_SEED_CAP_USD } from "./recipe.js";

export const FAMILY_SHARE_MAX = 0.4;

export interface BookPolicy {
  recipeId: string;
  family: string; // trigger family: the feed, metric or loan market
  coverUsd: number;
  status: "active" | "paid" | "expired";
  serial?: number;
  loan?: { chainId: number; marketId: string; borrower: string }; // loan cover: the loan it covers
}

export interface Track {
  settledClean: number; // expired or paid exactly as the terms said, logged on HCS
}

export function recipeCapUsd(seedCapUsd: number | null, track: Track): number {
  if (seedCapUsd !== null) return seedCapUsd;
  return Math.min(COMPOSED_MAX_CAP_USD, COMPOSED_SEED_CAP_USD * 2 ** track.settledClean);
}

export interface CapacityResult {
  allowedUsd: number; // the most this quote may cover
  binding: string; // which limit binds
  lines: string[];
}

/** Total capital in USD of cover: the free balance plus the caps held in open policies (each holds its cover). */
export function totalCapitalUsd(freeUsd: number, book: BookPolicy[]): number {
  return freeUsd + book.filter((p) => p.status === "active").reduce((a, p) => a + p.coverUsd, 0);
}

/** `freeUsd`: the agent's balance in USD of cover (it already excludes the caps held in policies). */
export function capacity(freeUsd: number, book: BookPolicy[], family: string, recipeCap: number, alreadyCovers?: BookPolicy): CapacityResult {
  const active = book.filter((p) => p.status === "active");
  const famUsed = active.filter((p) => p.family === family).reduce((a, p) => a + p.coverUsd, 0);
  const total = totalCapitalUsd(freeUsd, book);
  const famRoom = FAMILY_SHARE_MAX * total - famUsed;
  const limits = [
    { v: freeUsd, l: `free reserve ${fmt(freeUsd)} (caps already held in policies excluded)` },
    { v: famRoom, l: `${family}: ${fmt(famUsed)} written, 40% limit ${fmt(FAMILY_SHARE_MAX * total)} of ${fmt(total)} total capital` },
    { v: recipeCap, l: `recipe capacity ${fmt(recipeCap)} per policy` },
  ];
  if (alreadyCovers) limits.push({ v: 0, l: `policy #${alreadyCovers.serial} already covers this loan: one loss, one policy` });
  const min = limits.reduce((a, b) => (b.v < a.v ? b : a));
  return { allowedUsd: Math.max(0, min.v), binding: min.l, lines: limits.map((x) => x.l) };
}

/** Loan policies written before 2026-12-05 22:00 do not record their loan; every one of them covered the showcase loan. */
const SHOWCASE_LOAN = { marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836", borrower: "0x72e57aa96e4f22d36c49c015632a166fad3d6139" };

export function coversLoan(p: BookPolicy, marketId: string, borrower: string): boolean {
  const m = marketId.toLowerCase(), b = borrower.toLowerCase();
  if (p.loan) return p.loan.marketId.toLowerCase() === m && p.loan.borrower.toLowerCase() === b;
  return p.family === `loans ${SHOWCASE_LOAN.marketId.slice(0, 10)}` && m === SHOWCASE_LOAN.marketId && b === SHOWCASE_LOAN.borrower;
}

/** The open policy covering this loan, if any (the newest, for books written before the one-policy rule). */
export function activeLoanPolicy<T extends BookPolicy>(book: T[], marketId: string, borrower: string): T | undefined {
  return book.filter((p) => p.status === "active" && coversLoan(p, marketId, borrower)).sort((x, y) => (y.serial ?? 0) - (x.serial ?? 0))[0];
}

const fmt = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
