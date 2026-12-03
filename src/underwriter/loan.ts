// Line 1 research: read the loan on chain, price the rescue right (paid only when used) and the gap cover (paid upfront).
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { config } from "../config.js";
import { binance, dvol, morphoMarket } from "../data/sources.js";
import type { Receipt, Series } from "../data/series.js";
import { barrierProb } from "../engine/backtest.js";
import type { Recipe } from "../engine/recipe.js";
import { pct, usd } from "../engine/pricing.js";

export const MORPHO_ABI = parseAbi([
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
  "function isAuthorized(address authorizer, address authorized) view returns (bool)",
  "function setAuthorization(address authorized, bool newIsAuthorized)",
]);
export const ORACLE_ABI = parseAbi(["function price() view returns (uint256)"]);

export const RESCUE = { triggerLtv: 80, targetLtv: 70, maxAfterLtv: 76, minAfterLtv: 68, feeBps: 50, maxSlippageBps: 300 };

export interface LoanResearch {
  chainId: number;
  marketId: Hex;
  borrower: Hex;
  block: number;
  rpc: string;
  debtUsd: number;
  collateral: number; // whole tokens
  collateralSymbol: string;
  price: number; // USD per collateral token, from the market's own oracle
  ltv: number; // %
  lltv: number; // %
  rescue: typeof RESCUE;
  pRescue: number; // chance the keeper has to act within the term
  penaltyUsd: number; // what a liquidation would cost the borrower
  priceAtTrigger: number;
  priceAtLiquidation: number;
  receipts: Receipt[];
  gapSeries: Series;
  gapRecipe: Recipe;
  gapNote: string;
  gapVolProb: number | null;
}

export async function readLoan(marketId: Hex, borrower: Hex, rpcUrl = config.evm.rpcUrl) {
  const pub = createPublicClient({ transport: http(rpcUrl, { timeout: 30_000 }) });
  const [block, pos, mkt, mp] = await Promise.all([
    pub.getBlockNumber(),
    pub.readContract({ address: config.evm.morpho, abi: MORPHO_ABI, functionName: "position", args: [marketId, borrower] }),
    pub.readContract({ address: config.evm.morpho, abi: MORPHO_ABI, functionName: "market", args: [marketId] }),
    pub.readContract({ address: config.evm.morpho, abi: MORPHO_ABI, functionName: "idToMarketParams", args: [marketId] }),
  ]);
  const price = await pub.readContract({ address: mp[2], abi: ORACLE_ABI, functionName: "price" });
  const [, borrowShares, collateral] = pos;
  const [, , tba, tbs] = mkt;
  const debtRaw = (borrowShares * (tba + 1n) + tbs + 1_000_000n - 1n) / (tbs + 1_000_000n);
  const valueRaw = (collateral * price) / 10n ** 36n;
  return {
    block: Number(block), debtRaw, collateralRaw: collateral, priceRaw: price, valueRaw, params: mp,
    ltv: valueRaw === 0n ? Infinity : Number((debtRaw * 1_000_000n) / valueRaw) / 10_000,
    lltv: Number(mp[4]) / 1e16,
  };
}

export async function researchLoan(r: Recipe, context: Record<string, unknown> | undefined, step: (k: "research", t: string, d?: unknown) => void): Promise<LoanResearch> {
  const marketId = (r.trigger.marketId ?? context?.marketId) as Hex;
  const borrower = (r.trigger.borrower ?? context?.borrower) as Hex;
  const chainId = Number(r.trigger.chainId ?? context?.chainId ?? 8453);
  const receipts: Receipt[] = [];

  const t0 = Date.now();
  const onchain = await readLoan(marketId, borrower);
  const debtUsd = Number(onchain.debtRaw) / 1e6;
  const collateral = Number(onchain.collateralRaw) / 1e8;
  const price = Number(onchain.priceRaw) / 1e34;
  receipts.push({ source: `${config.evm.name} RPC`, url: "eth_call Morpho.position / market / oracle.price", what: `loan ${borrower.slice(0, 8)}… at block ${onchain.block}`, points: 1, ms: Date.now() - t0 });
  step("research", `on chain (block ${onchain.block.toLocaleString("en-US")}): ${collateral.toFixed(2)} cbBTC vs ${usd(debtUsd)} debt, LTV ${onchain.ltv.toFixed(2)}% (liquidation at ${onchain.lltv}%)`);

  const m = await morphoMarket(marketId, chainId);
  receipts.push(m.receipt);
  step("research", `market ${m.info.collateral}/${m.info.loan}: ${usd(m.info.supplyUsd)} supplied, utilization ${pct(m.info.utilization)}`, m.info);

  const dv = await dvol("BTC");
  receipts.push(dv.receipt);
  const sigma = dv.points[dv.points.length - 1].v / 100;
  const priceAtTrigger = price * (onchain.ltv / RESCUE.triggerLtv);
  const priceAtLiquidation = price * (onchain.ltv / onchain.lltv);
  const years = r.termDays / 365;
  const pRescue = onchain.ltv >= RESCUE.triggerLtv ? 1 : barrierProb(price, priceAtTrigger, sigma, years);
  step("research", `BTC ${usd(price)}; DVOL ${(sigma * 100).toFixed(0)}%: P(loan reaches ${RESCUE.triggerLtv}% LTV at ${usd(priceAtTrigger)} within ${r.termDays}d) = ${pct(pRescue)}`);

  // Liquidation incentive factor for this LLTV (Morpho Blue): min(1.15, 1 / (0.3 x LLTV + 0.7))
  const lif = Math.min(1.15, 1 / (0.3 * (onchain.lltv / 100) + 0.7));
  const penaltyUsd = debtUsd * (lif - 1);

  // The gap: the price falls from the rescue trigger past liquidation before the keeper can act. Conservative proxy: an hour in
  // which BTC fell more than the distance between 80% and the LLTV (Binance hourly lows since 2018).
  const gapDrop = 1 - RESCUE.triggerLtv / onchain.lltv;
  const btc = await binance("BTCUSDT", "1h", Date.parse("2018-01-01") / 1000);
  receipts.push(btc.receipt);
  const pts = btc.points;
  const allDrops = pts.slice(1).map((p, i) => ({ t: p.t, v: (pts[i].v - (p.lo ?? p.v)) / pts[i].v }));
  // regime: price the gap on the last four years; say how different the earlier years were
  const since = Date.parse("2022-01-01") / 1000;
  const drops = allDrops.filter((p) => p.t >= since);
  const before = allDrops.filter((p) => p.t < since);
  const n = (xs: { v: number }[]) => xs.filter((p) => p.v > 1 - RESCUE.triggerLtv / onchain.lltv).length;
  const perYear = (xs: { t: number }[], k: number) => (xs.length ? (k / (xs.length / 8766)).toFixed(1) : "0");
  const gapSeries: Series = { points: drops, resolutionSecs: 3600, receipt: btc.receipt };
  const regimeNote = `hours with a ${pct(1 - RESCUE.triggerLtv / onchain.lltv)} drop: ${perYear(drops, n(drops))}/year since 2022 vs ${perYear(before, n(before))}/year in 2018-2021; priced on 2022 onward`;
  const gapRecipe: Recipe = { ...r, condition: { cmp: "above", threshold: gapDrop, mode: "spot", windowHours: 1 }, payout: { kind: "fixed", ref: null }, coverUsd: penaltyUsd };
  step("research", `gap = BTC falling ${pct(gapDrop)} inside one hour (80% to ${onchain.lltv}% LTV); liquidation penalty ${usd(penaltyUsd)} (LIF ${lif.toFixed(4)})`);

  return {
    chainId, marketId, borrower, block: onchain.block, rpc: config.evm.name, debtUsd, collateral, collateralSymbol: m.info.collateral, price,
    ltv: onchain.ltv, lltv: onchain.lltv, rescue: RESCUE, pRescue, penaltyUsd, priceAtTrigger, priceAtLiquidation, receipts, gapSeries, gapRecipe,
    gapNote: `gap proxy: any hour with a BTC drop larger than the 80%-to-LLTV distance (conservative: the keeper acts within seconds); ${regimeNote}`,
    gapVolProb: null,
  };
}
