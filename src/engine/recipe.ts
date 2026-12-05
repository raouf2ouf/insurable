// Recipes: every product the agent writes is composed from the same primitives. The model fills a recipe; code checks it,
// backtests it and maps it onto the one reviewed on-chain template. The model never writes code in a money path.
import { z } from "zod";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------- primitives

export const TRIGGER_KINDS = ["price", "loan-ltv", "oracle-stale", "evm-event", "protocol-metric", "public-feed"] as const;

/** Chainlink feed proxies on Base whose staleness the agent can backtest (every round since the feed's first phase). Checked on-chain 2026-12-03. */
export const CHAINLINK_FEEDS: Record<string, `0x${string}`> = {
  "BTC/USD (Base)": "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F",
  "ETH/USD (Base)": "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
  "USDC/USD (Base)": "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B",
};

/** Price feeds the agent can both backtest and settle (Pyth on Hedera verifies the readings on-chain). */
export const FEEDS: Record<string, { pythId: `0x${string}`; history: { source: "binance"; symbol: string } | { source: "ecb"; base: string; quote: string }; note?: string }> = {
  "USDC/USD": { pythId: "0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a", history: { source: "binance", symbol: "USDCUSDT" }, note: "history is USDC/USDT on Binance (a proxy: USDT itself moves)" },
  "BTC/USD": { pythId: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", history: { source: "binance", symbol: "BTCUSDT" } },
  "ETH/USD": { pythId: "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", history: { source: "binance", symbol: "ETHUSDT" } },
  "HBAR/USD": { pythId: "0x3728e591097635310e6341af53db8b7ee42da9b3a8d918f9463ce9cca886dfbd", history: { source: "binance", symbol: "HBARUSDT" } },
  "SOL/USD": { pythId: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", history: { source: "binance", symbol: "SOLUSDT" } },
  "EUR/USD": { pythId: "0xa995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b", history: { source: "ecb", base: "EUR", quote: "USD" }, note: "history is the ECB daily reference rate" },
  "GBP/USD": { pythId: "0x84c2dde9633d93d1bcad84e7dc41c9d56578b7ec52fabedc1f335d673df0a7c1", history: { source: "ecb", base: "GBP", quote: "USD" }, note: "history is the ECB daily reference rate" },
};

/** Protocol metrics the agent can read and backtest. */
export const METRIC_SOURCES = {
  "morpho-market": "Morpho Blue market (id + chain): utilization hourly, from the Morpho API",
  "defillama-pool": "DefiLlama yield pool (uuid): APY or TVL daily",
} as const;

export const KNOWN_POOLS: Record<string, string> = {
  "Lido stETH": "747c1d2a-c668-4682-b9f9-296708a3dd90",
};

// The model fills this flat shape (flat is easier for structured output than nested unions); code validates it per kind.
export const Recipe = z.object({
  title: z.string().describe("short product name, e.g. 'USDC depeg, 1h average'"),
  trigger: z.object({
    kind: z.enum(TRIGGER_KINDS),
    feed: z.string().nullable().describe("price: a key of the feed catalog, e.g. 'USDC/USD'"),
    chainId: z.number().nullable(),
    marketId: z.string().nullable().describe("loan-ltv / morpho-market: the Morpho market id"),
    borrower: z.string().nullable().describe("loan-ltv: the borrower address"),
    contract: z.string().nullable().describe("evm-event: the contract address; oracle-stale: the Chainlink feed proxy (a value of the CHAINLINK_FEEDS catalog)"),
    event: z.string().nullable().describe("evm-event: the event, e.g. 'Paused'"),
    metric: z.enum(["utilization", "apy", "tvlUsd"]).nullable(),
    metricSource: z.enum(["morpho-market", "defillama-pool"]).nullable(),
    sourceId: z.string().nullable().describe("defillama-pool: the pool uuid"),
    url: z.string().nullable().describe("public-feed: where the reading is published"),
    attester: z.enum(["independent", "agent", "buyer"]).nullable().describe("public-feed: who reports the reading"),
    attesterName: z.string().nullable(),
  }),
  condition: z.object({
    cmp: z.enum(["below", "above"]),
    threshold: z.number().describe("in the feed's units: price in USD, utilization 0..1, APY in %, LTV in %, oracle-stale: minutes without an update"),
    mode: z.enum(["spot", "average", "sustained"]).describe("spot: any reading; average: mean over the window; sustained: every reading over the window"),
    windowHours: z.number(),
  }),
  payout: z.object({
    kind: z.enum(["fixed", "linear", "reported"]).describe("fixed: pay the cover amount; linear: notional x distance past ref / ref; reported: the attested loss"),
    ref: z.number().nullable().describe("linear: the reference, e.g. 1.0 for a stablecoin"),
  }),
  coverUsd: z.number().describe("the most this policy pays"),
  notionalUsd: z.number().nullable().describe("linear: the insured amount"),
  termDays: z.number(),
  exclusions: z.array(z.string()),
});
export type Recipe = z.infer<typeof Recipe>;

/** The product identity: what is measured and how it pays, not the sizes or threshold. Capacity and track record attach to it. */
export function recipeId(r: Recipe): `0x${string}` {
  const t = r.trigger;
  const shape = {
    kind: t.kind, feed: t.feed, metric: t.metric, metricSource: t.metricSource, sourceId: t.sourceId, marketId: t.kind === "protocol-metric" ? t.marketId : null,
    event: t.event, url: t.url, cmp: r.condition.cmp, mode: r.condition.mode, windowHours: r.condition.windowHours, payout: r.payout.kind,
    // undefined for other kinds, so JSON.stringify drops it and their ids stay the same
    contract: t.kind === "oracle-stale" ? t.contract?.toLowerCase() : undefined,
  };
  return `0x${createHash("sha256").update(JSON.stringify(shape)).digest("hex")}`;
}

/** Recipes reviewed before launch, with the capacity they start with (USD). Anything else is composed by the agent for a new risk. */
export const REVIEWED: { name: string; matches: (r: Recipe) => boolean; seedCapUsd: number }[] = [
  { name: "stablecoin depeg (average, linear)", matches: (r) => r.trigger.kind === "price" && /^(USDC|USDT)\//.test(r.trigger.feed ?? "") && r.condition.mode === "average" && r.payout.kind === "linear", seedCapUsd: 100_000 },
  { name: "crypto crash (fixed payout)", matches: (r) => r.trigger.kind === "price" && /^(BTC|ETH)\//.test(r.trigger.feed ?? "") && r.condition.cmp === "below" && r.payout.kind === "fixed", seedCapUsd: 50_000 },
  { name: "Morpho loan gap (liquidation penalty)", matches: (r) => r.trigger.kind === "loan-ltv" && r.payout.kind === "reported", seedCapUsd: 50_000 },
];

export const COMPOSED_SEED_CAP_USD = 2_500; // a new product starts here...
export const COMPOSED_MAX_CAP_USD = 100_000; // ...and doubles with each clean settled policy on HCS, up to this

export function reviewedMatch(r: Recipe) {
  return REVIEWED.find((x) => x.matches(r)) ?? null;
}
