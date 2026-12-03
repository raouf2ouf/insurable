// The price: a floor computed by code from the data, times a loading the model picks within bounds code enforces.
import type { Backtest } from "./backtest.js";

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

export const pct = (x: number) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;
export const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
