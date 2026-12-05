// The price: a floor computed by code from the data, times a loading the model picks within bounds code enforces.
import type { Backtest } from "./backtest.js";
import type { Check } from "./checks.js";

export const LOADING_MIN = 1.2;
export const LOADING_MAX = 3.0;
export const COMPOSED_LOADING_MIN = 1.5; // a product without a track record pays for the uncertainty
export const MIN_RATE = 0.0025; // costs: 0.25% of cover per policy, whatever the risk

export interface Floor {
  rate: number; // of cover, for the term
  fromHistory: number;
  fromModel: number | null; // vol model where there is one
  why: string;
}

export function floorRate(bt: Backtest, volProb: number | null): Floor {
  const fromHistory = bt.meanPayoutFrac;
  const sev = bt.hits ? bt.severityGivenHit : 0.5;
  const fromModel = volProb === null ? null : volProb * sev;
  const rate = Math.max(MIN_RATE, fromHistory, fromModel ?? 0);
  let which = "history";
  if (rate === MIN_RATE) which = "the minimum rate";
  else if (fromModel !== null && fromModel >= fromHistory) which = "the vol model";
  const model = fromModel === null ? "n/a" : pct(fromModel);
  return { rate, fromHistory, fromModel, why: `max(history ${pct(fromHistory)}, vol model ${model}, minimum ${pct(MIN_RATE)}) = ${pct(rate)}, set by ${which}` };
}

export function clampLoading(x: number, composed: boolean): { loading: number; clamped: boolean } {
  const lo = composed ? COMPOSED_LOADING_MIN : LOADING_MIN;
  const loading = Math.min(LOADING_MAX, Math.max(lo, x));
  return { loading, clamped: loading !== x };
}

/** Above this share of the cover, a policy is a prepaid payout, not insurance: refuse and offer a strike further away. */
export const MAX_PREMIUM_SHARE = 0.25;

/** The check after pricing: the premium (floor × the clamped loading) may be at most 25% of the cover written. */
export function priceCheck(premiumUsd: number, coverUsd: number): Check {
  const name = "price at most 25% of cover";
  const share = premiumUsd / coverUsd;
  return share > MAX_PREMIUM_SHARE
    ? { name, pass: false, by: "code", why: `price over 25% of cover: ${usd(premiumUsd)} for ${usd(coverUsd)} (${pct(share)}); the trigger is too likely to hit, so a strike further from today or a shorter term is needed` }
    : { name, pass: true, by: "code", why: `${usd(premiumUsd)} for ${usd(coverUsd)} is ${pct(share)} of cover` };
}

export const pct = (x: number) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;
/**
 * The one rounding of money: cover and premium are decided in whole dollars, once, when the decision is made. Everything after
 * (the ticket, the HCS entry, the book, the HBAR premium, the rating) carries that number, so no two screens round differently.
 */
export const wholeDollars = (x: number) => Math.round(x);
export const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
