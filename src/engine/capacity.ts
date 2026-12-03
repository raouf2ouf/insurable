// How much the agent may write. Every policy is fully collateralized (its contract holds its cap), so the limits are:
// the free reserve must hold the cap, no trigger family may take more than 40% of the reserve, and each recipe has a per-policy
// capacity: reviewed recipes start at their seed, composed ones at a small seed that doubles with each clean settled policy.
import { COMPOSED_MAX_CAP_USD, COMPOSED_SEED_CAP_USD } from "./recipe.js";

export const FAMILY_SHARE_MAX = 0.4;

export interface BookPolicy {
  recipeId: string;
  family: string; // trigger family: the feed, metric or loan market
  coverUsd: number;
  status: "active" | "paid" | "expired";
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

export function capacity(reserveUsd: number, book: BookPolicy[], family: string, recipeCap: number): CapacityResult {
  const active = book.filter((p) => p.status === "active");
  const used = active.reduce((a, p) => a + p.coverUsd, 0);
  const famUsed = active.filter((p) => p.family === family).reduce((a, p) => a + p.coverUsd, 0);
  const free = reserveUsd - used;
  const famRoom = FAMILY_SHARE_MAX * reserveUsd - famUsed;
  const limits = [
    { v: free, l: `free reserve ${fmt(free)} of ${fmt(reserveUsd)}` },
    { v: famRoom, l: `${family}: ${fmt(famUsed)} written, 40% limit ${fmt(FAMILY_SHARE_MAX * reserveUsd)}` },
    { v: recipeCap, l: `recipe capacity ${fmt(recipeCap)} per policy` },
  ];
  const min = limits.reduce((a, b) => (b.v < a.v ? b : a));
  return { allowedUsd: Math.max(0, min.v), binding: min.l, lines: limits.map((x) => x.l) };
}

const fmt = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
