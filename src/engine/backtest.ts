// Replays a recipe over its feed's history: for every start day, would a policy with these terms have paid, and how much?
import type { Point } from "../data/series.js";
import type { Recipe } from "./recipe.js";

export interface Backtest {
  windows: number; // overlapping term-length windows tested (one per day)
  hits: number;
  hitRate: number;
  meanPayoutFrac: number; // expected payout / cover, over all windows
  severityGivenHit: number; // mean payout / cover, over the windows that paid
  episodes: { date: string; reading: number }[]; // distinct trigger events, worst reading each
  from: string;
  to: string;
  years: number;
  note?: string;
}

const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** The reading the trigger compares: per point, after the window rule (spot uses the candle extreme when there is one). */
export function rolling(points: Point[], resolutionSecs: number, r: Recipe): number[] {
  const { cmp, mode, windowHours } = r.condition;
  const n = Math.max(1, Math.round((windowHours * 3600) / resolutionSecs));
  const out: number[] = new Array(points.length);
  if (mode === "spot") {
    for (let i = 0; i < points.length; i++) out[i] = cmp === "below" ? (points[i].lo ?? points[i].v) : (points[i].hi ?? points[i].v);
    return out;
  }
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += points[i].v;
    if (i >= n) sum -= points[i - n].v;
    if (mode === "average") out[i] = i + 1 >= n ? sum / n : NaN;
    else {
      // sustained: the trigger holds only if every reading in the window is past the threshold -> use the least extreme one
      if (i + 1 < n) { out[i] = NaN; continue; }
      let worst = points[i].v;
      for (let j = i - n + 1; j <= i; j++) worst = cmp === "below" ? Math.max(worst, points[j].v) : Math.min(worst, points[j].v);
      out[i] = worst;
    }
  }
  return out;
}

export function payoutFrac(r: Recipe, reading: number): number {
  if (r.payout.kind === "fixed" || r.payout.kind === "reported") return 1;
  const ref = r.payout.ref ?? r.condition.threshold;
  const notional = r.notionalUsd ?? r.coverUsd;
  const dist = r.condition.cmp === "below" ? ref - reading : reading - ref;
  return Math.max(0, Math.min(1, (notional * dist) / ref / r.coverUsd));
}

/**
 * `relativeTo`: for price levels that only mean something relative to today (BTC at $2,000, EUR/USD at 1.25), each past window is
 * rescaled so it starts at today's spot: the test asks "how often did the price move this far in this long", not "how often was
 * it at this level". Stablecoin pegs and protocol metrics are absolute (no rescaling).
 */
export function backtest(points: Point[], resolutionSecs: number, r: Recipe, relativeTo?: number): Backtest {
  if (relativeTo !== undefined) return backtestRelative(points, resolutionSecs, r, relativeTo);
  const read = rolling(points, resolutionSecs, r);
  const past = (x: number) => (r.condition.cmp === "below" ? x < r.condition.threshold : x > r.condition.threshold);
  const termSecs = r.termDays * 86400;
  let windows = 0, hits = 0, sumFrac = 0;
  const hitDays: { t: number; reading: number }[] = [];
  // index of each point's time, so each window is a slice
  let j0 = 0;
  for (let start = points[0].t; start + termSecs <= points[points.length - 1].t; start += 86400) {
    while (j0 < points.length && points[j0].t < start) j0++;
    let worst: number | null = null;
    for (let j = j0; j < points.length && points[j].t < start + termSecs; j++) {
      const x = read[j];
      if (Number.isNaN(x) || !past(x)) continue;
      if (worst === null || (r.condition.cmp === "below" ? x < worst : x > worst)) worst = x;
    }
    windows++;
    if (worst !== null) {
      hits++;
      sumFrac += payoutFrac(r, worst);
    }
  }
  // distinct episodes: readings past the threshold, grouped when less than 7 days apart
  for (let j = 0; j < points.length; j++) {
    const x = read[j];
    if (Number.isNaN(x) || !past(x)) continue;
    const last = hitDays[hitDays.length - 1];
    if (last && points[j].t - last.t < 7 * 86400) {
      if (r.condition.cmp === "below" ? x < last.reading : x > last.reading) last.reading = x;
      last.t = points[j].t;
    } else hitDays.push({ t: points[j].t, reading: x });
  }
  const years = (points[points.length - 1].t - points[0].t) / (365.25 * 86400);
  return {
    windows, hits, hitRate: windows ? hits / windows : 0, meanPayoutFrac: windows ? sumFrac / windows : 0,
    severityGivenHit: hits ? sumFrac / hits : 0,
    episodes: hitDays.map((h) => ({ date: day(h.t), reading: h.reading })).slice(-8),
    from: day(points[0].t), to: day(points[points.length - 1].t), years,
  };
}

function backtestRelative(points: Point[], resolutionSecs: number, r: Recipe, spot: number): Backtest {
  const read = rolling(points, resolutionSecs, r);
  const below = r.condition.cmp === "below";
  const past = (x: number) => (below ? x < r.condition.threshold : x > r.condition.threshold);
  const termSecs = r.termDays * 86400;
  let windows = 0, hits = 0, sumFrac = 0;
  const episodes: { t: number; reading: number }[] = [];
  let j0 = 0;
  for (let start = points[0].t; start + termSecs <= points[points.length - 1].t; start += 86400) {
    while (j0 < points.length && points[j0].t < start) j0++;
    const k = spot / points[j0].v; // this window, replayed from today's price
    let worst: number | null = null;
    for (let j = j0; j < points.length && points[j].t < start + termSecs; j++) {
      const x = read[j] * k;
      if (Number.isNaN(x) || !past(x)) continue;
      if (worst === null || (below ? x < worst : x > worst)) worst = x;
    }
    windows++;
    if (worst !== null) {
      hits++;
      sumFrac += payoutFrac(r, worst);
      const last = episodes[episodes.length - 1];
      if (!last || start - last.t > r.termDays * 86400) episodes.push({ t: start, reading: worst });
    }
  }
  const years = (points[points.length - 1].t - points[0].t) / (365.25 * 86400);
  return {
    windows, hits, hitRate: windows ? hits / windows : 0, meanPayoutFrac: windows ? sumFrac / windows : 0, severityGivenHit: hits ? sumFrac / hits : 0,
    episodes: episodes.map((h) => ({ date: day(h.t), reading: h.reading })).slice(-8),
    from: day(points[0].t), to: day(points[points.length - 1].t), years,
    note: `each past ${r.termDays}-day window replayed from today's price ${spot}`,
  };
}

// ---------------------------------------------------------------- vol model

/** Annualized realized vol of log returns. */
export function realizedVol(points: Point[], resolutionSecs: number): number {
  const rets: number[] = [];
  for (let i = 1; i < points.length; i++) if (points[i - 1].v > 0 && points[i].v > 0) rets.push(Math.log(points[i].v / points[i - 1].v));
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v * ((365 * 86400) / resolutionSecs));
}

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Probability a driftless lognormal touches a barrier within T years (reflection principle). */
export function barrierProb(spot: number, barrier: number, sigma: number, years: number): number {
  if (sigma <= 0 || years <= 0) return 0;
  const d = Math.abs(Math.log(barrier / spot)) / (sigma * Math.sqrt(years));
  if ((barrier < spot && spot <= barrier) || (barrier > spot && spot >= barrier)) return 1;
  return Math.min(1, 2 * normCdf(-d));
}
