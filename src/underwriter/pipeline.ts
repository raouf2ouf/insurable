// One request in, one decision out: a quote with a price and capacity, or a refusal naming the failed check.
// Model calls per request: 2 (intake, then loading or counter-offer).
import { randomUUID } from "node:crypto";
import { ask } from "../model/index.js";
import { Intake, INTAKE_SYSTEM, intakePrompt, Loading, LOADING_SYSTEM, CounterOffer, COUNTER_SYSTEM } from "./prompts.js";
import { CHAINLINK_FEEDS, COMPOSED_SEED_CAP_USD, FEEDS, recipeId, reviewedMatch, type Recipe } from "../engine/recipe.js";
import { chainlinkStaleness } from "../data/chainlink.js";
import { backtest, barrierProb, realizedVol, type Backtest } from "../engine/backtest.js";
import { dataExists, independentReading, lossValued, measurable, notControlled, notYetTriggered, type Check } from "../engine/checks.js";
import { clampLoading, floorRate, pct, priceCheck, usd, wholeDollars, type Floor } from "../engine/pricing.js";
import { activeLoanPolicy, capacity, recipeCapUsd, type CapacityResult } from "../engine/capacity.js";
import { binance, dvol, ecbFx, llamaPool, morphoUtilization } from "../data/sources.js";
import type { Receipt, Series } from "../data/series.js";
import { researchLoan, type LoanResearch } from "./loan.js";
import { book, trackRecord, reserve } from "./book.js";

/** The backtest in one sentence, for the model to cite instead of its own memory (the ticket shows the same counts). */
export function historyLine(bt: Backtest, termDays: number): string {
  const n = bt.episodes.length;
  return `${bt.hits.toLocaleString("en-US")} of ${bt.windows.toLocaleString("en-US")} overlapping ${termDays}-day windows from ${bt.from} to ${bt.to} would have paid (${(bt.hitRate * 100).toFixed(1)}%), in ${n} distinct episode${n === 1 ? "" : "s"}${n ? ` (${bt.episodes.slice(0, 6).map((e) => e.date).join(", ")}${n > 6 ? ", ..." : ""})` : ""}`;
}

export interface Step {
  at: number;
  kind: "received" | "model" | "research" | "check" | "backtest" | "price" | "decision" | "log" | "error";
  title: string;
  detail?: unknown;
  link?: string;
}

export interface Decision {
  id: string;
  buyer: string;
  request: string;
  at: string;
  verdict: "quote" | "refuse";
  summary: string;
  line: Intake["line"];
  recipe: Recipe | null;
  recipeId: `0x${string}` | null;
  product: string; // reviewed recipe name, or "composed: <title>"
  composed: boolean;
  checks: Check[];
  research: Receipt[];
  backtest?: Backtest;
  volProb?: number | null;
  floor?: Floor;
  loading?: Loading & { clamped: boolean; applied: number };
  premiumUsd?: number;
  coverUsd?: number;
  requestedCoverUsd?: number;
  capacity?: CapacityResult;
  counter?: CounterOffer;
  coveredBy?: number; // loan cover: the open policy that already covers this loan
  loan?: LoanResearch;
  basisRisk?: string;
  model: { calls: number; ms: number; backend: string };
  steps: Step[];
}

type Emit = (s: Step) => void;

export async function underwrite(buyer: string, request: string, context: Record<string, unknown> | undefined, emit: Emit = () => {}): Promise<Decision> {
  const steps: Step[] = [];
  const step = (kind: Step["kind"], title: string, detail?: unknown, link?: string) => {
    const s = { at: Date.now(), kind, title, detail, link };
    steps.push(s);
    emit(s);
  };
  const d: Decision = {
    id: randomUUID().slice(0, 8), buyer, request, at: new Date().toISOString(), verdict: "refuse", summary: "", line: "none",
    recipe: null, recipeId: null, product: "", composed: false, checks: [], research: [], model: { calls: 0, ms: 0, backend: "" }, steps,
  };
  step("received", `request from ${buyer}`, { request });

  // 1. the model turns words into a recipe (or says none fits)
  const intake = await ask({ purpose: "intake", system: INTAKE_SYSTEM, prompt: intakePrompt(request, context, d.at.slice(0, 10)), schema: Intake });
  d.model = { calls: 1, ms: intake.ms, backend: `${intake.backend}:${intake.model}` };
  const it = intake.value;
  d.summary = it.summary;
  d.line = it.line;
  d.recipe = it.recipe;
  d.basisRisk = it.basisRisk;
  step("model", it.recipe ? `recipe from primitives: ${it.recipe.title}` : "no recipe fits", { ...it, ms: intake.ms });

  const r = it.recipe;
  if (r) {
    d.recipeId = recipeId(r);
    const rev = reviewedMatch(r);
    d.composed = !rev && r.trigger.kind !== "loan-ltv";
    d.product = rev ? rev.name : `composed: ${r.title}`;
  }

  // 2. the checks code can run before research
  const checks: Check[] = [
    measurable(r),
    notControlled(it.buyerCanInfluence, it.controlWhy, r),
    lossValued(r, it.lossValuable, it.valuationWhy),
    independentReading(r),
  ];
  for (const c of checks) step("check", `${c.pass ? "pass" : "FAIL"}: ${c.name}`, c);

  // 3. research and backtest, only when the request can still be written
  let bt: Backtest | undefined;
  let volProb: number | null = null;
  if (r && checks.every((c) => c.pass)) {
    try {
      const res = await research(r, context, step);
      d.research.push(...res.receipts);
      d.loan = res.loan;
      if (res.loan) r.coverUsd = Math.round(res.loan.penaltyUsd); // the gap cover pays the penalty: code computes it, not the model
      const dc = dataExists(res.series?.points.length ?? 0, res.years, res.minYears, res.sourceName);
      checks.push(dc);
      step("check", `${dc.pass ? "pass" : "FAIL"}: ${dc.name}`, dc);
      if (dc.pass && res.series && r.trigger.kind !== "loan-ltv") {
        const now = res.series.points[res.series.points.length - 1].v;
        const nt = notYetTriggered(r, Number(now.toPrecision(6)));
        checks.push(nt);
        step("check", `${nt.pass ? "pass" : "FAIL"}: ${nt.name}`, nt);
      }
      if (checks.every((c) => c.pass) && res.series) {
        bt = backtest(res.series.points, res.series.resolutionSecs, res.btRecipe ?? r, res.relativeTo);
        if (res.note) bt.note = bt.note ? `${bt.note}; ${res.note}` : res.note;
        volProb = res.volProb;
        step("backtest", `${bt.hits} of ${bt.windows.toLocaleString("en-US")} past ${r.termDays}-day windows would have paid (${pct(bt.hitRate)})`, bt);
      }
    } catch (e) {
      const c: Check = { name: "data to price it", pass: false, why: `research failed: ${(e as Error).message}`, by: "code" };
      checks.push(c);
      step("error", c.why);
    }
  }

  // 4. capacity
  if (r && bt) {
    const rev = reviewedMatch(r);
    const track = d.recipeId ? await trackRecord(d.recipeId) : { settledClean: 0 };
    const cap = recipeCapUsd(rev ? rev.seedCapUsd : r.trigger.kind === "loan-ltv" ? 50_000 : null, track);
    const res = await reserve();
    const bk = await book();
    // one loss, one policy: a loan already covered by an open policy gets no second one, whoever asks
    const covering = r.trigger.kind === "loan-ltv" && d.loan ? activeLoanPolicy(bk, d.loan.marketId, d.loan.borrower) : undefined;
    d.coveredBy = covering?.serial;
    d.capacity = capacity(res.usd, bk, family(r), cap, covering);
    d.requestedCoverUsd = r.coverUsd;
    d.coverUsd = wholeDollars(Math.min(r.coverUsd, d.capacity.allowedUsd));
    const ok = d.coverUsd > 0;
    const capCheck: Check = {
      name: "capacity", pass: ok, by: "code",
      why: d.coverUsd < r.coverUsd
        ? `can write ${usd(d.coverUsd)} of the ${usd(r.coverUsd)} asked: ${d.capacity.binding}${d.composed ? ` (new product: starts small, grows with its HCS track record of ${track.settledClean} settled)` : ""}`
        : `${usd(r.coverUsd)} fits: ${d.capacity.binding}`,
    };
    checks.push(capCheck);
    step("check", `${ok ? "pass" : "FAIL"}: capacity`, capCheck);
  }
  d.checks = checks;
  const passed = checks.every((c) => c.pass) && !!bt;

  // 5. price: floor by code, loading by the model within bounds
  if (passed && r && bt) {
    const floor = floorRate(bt, volProb);
    d.floor = floor;
    d.backtest = bt;
    d.volProb = volProb;
    step("price", `floor ${pct(floor.rate)} of cover`, floor);
    const lp = await ask({
      purpose: "loading", system: LOADING_SYSTEM, schema: Loading,
      prompt: JSON.stringify({
        request, recipe: r, coverWrittenUsd: d.coverUsd, coverAskedUsd: r.coverUsd, product: d.product, composed: d.composed,
        history: historyLine(bt, r.termDays), backtest: bt, volProb, floor, basisRisk: it.basisRisk,
        loan: d.loan ? { ...d.loan, gapSeries: undefined, gapRecipe: undefined, receipts: undefined } : null,
      }),
    });
    d.model.calls++;
    d.model.ms += lp.ms;
    const { loading, clamped } = clampLoading(lp.value.loading, d.composed);
    d.loading = { ...lp.value, applied: loading, clamped };
    step("model", `loading ×${loading.toFixed(2)}${clamped ? ` (model said ×${lp.value.loading}, clamped by code)` : ""}`, d.loading);
    const premiumUsd = Math.max(1, wholeDollars(d.coverUsd! * floor.rate * loading));
    // 6. the price itself: above 25% of cover it is a prepaid payout, not insurance
    const pc = priceCheck(premiumUsd, d.coverUsd!);
    checks.push(pc);
    step("check", `${pc.pass ? "pass" : "FAIL"}: ${pc.name}`, pc);
    if (pc.pass) {
      d.premiumUsd = premiumUsd;
      d.verdict = "quote";
      step("decision", `QUOTE: cover ${usd(d.coverUsd!)} for ${usd(d.premiumUsd)} (${pct(d.premiumUsd / d.coverUsd!)}), ${r.termDays} days`);
    }
  }
  if (d.verdict !== "quote" && d.coveredBy !== undefined && checks.filter((c) => !c.pass).every((c) => c.name === "capacity")) {
    // nothing to counter-offer: the loan is covered already. Said by code, no model call.
    d.counter = { reply: `Policy #${d.coveredBy} already covers this loan. One loss gets one policy, so no second cover is written while it is open.`, alternative: null, alternativeFamily: null, alternativeCoverUsd: null };
    d.backtest ??= bt;
    step("decision", `REFUSED: capacity (policy #${d.coveredBy} already covers this loan)`);
  } else if (d.verdict !== "quote") {
    const failed = checks.filter((c) => !c.pass);
    const coverable = await coverableNow();
    // a refusal on price comes with what was priced, so the counter-offer can move the strike away from today's reading
    const priced = failed.some((c) => c.name === "price at most 25% of cover") && r && bt
      ? { trigger: r.trigger, condition: r.condition, termDays: r.termDays, backtest: { windows: bt.windows, hits: bt.hits }, floorRate: d.floor?.rate, loading: d.loading?.applied }
      : undefined;
    const co = await ask({
      purpose: "counter-offer", system: COUNTER_SYSTEM, schema: CounterOffer,
      prompt: JSON.stringify({ request, failed, summary: it.summary, coverable, priced }),
    });
    d.model.calls++;
    d.model.ms += co.ms;
    d.counter = clampCounter(co.value, coverable.maxCoverUsd);
    if (d.counter.clampedFromUsd) step("price", `counter-offer cut by code from ${usd(d.counter.clampedFromUsd)} to ${d.counter.alternativeCoverUsd ? usd(d.counter.alternativeCoverUsd) : "nothing"}: what the book can write today`);
    d.backtest ??= bt;
    step("decision", `REFUSED: ${failed.map((c) => c.name).join(", ") || "no data"}`, co.value);
  }
  return d;
}

/** What the agent can write today, with current prices, so a counter-offer names a trigger that exists and has not already hit. */
async function coverableNow() {
  const prices: Record<string, number> = {};
  await Promise.all(Object.entries(FEEDS).map(async ([k, f]) => {
    if (f.history.source !== "binance") return;
    try {
      const s = await binance(f.history.symbol, "1h", Math.floor(Date.now() / 1000) - 6 * 3600);
      prices[k] = s.points[s.points.length - 1].v;
    } catch {
      // a missing price only makes the counter-offer vaguer
    }
  }));
  // the most each family can take today, by the same limits a quote meets (free reserve, 40% per family, recipe cap)
  const res = await reserve();
  const b = await book();
  const maxCoverUsd: Record<string, number> = {};
  for (const feed of Object.keys(FEEDS)) {
    const seed = /^(USDC|USDT)\//.test(feed) ? 100_000 : /^(BTC|ETH)\//.test(feed) ? 50_000 : COMPOSED_SEED_CAP_USD;
    maxCoverUsd[feed] = Math.floor(capacity(res.usd, b, feed, seed).allowedUsd);
  }
  maxCoverUsd["protocol metric (new product)"] = Math.floor(capacity(res.usd, b, "protocol-metric", COMPOSED_SEED_CAP_USD).allowedUsd);
  maxCoverUsd["Morpho Blue loan gap"] = Math.floor(capacity(res.usd, b, "loan-ltv", 50_000).allowedUsd);
  for (const [name, a] of Object.entries(CHAINLINK_FEEDS)) {
    maxCoverUsd[`Chainlink ${name} stale`] = Math.floor(capacity(res.usd, b, `chainlink ${a.toLowerCase().slice(0, 10)}`, COMPOSED_SEED_CAP_USD).allowedUsd);
  }
  return {
    feeds: Object.keys(FEEDS), pricesNow: prices, maxCoverUsd,
    notes: { "BTC/ETH": "a crash (spot, fixed payout) is a reviewed recipe; other shapes start at $2,500", "USDC/USDT": "a depeg (average, linear payout) is a reviewed recipe" },
    metrics: ["Morpho Blue market utilization", "DefiLlama pool APY or TVL"], loans: "Morpho Blue loans (rescue + gap cover)",
  };
}

/** Code has the last word on any amount in a counter-offer: clamp it to what the family can take today and write it in. */
export function clampCounter(c: CounterOffer, maxCoverUsd: Record<string, number>): CounterOffer {
  const limit = c.alternativeFamily && c.alternativeFamily in maxCoverUsd ? maxCoverUsd[c.alternativeFamily] : COMPOSED_SEED_CAP_USD;
  const asked = c.alternativeCoverUsd;
  const amount = Math.max(0, asked && asked > 0 ? Math.min(asked, limit) : limit);
  const full = !!c.alternative && amount <= 0; // the alternative exists in principle, but the book has no room for it today
  const put = full ? "that cover" : usd(amount);
  const scrub = (s: string) => {
    let out = s.replaceAll("{cover}", put);
    // the asked amount written out in full ("$5,000,000", "$5000000"), when code cut it; thresholds keep their own figures
    if (asked && asked > amount) for (const f of [usd(asked), `$${Math.round(asked)}`]) out = out.replaceAll(f, put);
    // any "$5M" / "$250k" / "$2 million" above what can be written
    return out.replace(/\$\s?([\d.,]+)\s?(k|K|m|M|million|thousand)\b/g, (m, n: string, u: string) => {
      const v = Number(n.replace(/,/g, "")) * (/^(m|M|million)$/.test(u) ? 1e6 : 1e3);
      return v > amount ? put : m;
    });
  };
  const clamped = asked && asked > amount ? { clampedFromUsd: asked } : {};
  if (full) {
    // keep the model's first sentence (the failed check, per the prompt); code writes the rest, so no offer of nothing survives
    const why = c.reply.split(/(?<=[.!?])\s+/).find((s) => !s.includes("{cover}") && scrub(s) === s && !/\$\s?[\d.,]+\s?(k|K|m|M|million|thousand)\b/.test(s)) ?? "That request failed the checks.";
    const what = c.alternativeFamily ? `${c.alternativeFamily} cover` : "a different cover";
    return { ...c, reply: `${why} The nearest thing I could write is ${what}, but that book is full today, so I can't offer it now.`, alternative: null, alternativeCoverUsd: null, ...clamped };
  }
  let alternative = c.alternative ? scrub(c.alternative) : null;
  if (alternative && !alternative.includes(usd(amount))) alternative = `${alternative} (up to ${usd(amount)})`;
  return { ...c, reply: scrub(c.reply), alternative, alternativeCoverUsd: alternative ? amount : null, ...clamped };
}

export function family(r: Recipe): string {
  const t = r.trigger;
  if (t.kind === "price") return t.feed ?? "price";
  if (t.kind === "loan-ltv") return `loans ${t.marketId?.slice(0, 10)}`;
  if (t.kind === "protocol-metric") return `${t.metricSource} ${(t.sourceId ?? t.marketId ?? "").slice(0, 10)}`;
  if (t.kind === "oracle-stale") return `chainlink ${t.contract?.toLowerCase().slice(0, 10)}`;
  return t.kind;
}

interface Research {
  receipts: Receipt[];
  series: Series | null;
  btRecipe?: Recipe; // when the backtest runs on a derived series (loan gaps)
  years: number;
  minYears: number;
  sourceName: string;
  volProb: number | null;
  note?: string;
  loan?: LoanResearch;
  relativeTo?: number; // backtest moves from today's spot, not absolute levels
}

const SINCE_2018 = Date.parse("2018-01-01") / 1000;
const isStable = (feed: string) => /^(USDC|USDT|DAI)\//.test(feed);

async function research(r: Recipe, context: Record<string, unknown> | undefined, step: (k: Step["kind"], t: string, d?: unknown, l?: string) => void): Promise<Research> {
  const t = r.trigger;
  const years = (s: Series) => (s.points.length ? (s.points[s.points.length - 1].t - s.points[0].t) / (365.25 * 86400) : 0);
  const note = (s: Series) => step("research", `${s.receipt.source}: ${s.receipt.what}, ${s.receipt.points.toLocaleString("en-US")} points`, s.receipt);

  if (t.kind === "price") {
    const f = FEEDS[t.feed!];
    const s = f.history.source === "binance" ? await binance(f.history.symbol, "1h", SINCE_2018) : await ecbFx(f.history.base, f.history.quote, "1999-01-04");
    note(s);
    const receipts = [s.receipt];
    let volProb: number | null = null;
    let volNote = "";
    const spot = s.points[s.points.length - 1].v;
    if (!isStable(t.feed!)) {
      let sigma = realizedVol(s.points.slice(-Math.round((30 * 86400) / s.resolutionSecs)), s.resolutionSecs);
      const base = t.feed!.split("/")[0];
      if (base === "BTC" || base === "ETH") {
        const dv = await dvol(base);
        note(dv);
        receipts.push(dv.receipt);
        sigma = Math.max(sigma, dv.points[dv.points.length - 1].v / 100);
        volNote = `implied vol (Deribit DVOL) ${(sigma * 100).toFixed(0)}%`;
      } else volNote = `30-day realized vol ${(sigma * 100).toFixed(0)}%`;
      volProb = barrierProb(spot, r.condition.threshold, sigma, r.termDays / 365);
      step("research", `spot ${spot}, ${volNote}: P(touch ${r.condition.threshold} in ${r.termDays}d) = ${pct(volProb)}`);
    } else step("research", "stablecoin: no vol model (it mean-reverts); the floor comes from history alone");
    return { receipts, series: s, years: years(s), minYears: 3, sourceName: s.receipt.source, volProb, note: f.note, relativeTo: isStable(t.feed!) ? undefined : spot };
  }

  if (t.kind === "protocol-metric") {
    let s: Series;
    if (t.metricSource === "morpho-market") s = await morphoUtilization(t.marketId!, t.chainId ?? 8453, 730);
    else s = await llamaPool(t.sourceId!, t.metric === "tvlUsd" ? "tvlUsd" : "apy");
    note(s);
    return { receipts: [s.receipt], series: s, years: years(s), minYears: 0.9, sourceName: s.receipt.source, volProb: null, note: "protocol metrics have short histories: the loading carries the rest" };
  }

  if (t.kind === "oracle-stale") {
    const s = await chainlinkStaleness(t.contract as `0x${string}`);
    note(s);
    const nowMin = (Date.now() / 1000 - s.info.lastUpdate) / 60;
    step("research", `${s.info.description}: ${s.rounds.toLocaleString("en-US")} rounds since ${s.receipt.from?.slice(0, 10)}; longest silence ${s.maxGapMin} min; last update ${nowMin.toFixed(0)} min ago`);
    return {
      receipts: [s.receipt], series: s, years: years(s), minYears: 1, sourceName: s.receipt.source, volProb: null,
      note: "every round of the feed since its first phase: staleness is the feed's own history, not a model",
    };
  }

  if (t.kind === "loan-ltv") {
    const loan = await researchLoan(r, context, step);
    return { receipts: loan.receipts, series: loan.gapSeries, btRecipe: loan.gapRecipe, years: years(loan.gapSeries), minYears: 3, sourceName: "Binance BTC hourly", volProb: loan.gapVolProb, loan, note: loan.gapNote };
  }

  return { receipts: [], series: null, years: 0, minYears: 1, sourceName: `${t.kind} history`, volProb: null };
}
