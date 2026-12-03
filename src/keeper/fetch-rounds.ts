// Saves the real Chainlink BTC/USD rounds on Base from just before the 2026-12-03 crossing to the liquidation, for the replay.
// Read-only calls to Base mainnet (BASE_RPC_URL). Output: data/replay/btc-usd-base-2026-12-03.json
import { createPublicClient, http, parseAbi } from "viem";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, need } from "../config.js";

const FEED = "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F" as const; // Chainlink BTC/USD proxy, the Morpho oracle's BASE_FEED_1
const ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 id) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
export const CROSSED_BLOCK = 65_502_076n;
export const LIQUIDATION_BLOCK = 65_560_762n;

const pub = createPublicClient({ transport: http(need("BASE_RPC_URL"), { timeout: 30_000, batch: { batchSize: 20 } }) });
const first = await pub.readContract({ address: FEED, abi: ABI, functionName: "latestRoundData", blockNumber: CROSSED_BLOCK - 1n });
const last = await pub.readContract({ address: FEED, abi: ABI, functionName: "latestRoundData", blockNumber: LIQUIDATION_BLOCK });
const ids: bigint[] = [];
for (let id = first[0]; id <= last[0]; id++) ids.push(id);
const rounds = [];
for (let i = 0; i < ids.length; i += 20) {
  const batch = await Promise.all(ids.slice(i, i + 20).map((id) => pub.readContract({ address: FEED, abi: ABI, functionName: "getRoundData", args: [id] })));
  for (const r of batch) rounds.push({ roundId: r[0].toString(), answer: r[1].toString(), startedAt: Number(r[2]), updatedAt: Number(r[3]) });
}
const out = {
  feed: FEED, chain: "base", description: "Chainlink BTC/USD (8 decimals), every round from the block before the borrower crossed 80% LTV to the block of its liquidation",
  crossedBlock: Number(CROSSED_BLOCK), liquidationBlock: Number(LIQUIDATION_BLOCK), rounds,
};
mkdirSync(resolve(ROOT, "data/replay"), { recursive: true });
writeFileSync(resolve(ROOT, "data/replay/btc-usd-base-2026-12-03.json"), JSON.stringify(out, null, 1));
console.log(rounds.length, "rounds", rounds[0].answer, "->", rounds[rounds.length - 1].answer);
