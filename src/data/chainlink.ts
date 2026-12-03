// Chainlink feed staleness history, from the feed's own rounds: every round's updatedAt, read with getRoundData through Multicall3
// (free RPC tiers cap eth_getLogs at 10 blocks, so events are not an option). Read-only calls to Base mainnet via BASE_RPC_URL.
// Output: an hourly series of "the longest the feed went without an update, reached inside this hour", in minutes.
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { base } from "viem/chains";
import { need } from "../config.js";
import { cached, receiptFor, type Point, type Series } from "./series.js";

const PROXY_ABI = parseAbi([
  "function phaseId() view returns (uint16)",
  "function phaseAggregators(uint16) view returns (address)",
  "function getRoundData(uint80 id) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const AGG_ABI = parseAbi(["function latestRound() view returns (uint256)"]);
const BATCH = 500;

const client = () => createPublicClient({ chain: base, transport: http(need("BASE_RPC_URL"), { timeout: 60_000 }) });

export interface FeedInfo { description: string; phases: number; lastUpdate: number; heartbeatHint: number }

/** Checks the address is a Chainlink feed proxy and reads what the quote needs. Throws if it is not one. */
export async function chainlinkFeed(proxy: Hex): Promise<FeedInfo> {
  const pub = client();
  const [description, phase, latest] = await Promise.all([
    pub.readContract({ address: proxy, abi: PROXY_ABI, functionName: "description" }),
    pub.readContract({ address: proxy, abi: PROXY_ABI, functionName: "phaseId" }),
    pub.readContract({ address: proxy, abi: PROXY_ABI, functionName: "latestRoundData" }),
  ]);
  return { description, phases: Number(phase), lastUpdate: Number(latest[3]), heartbeatHint: 0 };
}

/** updatedAt of every round in one phase. Closed phases never change, so they are cached for good. */
async function phaseTimes(proxy: Hex, phase: number, current: boolean): Promise<number[]> {
  return cached(`chainlink-rounds:${proxy.toLowerCase()}:${phase}${current ? `:${Math.floor(Date.now() / 3_600_000)}` : ""}`, current ? 3600 : 10 * 365 * 86400, async () => {
    const pub = client();
    const agg = await pub.readContract({ address: proxy, abi: PROXY_ABI, functionName: "phaseAggregators", args: [phase] });
    const last = Number(await pub.readContract({ address: agg, abi: AGG_ABI, functionName: "latestRound" }));
    const times: number[] = [];
    for (let start = 1; start <= last; start += BATCH) {
      const ids = Array.from({ length: Math.min(BATCH, last - start + 1) }, (_, i) => (BigInt(phase) << 64n) | BigInt(start + i));
      const res = await pub.multicall({ contracts: ids.map((id) => ({ address: proxy, abi: PROXY_ABI, functionName: "getRoundData" as const, args: [id] as const })), batchSize: 0 });
      for (const r of res) if (r.status === "success" && r.result[3] > 0n) times.push(Number(r.result[3]));
    }
    return times;
  });
}

/**
 * Hourly series: for each hour, the longest time without an update reached inside it (minutes). A gap [a, b) grows from 0 to b - a;
 * inside hour [H, H + 1h) it reaches min(b, H + 1h) - a. The gap still open now runs to now.
 */
export async function chainlinkStaleness(proxy: Hex): Promise<Series & { info: FeedInfo; rounds: number; maxGapMin: number }> {
  const t0 = Date.now();
  const info = await chainlinkFeed(proxy);
  const times: number[] = [];
  for (let p = 1; p <= info.phases; p++) for (const t of await phaseTimes(proxy, p, p === info.phases)) times.push(t); // too many to spread
  times.sort((a, b) => a - b);
  const now = Math.floor(Date.now() / 1000);
  const firstHour = Math.floor(times[0] / 3600) * 3600;
  const hours = Math.ceil((now - firstHour) / 3600);
  const v = new Float64Array(hours);
  let maxGap = 0;
  for (let i = 0; i < times.length; i++) {
    const a = times[i];
    const b = i + 1 < times.length ? times[i + 1] : now;
    if (b <= a) continue;
    maxGap = Math.max(maxGap, b - a);
    for (let h = Math.floor((a - firstHour) / 3600); h < hours && firstHour + h * 3600 < b; h++) {
      const reached = Math.min(b, firstHour + (h + 1) * 3600) - a;
      if (reached > v[h]) v[h] = reached;
    }
  }
  const points: Point[] = Array.from(v, (s, h) => ({ t: firstHour + h * 3600, v: Math.round((s / 60) * 10) / 10 }));
  return {
    points, resolutionSecs: 3600, info, rounds: times.length, maxGapMin: Math.round(maxGap / 60),
    receipt: receiptFor("Base RPC (Chainlink rounds via Multicall3)", `getRoundData on ${proxy}`, `${info.description}: ${times.length.toLocaleString("en-US")} rounds over ${info.phases} phases, hourly max staleness`, points, t0),
  };
}
