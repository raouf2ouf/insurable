# Uniswap developer feedback

From building the rescue path of the underwriter agent. A keeper sells part of a Morpho Blue borrower's cbBTC collateral for USDC through Uniswap on Base, repays debt, and must end within 3% of the oracle price. It is tested on a Base mainnet fork at block 65,502,075, replaying the 2026-12-03 BTC crash.

Code: `contracts/src/RescueRight.sol` (sales and the price bound), `src/keeper/fork.ts` (`quote`, `planRescue`, `executeRescue`), `contracts/test/ForkReplay.t.sol`.

## What worked well

- **QuoterV2 works the same on a fork as on mainnet.** The keeper sizes a rescue from live quotes before sending it, and the contract enforces the price bound on the actual result.
- **Plain v3 pools with fee tiers are easy to route across.** Two pools (0.05% and 0.3%) were enough to keep a $388k sale inside the 3% bound.

## Friction we hit

1. **The quoter's functions are not `view`.** `quoteExactInputSingle` changes state and then reverts, so typed clients refuse `readContract` and you must `simulateContract` / `eth_call` it. That is documented, but the ABI shape still pushes you into the wrong call first. A real `view` quoter, or a lens that says so in its name, would save time.
2. **Sizing a sale whose size depends on its own price impact is circular.** To repay debt D, you sell collateral worth D × (1 + fee) / (1 − loss), but the loss depends on how much you sell. We iterate: quote, recompute, quote again, until the quoted output covers the repayment. An "exact output, split across these pools" quote, or a helper that solves the amount for a target output, would remove the loop.
3. **There is no on-chain quote for a split.** We quote each pool separately and add the results. Our 60/40 split is fixed, not optimized. A quoter that takes `(pools[], totalIn)` and returns the best split would make keepers both safer and cheaper.
4. **Selling the whole amount through one pool failed our 3% bound** (`SoldTooCheap` in our contract). We found this only by running it on a fork. A per-pool depth view ("how much can I sell before price impact passes X%") would have pointed to the split at once.

## Where it touches Uniswap

| What | Where |
|---|---|
| Sales and the per-sale price bound | `contracts/src/RescueRight.sol`, `deleverage` and `Sale[]` |
| Swap hops (v3/v4) | `contracts/src/vendor/LiquidatorBase.sol` (vendored from lw-platform, credited) |
| Quotes and sizing | `src/keeper/fork.ts`, `quote` and `planRescue` (QuoterV2 `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a`) |
| Fork replay test | `contracts/test/ForkReplay.t.sol` |
