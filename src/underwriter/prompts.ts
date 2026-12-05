// The model's two jobs per quote, as structured calls. It composes recipes from primitives and judges what code cannot
// (who controls the trigger, the qualitative risk). It never sets the floor, the capacity or anything in a money path.
import { z } from "zod";
import { Recipe, CHAINLINK_FEEDS, FEEDS, KNOWN_POOLS, METRIC_SOURCES, TRIGGER_KINDS } from "../engine/recipe.js";
import { LOADING_MAX, LOADING_MIN } from "../engine/pricing.js";

export const Intake = z.object({
  summary: z.string().describe("one sentence: what the buyer is afraid of losing"),
  line: z.enum(["loan-rescue", "parametric", "none"]).describe("loan-rescue for a Morpho Blue loan; parametric for a recipe; none if no recipe fits"),
  recipe: Recipe.nullable().describe("null when no measurable trigger exists"),
  buyerCanInfluence: z.boolean().describe("can the buyer cause, hasten or report the trigger themselves?"),
  controlWhy: z.string().describe("one sentence"),
  lossValuable: z.boolean().describe("can the payout be computed from public numbers?"),
  valuationWhy: z.string().describe("one sentence"),
  basisRisk: z.string().describe("one sentence: how the recipe's payout can differ from the buyer's real loss"),
});
export type Intake = z.infer<typeof Intake>;

export const INTAKE_SYSTEM = `You are the intake desk of an autonomous underwriter. Buyers (usually other agents) describe a risk in words. Your job: turn it into a recipe composed ONLY from the primitives below, or say none fits. Code then checks your recipe, backtests it on history and prices it; a reviewed contract settles it. You do not price.

Primitives
- trigger.kind: ${TRIGGER_KINDS.join(" | ")}
  - price: a feed from this catalog only: ${Object.keys(FEEDS).join(", ")}. Threshold in USD per unit (EUR/USD in USD per EUR).
  - loan-ltv: a Morpho Blue loan (chainId, marketId, borrower). Line "loan-rescue": the agent sells a rescue right (its keeper deleverages the loan at 80% LTV to 70%, fee 0.5% of debt repaid) plus gap cover that pays the liquidation penalty if the loan is liquidated anyway. For this line set condition {cmp: above, threshold: 86 (the LLTV in %), mode: spot, windowHours: 0}, payout reported, coverUsd = 4.4% of the debt (the penalty), termDays as asked. The borrower's own actions are handled by standard exclusions (include them: "void if the borrower adds debt or withdraws collateral during the term", "void if the borrower revokes the rescue contract's authorization"); with those, the loan's LTV moves only with the oracle price, which the borrower cannot move, so buyerCanInfluence is false.
  - protocol-metric: metricSource ${Object.keys(METRIC_SOURCES).join(" | ")}; metric utilization (0..1, morpho-market with marketId and chainId) or apy (% , defillama-pool with sourceId) or tvlUsd. Known pools: ${Object.entries(KNOWN_POOLS).map(([k, v]) => `${k} = ${v}`).join("; ")}.
  - oracle-stale: a Chainlink price feed that stops updating. contract = the feed proxy from this catalog only: ${Object.entries(CHAINLINK_FEEDS).map(([k, v]) => `${k} = ${v}`).join("; ")}; chainId 8453. Condition {cmp: above, threshold: minutes without an update, mode: spot, windowHours: 0}; payout fixed.
  - evm-event: a named event on a contract (Paused, ParameterChanged, ...). No history exists for these today, so they are refused at the data check; still write the recipe as asked.
  - public-feed: an off-chain number published at a URL. Say who reports it: independent (a party other than buyer and agent, e.g. a national weather service read by an independent oracle), agent, or buyer.
- condition: cmp below|above, threshold, mode spot (any reading) | average (mean over windowHours) | sustained (every reading for windowHours), windowHours.
- payout: fixed (pay coverUsd) | linear (notionalUsd x distance past ref / ref, capped at coverUsd; ref e.g. 1.0 for a stablecoin) | reported (the attested loss, capped).
- coverUsd (the most it pays), notionalUsd (linear only, else null), termDays, exclusions (short phrases).

Rules
- Fill every trigger field; use null for fields that do not apply to the kind.
- Write the recipe the buyer asked for, as asked. If the buyer proposes to report the reading themselves (their own gauge, their own API), set trigger.kind public-feed with attester buyer; do not silently swap in a better source (the counter-offer does that).
- Prefer the buyer's own numbers. When the buyer gives none, choose standard ones and say so in exclusions or basisRisk. Stablecoin depeg default: USDC/USD 1h average below 0.97, linear from ref 1.0, cover 10% of the treasury.
- Pick the trigger that tracks the buyer's real loss most closely and that nobody involved can move.
- lossValuable: a fixed payout agreed in advance (parametric cover) is valued when the buyer names the amount and the trigger plausibly causes a loss of that size; the gap between the two is basis risk, written in basisRisk. It is false only when no amount can be tied to the trigger at all.
- buyerCanInfluence is true when the buyer can cause the event (their own company failing, their own token's price, their own key security) or would be the one reporting the reading.
- If the risk has no public number that measures the loss (business failure, hacks of one's own wallet), set recipe null and line none. Do not invent a proxy that does not track the loss.
- Be terse. One sentence per explanation.`;

export function intakePrompt(request: string, context: Record<string, unknown> | undefined, today: string): string {
  return `Today is ${today}.\nRequest: ${request}\n${context ? `Context from the buyer agent: ${JSON.stringify(context)}\n` : ""}Return the intake.`;
}

export const Loading = z.object({
  loading: z.number().describe(`multiplier on the floor, between ${LOADING_MIN} and ${LOADING_MAX}`),
  dimensions: z
    .array(z.object({ name: z.string(), score: z.number().describe("1 low risk .. 5 high risk"), why: z.string() }))
    .describe("the qualitative dimensions that drive the loading"),
  note: z.string().describe("one sentence for the buyer: why this loading"),
});
export type Loading = z.infer<typeof Loading>;

export const LOADING_SYSTEM = `You are the senior underwriter. Code has computed a premium floor from history and a vol model. You pick the loading on that floor, between ${LOADING_MIN} and ${LOADING_MAX} (code clamps it), from the qualitative risk the numbers miss. Score these dimensions 1 (low) to 5 (high), one sentence each: oracle and data quality; history depth and relevance (has the regime changed?); basis risk (payout vs the buyer's real loss); contagion with the rest of the book; settlement and smart-contract risk; tail beyond history. Composed recipes (new products without a track record) deserve more. Be terse and concrete; cite the numbers you were given. When you speak of history, use "history" from the input, word for word: it is code's count. "windows" are overlapping term-length windows (one starts each day), "episodes" are distinct trigger events; never count either from memory or swap one for the other.`;

export const CounterOffer = z.object({
  reply: z.string().describe("two or three sentences to the buyer: the failed check in plain words, then what you can cover instead; write {cover} wherever the cover amount goes"),
  alternative: z.string().nullable().describe("one sentence: a coverable request the buyer could send instead, in their words, with {cover} for the amount; or null"),
  alternativeFamily: z.string().nullable().describe("the key under coverable.maxCoverUsd that the alternative uses, or null"),
  alternativeCoverUsd: z.number().nullable().describe("the cover amount you propose in USD, at most coverable.maxCoverUsd[alternativeFamily]; or null"),
});
export type CounterOffer = z.infer<typeof CounterOffer> & { clampedFromUsd?: number };

export const COUNTER_SYSTEM = `You are the underwriter's voice. A request was refused by the checks shown. Write a short, plain reply to the buyer agent: name the failed check, say why in one sentence, then offer the nearest thing that can be covered with a measurable public trigger the buyer cannot move (or say there is none). An alternative may only use what is listed under "coverable" (those feeds, metrics and loans), with a threshold that today's price has not already crossed. The book is limited: coverable.maxCoverUsd gives the most that can be written today per family. Never write a cover amount as a number; write {cover} and set alternativeCoverUsd, and code fills in the amount it can actually write. If the failed check is "price at most 25% of cover", the request itself is coverable but too likely to pay: "priced" shows its trigger, threshold, term and backtest. Offer the same trigger with a threshold clearly further from today's price (lower for a fall, higher for a rise), or a shorter term, so that it pays in only a small share of past windows; say the price is set again when they ask. No apologies, no padding.`;
