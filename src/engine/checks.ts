// The refusal checks. Each says who decided it: code alone, or the model's judgement enforced by code.
import type { Recipe } from "./recipe.js";
import { CHAINLINK_FEEDS, FEEDS, METRIC_SOURCES } from "./recipe.js";

export type CheckName =
  | "measurable trigger" | "buyer does not control it" | "data to price it" | "loss can be valued" | "independent reading" | "capacity"
  | "not already triggered" | "price at most 25% of cover";

/** Cover is for what has not happened yet: if today's reading is already past the threshold, there is nothing to insure. */
export function notYetTriggered(r: Recipe, current: number | null): Check {
  const name = "not already triggered";
  if (current === null) return { name, pass: true, why: "no current reading to compare", by: "code" };
  const past = r.condition.cmp === "below" ? current < r.condition.threshold : current > r.condition.threshold;
  return past
    ? { name, pass: false, why: `the reading is already ${current} today, ${r.condition.cmp} ${r.condition.threshold}: that is a certain loss, not a risk`, by: "code" }
    : { name, pass: true, why: `today ${current}, trigger ${r.condition.cmp} ${r.condition.threshold}`, by: "code" };
}

export interface Check {
  name: CheckName;
  pass: boolean;
  why: string;
  by: "code" | "model, enforced by code";
}

export function measurable(r: Recipe | null): Check {
  const name = "measurable trigger";
  if (!r) return { name, pass: false, why: "no trigger anyone can read: the event has no public number with a threshold", by: "code" };
  const t = r.trigger;
  const ok =
    (t.kind === "price" && !!t.feed && t.feed in FEEDS) ||
    (t.kind === "loan-ltv" && !!t.marketId && !!t.borrower) ||
    (t.kind === "protocol-metric" && !!t.metricSource && t.metricSource in METRIC_SOURCES && !!(t.sourceId ?? t.marketId)) ||
    (t.kind === "oracle-stale" && !!t.contract && Object.values(CHAINLINK_FEEDS).some((a) => a.toLowerCase() === t.contract!.toLowerCase())) ||
    (t.kind === "evm-event" && !!t.contract && !!t.event) ||
    (t.kind === "public-feed" && !!t.url);
  if (ok) return { name, pass: true, why: describeTrigger(r), by: "code" };
  const why = t.kind === "price"
    ? `no settlement feed for ${t.feed ?? "this asset"} (catalog: ${Object.keys(FEEDS).join(", ")})`
    : t.kind === "oracle-stale"
      ? `no round history for that feed (catalog: ${Object.keys(CHAINLINK_FEEDS).join(", ")})`
      : `the ${t.kind} trigger is missing its source`;
  return { name, pass: false, why, by: "code" };
}

export function notControlled(buyerCanInfluence: boolean, why: string, r: Recipe | null): Check {
  const name = "buyer does not control it";
  if (r?.trigger.kind === "public-feed" && r.trigger.attester === "buyer") {
    return { name, pass: false, why: "the buyer would report the reading that pays the buyer", by: "code" };
  }
  return { name, pass: !buyerCanInfluence, why, by: "model, enforced by code" };
}

export function dataExists(points: number, years: number, minYears: number, source: string): Check {
  const name = "data to price it";
  if (points === 0) return { name, pass: false, why: `no history from ${source}`, by: "code" };
  if (years < minYears) return { name, pass: false, why: `${source}: ${years.toFixed(1)} years of history, need ${minYears}`, by: "code" };
  return { name, pass: true, why: `${source}: ${points.toLocaleString("en-US")} readings over ${years.toFixed(1)} years`, by: "code" };
}

export function lossValued(r: Recipe | null, modelSays: boolean, why: string): Check {
  const name = "loss can be valued";
  if (!r) return { name, pass: false, why, by: "model, enforced by code" };
  if (!(r.coverUsd > 0) || !Number.isFinite(r.coverUsd)) return { name, pass: false, why: "no cover amount", by: "code" };
  if (r.payout.kind === "linear" && !(r.notionalUsd && r.payout.ref)) {
    return { name, pass: false, why: "a linear payout needs a notional and a reference", by: "code" };
  }
  return { name, pass: modelSays, why, by: "model, enforced by code" };
}

/** The insurer must not be the only judge of its own payout, nor may the buyer be. */
export function independentReading(r: Recipe | null): Check {
  const name = "independent reading";
  if (!r) return { name, pass: true, why: "n/a", by: "code" };
  switch (r.trigger.kind) {
    case "price":
      return { name, pass: true, why: "Pyth-signed prices, verified by the policy contract itself", by: "code" };
    case "loan-ltv":
    case "oracle-stale":
    case "evm-event":
    case "protocol-metric":
      return { name, pass: true, why: "public on-chain state: the keeper attests and logs the block and transaction; anyone can recheck", by: "code" };
    case "public-feed":
      if (r.trigger.attester === "independent") return { name, pass: true, why: `attested by ${r.trigger.attesterName ?? "an independent party"}`, by: "code" };
      return {
        name, pass: false, by: "code",
        why: r.trigger.attester === "buyer" ? "only the buyer would report the reading" : "only the agent would report the reading, and it is the one paying",
      };
  }
}

export function describeTrigger(r: Recipe): string {
  const t = r.trigger;
  const c = r.condition;
  const win = c.mode === "spot" ? "any reading" : c.mode === "average" ? `${c.windowHours}h average` : `for ${c.windowHours}h straight`;
  let what: string;
  if (t.kind === "price") what = `Pyth ${t.feed}`;
  else if (t.kind === "loan-ltv") what = `Morpho loan ${t.borrower?.slice(0, 8)}… LTV (%)`;
  else if (t.kind === "protocol-metric") what = `${t.metric} of ${t.metricSource} ${(t.sourceId ?? t.marketId ?? "").slice(0, 10)}…`;
  else if (t.kind === "oracle-stale") what = `minutes since ${Object.entries(CHAINLINK_FEEDS).find(([, a]) => a.toLowerCase() === t.contract?.toLowerCase())?.[0] ?? t.contract} last updated (Chainlink)`;
  else if (t.kind === "evm-event") what = `${t.event} on ${t.contract?.slice(0, 10)}…`;
  else what = `${t.url}`;
  return `${what}, ${win}, ${c.cmp} ${c.threshold}`;
}
