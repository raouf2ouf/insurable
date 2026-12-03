// Read-only pre-flight for the reserve swap on SaucerSwap V2 (Hedera testnet). No keys, no transactions: mirror node REST reads and
// eth_call through the public JSON-RPC relay. Confirms which HBAR pools exist, records their depth and a quote at several sizes.
// Output: deployments/saucerswap-testnet.json.   npx tsx src/hedera/saucerswap-check.ts
// IDs from docs.saucerswap.finance/developerx/contract-deployments (Hedera testnet section), read 2026-12-03.
import { createPublicClient, http, parseAbi, type Hex } from "viem";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../config.js";

const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
const RELAY = process.env.HEDERA_TESTNET_RELAY ?? "https://testnet.hashio.io/api";

export const SAUCERSWAP_TESTNET = {
  factory: "0.0.1197038",
  router: "0.0.1414040",
  quoter: "0.0.1390002",
  whbarToken: "0.0.15058",
  whbarContract: "0.0.15057",
  // Circle's testnet USDC (what Blocky402 settles in) has no V2 pool with WHBAR. The factory's PoolCreated logs (mirror node,
  // 2026-12-03) show three WHBAR/USDC pools. Only 0.0.5449 (created 2024-02, treasury 0.0.3923) has depth. The other two
  // "USDC" tokens (0.0.11692495, 0.0.11692678) were minted days ago by an unknown account, with an empty and a 20-WHBAR pool.
  // Token names and metadata are untrusted data, so the swap is pinned to an allowlist by token id, never chosen by name.
  tokens: { "USDC (Circle)": "0.0.429274", USDC: "0.0.5449", SAUCE: "0.0.1183558" } as Record<string, string>,
  // SaucerSwap V2 is a Uniswap v3 fork; these are its fee tiers in hundredths of a bip
  fees: [500, 1500, 3000, 10000],
};

const FACTORY_ABI = parseAbi(["function getPool(address, address, uint24) view returns (address)"]);
const POOL_ABI = parseAbi([
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
]);
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

/** Long-zero EVM address of a Hedera entity (what HTS tokens answer to). */
export const longZero = (id: string) => `0x${BigInt(id.split(".")[2]).toString(16).padStart(40, "0")}` as Hex;

async function mirror<T>(path: string): Promise<T> {
  const r = await fetch(`${MIRROR}${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`mirror ${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

async function contractEvm(id: string): Promise<Hex> {
  const c = await mirror<{ evm_address: Hex }>(`/contracts/${id}`);
  return c.evm_address;
}

async function token(id: string) {
  const t = await mirror<{ symbol: string; name: string; decimals: string; total_supply: string; deleted: boolean }>(`/tokens/${id}`);
  return { id, symbol: t.symbol, name: t.name, decimals: Number(t.decimals), deleted: t.deleted };
}

async function main() {
  const pub = createPublicClient({ transport: http(RELAY, { timeout: 30_000 }) });
  const [factory, router, quoter] = await Promise.all([contractEvm(SAUCERSWAP_TESTNET.factory), contractEvm(SAUCERSWAP_TESTNET.router), contractEvm(SAUCERSWAP_TESTNET.quoter)]);
  const whbar = await token(SAUCERSWAP_TESTNET.whbarToken);
  const whbarEvm = longZero(whbar.id);
  const out: Record<string, unknown> = {
    checkedAt: new Date().toISOString(), network: "hedera:testnet", relay: RELAY, mirror: MIRROR, readOnly: true,
    contracts: { factory: { id: SAUCERSWAP_TESTNET.factory, evm: factory }, router: { id: SAUCERSWAP_TESTNET.router, evm: router }, quoter: { id: SAUCERSWAP_TESTNET.quoter, evm: quoter } },
    whbar: { ...whbar, evm: whbarEvm },
    pools: [] as unknown[],
  };
  console.log(`factory ${factory} router ${router} quoter ${quoter}; ${whbar.symbol} ${whbar.id} (${whbar.decimals} dec)`);

  for (const [label, id] of Object.entries(SAUCERSWAP_TESTNET.tokens)) {
    const tk = await token(id).catch((e) => ({ id, error: (e as Error).message }));
    if ("error" in tk) { console.log(label, id, tk.error); continue; }
    const tkEvm = longZero(id);
    for (const fee of SAUCERSWAP_TESTNET.fees) {
      const pool = await pub.readContract({ address: factory, abi: FACTORY_ABI, functionName: "getPool", args: [whbarEvm, tkEvm, fee] }).catch(() => null);
      if (!pool || /^0x0{40}$/i.test(pool)) continue;
      const [liquidity, slot0, token0] = await Promise.all([
        pub.readContract({ address: pool, abi: POOL_ABI, functionName: "liquidity" }),
        pub.readContract({ address: pool, abi: POOL_ABI, functionName: "slot0" }),
        pub.readContract({ address: pool, abi: POOL_ABI, functionName: "token0" }),
      ]);
      // depth: what the pool contract itself holds, from the mirror node
      const poolId = (await mirror<{ contract_id: string }>(`/contracts/${pool}`)).contract_id;
      const bal = await mirror<{ balance: { balance: number; tokens: { token_id: string; balance: number }[] } }>(`/accounts/${poolId}`).catch(() => null);
      const held = (tid: string, dec: number) => (bal?.balance.tokens.find((x) => x.token_id === tid)?.balance ?? 0) / 10 ** dec;
      // spot price HBAR in token units, from sqrtPriceX96 (token1 per token0, raw units)
      const p = (Number(slot0[0]) / 2 ** 96) ** 2;
      const whbarIs0 = token0.toLowerCase() === whbarEvm.toLowerCase();
      const tokPerHbar = (whbarIs0 ? p : 1 / p) * 10 ** (whbar.decimals - tk.decimals);
      const quotes: { hbarIn: number; out: number; impactPct: number }[] = [];
      for (const hbarIn of [10, 100, 1000, 10000]) {
        try {
          const q = await pub.simulateContract({
            address: quoter, abi: QUOTER_ABI, functionName: "quoteExactInputSingle",
            args: [{ tokenIn: whbarEvm, tokenOut: tkEvm, amountIn: BigInt(hbarIn) * 10n ** BigInt(whbar.decimals), fee, sqrtPriceLimitX96: 0n }],
          });
          const got = Number(q.result[0]) / 10 ** tk.decimals;
          quotes.push({ hbarIn, out: got, impactPct: tokPerHbar > 0 ? Math.round((1 - got / (hbarIn * tokPerHbar)) * 10000) / 100 : NaN });
        } catch (e) {
          quotes.push({ hbarIn, out: NaN, impactPct: NaN });
          console.log(`  quote ${hbarIn} HBAR failed: ${(e as Error).message.split("\n")[0].slice(0, 120)}`);
        }
      }
      const row = {
        pair: `WHBAR/${tk.symbol}`, token: tk, fee, pool, poolId, liquidity: liquidity.toString(), tick: slot0[1],
        spot: { [`${tk.symbol} per HBAR`]: tokPerHbar }, held: { WHBAR: held(whbar.id, whbar.decimals), [tk.symbol]: held(id, tk.decimals) }, quotes,
      };
      (out.pools as unknown[]).push(row);
      console.log(`${row.pair} fee ${fee}: pool ${poolId} liquidity ${liquidity} spot ${tokPerHbar.toPrecision(6)} ${tk.symbol}/HBAR; holds ${row.held.WHBAR} WHBAR + ${row.held[tk.symbol]} ${tk.symbol}`);
      for (const q of quotes) console.log(`  ${q.hbarIn} HBAR -> ${q.out} ${tk.symbol} (impact ${q.impactPct}%)`);
    }
  }
  if (!(out.pools as unknown[]).length) console.log("no WHBAR pools found for the listed tokens");
  writeFileSync(resolve(ROOT, "deployments/saucerswap-testnet.json"), JSON.stringify(out, null, 2));
  console.log("wrote deployments/saucerswap-testnet.json");
}

// run only as a script, not when another module imports the constants
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
