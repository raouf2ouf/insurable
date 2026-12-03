import { cached, getJson, receiptFor, type Point, type Series } from "./series.js";

// ---------------------------------------------------------------- Binance klines (crypto prices; USDC/USDT carries the March 2023 depeg)
export async function binance(symbol: string, interval: "1h" | "1d", fromSecs: number, toSecs: number = Math.floor(Date.now() / 1000)): Promise<Series> {
  const t0 = Date.now();
  const step = interval === "1h" ? 3600 : 86400;
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}`;
  const points = await cached(`binance:${symbol}:${interval}:${fromSecs}:${Math.floor(toSecs / 3600)}`, 3600, async () => {
    const out: Point[] = [];
    let start = fromSecs * 1000;
    while (start < toSecs * 1000) {
      const rows = await getJson<unknown[][]>(`${url}&startTime=${start}&limit=1000`);
      if (!rows.length) break;
      // close and low: the low is what a threshold trigger can hit inside the candle
      for (const r of rows) out.push({ t: Math.floor(Number(r[0]) / 1000), v: Number(r[4]), lo: Number(r[3]), hi: Number(r[2]) } as Point);
      start = Number(rows[rows.length - 1][0]) + step * 1000;
      if (rows.length < 1000) break;
    }
    return out;
  });
  return { points, resolutionSecs: step, receipt: receiptFor("Binance", url, `${symbol} ${interval} closes`, points, t0) };
}

// ---------------------------------------------------------------- ECB reference rates via Frankfurter (FX, daily since 1999)
export async function ecbFx(base: string, quote: string, fromIso: string): Promise<Series> {
  const t0 = Date.now();
  const url = `https://api.frankfurter.dev/v1/${fromIso}..?base=${base}&symbols=${quote}`;
  const points = await cached(`ecb:${base}${quote}:${fromIso}:${new Date().toISOString().slice(0, 10)}`, 86400, async () => {
    const j = await getJson<{ rates: Record<string, Record<string, number>> }>(url);
    return Object.entries(j.rates).map(([d, r]) => ({ t: Date.parse(d) / 1000, v: r[quote] }));
  });
  return { points, resolutionSecs: 86400, receipt: receiptFor("ECB via Frankfurter", url, `${base}/${quote} daily reference rate`, points, t0) };
}

// ---------------------------------------------------------------- Deribit DVOL (BTC/ETH 30-day implied vol, %)
export async function dvol(currency: "BTC" | "ETH", days = 30): Promise<Series> {
  const t0 = Date.now();
  const end = Date.now();
  const url = `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=${currency}&resolution=3600&start_timestamp=${end - days * 86400_000}&end_timestamp=${end}`;
  const points = await cached(`dvol:${currency}:${Math.floor(end / 3600_000)}`, 3600, async () => {
    const j = await getJson<{ result: { data: number[][] } }>(url);
    return j.result.data.map((r) => ({ t: Math.floor(r[0] / 1000), v: r[4] }));
  });
  return { points, resolutionSecs: 3600, receipt: receiptFor("Deribit", url, `${currency} DVOL (implied vol, %)`, points, t0) };
}

// ---------------------------------------------------------------- Morpho Blue API (market state and history)
const MORPHO_API = "https://blue-api.morpho.org/graphql";

export async function morphoUtilization(marketId: string, chainId: number, days = 365): Promise<Series> {
  const t0 = Date.now();
  const end = Math.floor(Date.now() / 1000);
  const points = await cached(`morpho-util:${marketId}:${chainId}:${days}:${Math.floor(end / 3600)}`, 3600, async () => {
    // the API returns at most 5,000 points per series: hourly history comes in 200-day chunks
    const out = new Map<number, number>();
    for (let from = end - days * 86400; from < end; from += 200 * 86400) {
      const to = Math.min(end, from + 200 * 86400);
      const query = `{ marketById(marketId:"${marketId}", chainId:${chainId}){ historicalState { utilization(options:{startTimestamp:${from}, endTimestamp:${to}, interval:HOUR}) { x y } } } }`;
      const j = await getJson<{ data?: { marketById?: { historicalState?: { utilization?: { x: number; y: number }[] } } }; errors?: { message: string }[] }>(MORPHO_API, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }),
      });
      const u = j.data?.marketById?.historicalState?.utilization;
      if (!u) throw new Error(`Morpho API: ${j.errors?.[0]?.message ?? "no utilization history"}`);
      for (const p of u) if (p.y !== null) out.set(p.x, p.y);
    }
    return [...out.entries()].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
  });
  return { points, resolutionSecs: 3600, receipt: receiptFor("Morpho API", MORPHO_API, `market ${marketId.slice(0, 10)}… utilization, hourly`, points, t0) };
}

export interface MorphoMarketInfo {
  loan: string;
  collateral: string;
  lltv: number;
  utilization: number;
  supplyUsd: number;
  borrowUsd: number;
}

export async function morphoMarket(marketId: string, chainId: number): Promise<{ info: MorphoMarketInfo; receipt: Series["receipt"] }> {
  const t0 = Date.now();
  const query = `{ marketById(marketId:"${marketId}", chainId:${chainId}){ lltv loanAsset { symbol } collateralAsset { symbol } state { utilization supplyAssetsUsd borrowAssetsUsd } } }`;
  const j = await cached(`morpho-mkt:${marketId}:${Math.floor(Date.now() / 600_000)}`, 600, () =>
    getJson<{ data: { marketById: { lltv: string; loanAsset: { symbol: string }; collateralAsset: { symbol: string }; state: { utilization: number; supplyAssetsUsd: number; borrowAssetsUsd: number } } } }>(MORPHO_API, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }),
    }));
  const m = j.data.marketById;
  return {
    info: { loan: m.loanAsset.symbol, collateral: m.collateralAsset.symbol, lltv: Number(m.lltv) / 1e18, utilization: m.state.utilization, supplyUsd: m.state.supplyAssetsUsd, borrowUsd: m.state.borrowAssetsUsd },
    receipt: { source: "Morpho API", url: MORPHO_API, what: `market ${m.collateralAsset.symbol}/${m.loanAsset.symbol} state`, points: 1, ms: Date.now() - t0 },
  };
}

// ---------------------------------------------------------------- DefiLlama yields (APY and TVL history per pool)
export async function llamaPool(poolId: string, field: "apy" | "tvlUsd"): Promise<Series> {
  const t0 = Date.now();
  const url = `https://yields.llama.fi/chart/${poolId}`;
  const points = await cached(`llama:${poolId}:${field}:${new Date().toISOString().slice(0, 13)}`, 3600, async () => {
    const j = await getJson<{ data: { timestamp: string; apy: number; tvlUsd: number }[] }>(url);
    return j.data.filter((d) => d[field] != null).map((d) => ({ t: Date.parse(d.timestamp) / 1000, v: d[field] }));
  });
  return { points, resolutionSecs: 86400, receipt: receiptFor("DefiLlama", url, `pool ${poolId.slice(0, 8)}… ${field}, daily`, points, t0) };
}
