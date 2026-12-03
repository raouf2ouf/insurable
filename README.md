# Underwriter

**An AI underwriter: tell it what you are afraid of losing, and it either writes cover with a trigger, a price and a limit, or refuses and names the check that failed.**

### The measured result

A real Morpho Blue loan on Base (17.3 cbBTC against 758k USDC) was **liquidated on 2026-12-03 at 12:55:28 UTC for a $33,234 penalty.** We replayed that day's 213 real Chainlink rounds on a fork of Base mainnet, this time with the agent's cover:

- At 09:39:48, LTV 81.16%, the keeper sells 7.20 cbBTC over the two real Uniswap v3 pools and brings the loan back to 70.00%.
- **The borrower's all-in cost is $12,138, against the $33,234 penalty.** It is measured as equity before and after at the same oracle price, so the agent's fee, pool fees and price impact are all included.
- At 12:55, when the real loan was liquidated, an outside liquidator tries and Morpho answers "position is healthy".

### Real and simulated

| Real | Simulated |
|---|---|
| The loan, Morpho, the Uniswap pools, the Chainlink rounds (on the fork) | Base is an anvil **fork** of mainnet; nothing is sent to mainnet |
| Every model decision and its reason; all market data and history, with receipts | Hedera is a **local node**; testnet is one `NETWORK=testnet` away and waits on an account |
| x402 payments (official client and facilitator), HTS policy NFTs, policy contracts, payouts, the HCS log, ERC-8004 identity and feedback | Pyth readings come from a MockPyth with Pyth's interface. The depeg claim replays the 2023 SVB-weekend prices. |
| | The buyers are our own agents; money is scaled ($1 of cover reserves $0.0001 of HBAR) |

### Run it: one command

```sh
npm install && echo 'BASE_RPC_URL=<archive RPC for Base>' >> .env
npm run demo          # Hedera local node + setup + contracts + server; open http://localhost:4402
```

Needs Docker, Node 22, Foundry, and the `claude` CLI logged in. Then click the four buttons in order. [DEMO.md](DEMO.md) is the script; Ctrl-C stops everything.

> Unaudited. Do not use with real money. Built for ETHGlobal Agentic Markets (2026-12). Hedera carries the money and the decisions; Uniswap v3 does the rescue ([where](#uniswap-where-it-is-used)).

## What it does

1. A buyer agent describes a risk in words (`POST /api/quote`, free).
2. The model maps the words onto a **recipe** built from shared primitives: trigger source, condition, payout, cap, term and exclusions.
3. Code runs seven checks and refuses at the first failure, naming it:
   1. measurable trigger;
   2. buyer does not control it;
   3. loss can be valued;
   4. independent reading;
   5. not already triggered;
   6. data to price it;
   7. capacity.
4. Code researches free public data (with a receipt per fetch) and backtests the recipe over every past window of the same length.
5. Code sets the price floor. The model adds a loading of 1.2–3.0× with a written reason; code clamps it.
6. Code caps the cover by the reserve, by 40% of the reserve per trigger family, and by the recipe's capacity. A recipe nobody has written before starts at $2,500 and doubles per clean settlement logged on HCS.
7. The buyer pays the premium over **x402**. The agent verifies the payment, binds the policy, then settles, so a failed bind never charges the buyer.
8. Binding mints an **HTS** NFT to the buyer and clones the one reviewed **policy template**, which holds the full cap. Every quote, refusal, bind, premium, rescue and settlement is logged on **HCS**.
9. Settlement uses no model:
   - Price policies verify signed Pyth readings and pay automatically.
   - For loans, a keeper calls `RescueRight` at 80% LTV. It sells part of the collateral on Uniswap, repays debt, and must end between 68% and 76% LTV (it can neither leave the loan too high nor sell more than needed).

10. The underwriter has an **ERC-8004** identity on Hedera's EVM. Buyers' agents rate it in the Reputation Registry, from their own accounts, only on outcomes anyone can check. Each feedback file cites the x402 premium payment, the HCS entry and the transaction.
    - After a rescue, the borrower posts the measured net saving: penalty avoided, minus rescue cost, minus premium.
    - After a claim, the buyer posts "claim-paid".
    - The registry rejects the agent rating itself.

The model never writes code in a money path. Every product, however new, is an instance of the same reviewed contracts.

## Where decisions are made

| Decision | Made by | Bound by |
|---|---|---|
| Which recipe fits the words; whether the buyer can influence the outcome | Model (`src/underwriter/prompts.ts`, intake) | Code checks the recipe against the schema and the seven checks (`src/engine/checks.ts`) |
| Price floor | Code (`src/engine/backtest.ts`, `src/engine/pricing.ts`) | |
| Loading and its reason | Model (loading) | Clamped to 1.2–3.0×, ≥1.5× for new recipes (`src/engine/pricing.ts`) |
| Cover size | Code (`src/engine/capacity.ts`) | On-chain recipe cap (`CoverFactory.recipeCap`) |
| Counter-offer on a refusal | Model (counter) | Only recipes that pass the checks today; only thresholds not yet crossed |
| Rescue size and route | Keeper code (`src/keeper/fork.ts`, `planRescue`) from Uniswap quotes | `RescueRight`: ≥80% LTV to act, 68–76% after, fee ≤0.5%, each sale within 3% of the oracle |
| Payout | Contract (`CoverPolicy`) | Feed id, window, minimum samples, average, cap, term |

## Code map

| Path | What |
|---|---|
| `contracts/src/CoverPolicy.sol` | The reviewed policy template (EIP-1167 clones). Pyth-verified averages or a named attester; fixed, linear or reported payout; capped; pays once. |
| `contracts/src/CoverFactory.sol` | Clones the template per policy and enforces each recipe's capacity on-chain. |
| `contracts/src/RescueRight.sol` | The narrow rescue contract a Morpho borrower authorizes. **Uniswap:** `deleverage` and `Sale[]` split the sale across pools and bound the price. |
| `contracts/src/vendor/` | `LiquidatorBase`, `MorphoLiquidator` from lw-platform (Uniswap v3/v4 hops), credited |
| `contracts/src/erc8004/` | ERC-8004 Identity and Reputation registries, written from the draft spec |
| `contracts/test/` | 49 tests. Unit tests: `RescueRight.t.sol` (12, two of them fuzz), `CoverPolicy.t.sol` (17), `ERC8004.t.sol` (11), `ForkReplay.t.sol` (the real loan on a Base fork). Fuzz and invariant tests on the money paths: `CoverInvariants.t.sol` (pays at most once, never above cover, reserve conserved, never above recipe or family caps) and `ERC8004Invariants.t.sol` (no self-feedback under any approvals or transfers). |
| `src/identity/erc8004.ts` | Registration file, registry deploy, buyer feedback, reputation reads |
| `src/underwriter/pipeline.ts` | One request from words to decision |
| `src/engine/` | Recipe schema and reviewed recipes, checks, backtest, pricing, capacity |
| `src/data/sources.ts` | Binance, ECB (Frankfurter), Deribit DVOL, Morpho API, DefiLlama |
| `src/underwriter/bind.ts` | HTS mint, `CoverFactory.write`, HCS log |
| `src/x402/index.ts` | x402 gate (verify → bind → settle) and the buyers' paying fetch, with the official `@x402/hedera` scheme |
| `src/keeper/` | Base fork, real Chainlink rounds of 2026-12-03, rescue planning on Uniswap QuoterV2, depeg claim replay |
| `src/server/main.ts`, `src/console/index.html` | API and the live console (SSE) |
| `src/demo/` | Buyer agents and their requests |

## Uniswap: where it is used

Every rescue sells the borrower's cbBTC for USDC on **Uniswap v3** on Base, through SwapRouter02 `0x2626664c2603336E57B271c5C0b26F421741e481`. It is sized with QuoterV2 `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` and split across the 0.05% and 0.3% cbBTC/USDC pools. On the fork the pools and their liquidity are the real mainnet ones.

| Step | File and line |
|---|---|
| The rescue entry point: repays debt with the proceeds of `Sale[]` | [`contracts/src/RescueRight.sol#L150`](contracts/src/RescueRight.sol#L150) |
| Each sale slice is sold through the swap path | [`contracts/src/RescueRight.sol#L201`](contracts/src/RescueRight.sol#L201) |
| The price bound on the combined Uniswap output (≤3% under the oracle, else `SoldTooCheap`) | [`contracts/src/RescueRight.sol#L205`](contracts/src/RescueRight.sol#L205), [`#L209`](contracts/src/RescueRight.sol#L209) |
| Hop dispatch: v3 through the router, v4 through the PoolManager | [`contracts/src/vendor/LiquidatorBase.sol#L199`](contracts/src/vendor/LiquidatorBase.sol#L199) |
| The Uniswap v3 call: `ISwapRouter02.exactInputSingle` | [`contracts/src/vendor/LiquidatorBase.sol#L233`](contracts/src/vendor/LiquidatorBase.sol#L233), sent at [`#L250`](contracts/src/vendor/LiquidatorBase.sol#L250) |
| The Uniswap v4 path (`unlock`, `swap`, `settle`, `take`): present in the vendored base, not used by the demo | [`contracts/src/vendor/LiquidatorBase.sol#L256`](contracts/src/vendor/LiquidatorBase.sol#L256) |
| The router and PoolManager addresses wired into the rescue contract | [`src/keeper/fork.ts#L106`](src/keeper/fork.ts#L106) |
| The pool split (60% at 0.05%, 40% at 0.3%) | [`src/keeper/fork.ts#L169`](src/keeper/fork.ts#L169) |
| Quotes: `QuoterV2.quoteExactInputSingle` per pool | [`src/keeper/fork.ts#L177`](src/keeper/fork.ts#L177) |
| Sizing from quotes: repay amount and sale size, iterated on the quoted loss | [`src/keeper/fork.ts#L192`](src/keeper/fork.ts#L192) |
| The sales handed to the contract (venue UniV3, fee tier per slice) | [`src/keeper/fork.ts#L217`](src/keeper/fork.ts#L217), [`#L220`](src/keeper/fork.ts#L220) |
| Fork test: the same two-pool rescue in Foundry | [`contracts/test/ForkReplay.t.sol#L86`](contracts/test/ForkReplay.t.sol#L86), [`#L92`](contracts/test/ForkReplay.t.sol#L92) |

Feedback from building this is in [`FEEDBACK.md`](FEEDBACK.md).

## Run it locally

Needs Node 22, Foundry, Docker, and the `claude` CLI logged in (or `ANTHROPIC_API_KEY_UNDERWRITER`).

```sh
npm install
echo 'BASE_RPC_URL=<archive RPC for Base>' >> .env
npm run demo          # Hedera local node, setup if needed, contracts, server; then open http://localhost:4402
```

`npm run demo` does each step only when it is needed:
- it starts the Hedera local node (relay :7546, mirror :5551, explorer :8090), or reuses a running one;
- it runs setup (topic, policy NFT, factory, MockPyth, seed caps, buyer accounts) when the node lacks the deployment;
- it builds the contracts if they are missing;
- it starts the server.

Ctrl-C stops the server and the node. Add `-- --keep` to leave the node running; `npm run demo:down` stops it.

Two machine quirks are handled for you:
- The node's package is copied to the system temp folder, because Docker Desktop on macOS cannot mount folders under `~/Documents`.
- If another Docker network already uses `172.27.0.0/16`, the node moves to `10.77.0.0/16`.

The console has four buttons: the loan request, the crash replay, the board of ten requests, and the depeg claim. `npm run ask -- <buyer>` underwrites one request in the terminal. `npm run replay` runs the loan rescue alone.

### Settings (`.env`, never committed)

| Variable | Meaning |
|---|---|
| `NETWORK` | `local` (default) or `testnet` |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | Testnet operator (ECDSA); not needed on the local node |
| `BASE_RPC_URL` | Base archive RPC for the fork and the fork test |
| `MODEL_BACKEND`, `MODEL` | `cli` (default, the `claude` CLI) or `api`; default model `claude-opus-5-5` |
| `ANTHROPIC_API_KEY_UNDERWRITER` | Switches the backend to the API |
| `MONEY_SCALE` | Play-money scale from USD cover to HBAR reserved (default 0.0001) |

## Real vs simulated

| Real | Simulated or local |
|---|---|
| Model decisions and reasons; all market data and history, with receipts | Hedera runs on a local node (testnet behind `NETWORK=testnet`, with Blocky402 as facilitator) |
| x402 with the official client and facilitator; HCS, HTS, contracts, payouts | Base runs on an anvil fork of mainnet. The loan, Morpho, the Uniswap pools and the Chainlink rounds are all real. |
| The rescue on real Uniswap liquidity (on the fork) | Pyth readings come from MockPyth, because Hermes needs an API key. The depeg claim replays 2023-03-11 prices. |
| | Buyers are our agents. Money is scaled ($1 of cover reserves $0.0001 of HBAR). |

## Agent identity and reputation (ERC-8004)

Setup deploys the two registries on Hedera's EVM and registers the underwriter as agent #1:
- The owner is the agent's own account.
- The registration file is stored on-chain as a `data:` URI.
- The registration file lists the console, the quote endpoint (`/api/quote`) and the HCS decision log, and declares `x402Support` and `supportedTrust: ["reputation"]`.
- The server returns the same file at `/.well-known/agent-registration.json`.

Feedback is given only on outcomes the chain can confirm:

| When | Who | tag1 / tag2 | value | The feedback file cites |
|---|---|---|---|---|
| The loan has passed 12:55:28, its real liquidation time, still healthy | the borrower's agent | `net-saving-usd` / `morpho-loan-rescue` | $33,234 penalty − measured rescue cost − premium (**$19,094** in the last run) | x402 premium tx, rescue tx (fork), HCS `rescued` entry |
| The depeg policy has paid | the DAO's agent | `claim-paid` / `USDC/USD` | 100 | x402 premium tx, payout tx, HCS `settled` entry |

The console header reads both values back from the registry with `getSummary`.

Built from the ERC-8004 draft text, not the authors' reference contracts. The spec leaves some choices open, and these are this project's:
- agent ids start at 1;
- the EIP-712 type for `agentWallet` is this project's own;
- the identity registry is set in the constructor, not through `initialize`;
- `getSummary` returns the mean at 18 decimals.

Not built: `readAllFeedback`, the Validation Registry, and an HCS-14 universal agent id.

## The reserve swap on SaucerSwap (Hedera DeFi action)

The agent decides how much of its free HBAR reserve to hold in USDC and swaps it on SaucerSwap V2 (`src/hedera/reserve-swap.ts`).
- The model proposes the share and gives its reason.
- Code caps the share at 50%. It also caps the size at what the live quote fills within 2% of the pool's price.
- Code sets the minimum output at 0.5% under the quote.
- The swap goes through `multicall(exactInput, refundETH)` on the V2 router, with HBAR as value, and is logged on HCS.

`npm run saucer:check` is a read-only pre-flight on testnet (mirror node and `eth_call` only). It writes `deployments/saucerswap-testnet.json`.

Pools found on 2026-12-03:

| Pool | Holds | Quotes |
|---|---|---|
| WHBAR/USDC (token 0.0.5449), 0.3% | 7,905 WHBAR and 29,120 USDC | 100 HBAR → 230.86 USDC (1.45% impact); 1,000 HBAR → 2,098 USDC (10.4%) |
| WHBAR/SAUCE, 0.3% | | |

- Circle's testnet USDC (0.0.429274) has no V2 pool with WHBAR.
- Two other recent "USDC" tokens have empty pools. Tokens are pinned by id, never chosen by name.

`npm run reserve:swap` is a dry run: quotes, the model's decision and the calldata. Adding `--execute` with `NETWORK=testnet` sends the swap. That path has not run yet, because it needs the testnet agent account.

## Not built yet

- The reserve swap has not executed: it waits on a testnet account.
- No x402 purchases of third-party data. All sources are free.
- No history for `evm-event` (pause, governance) and `public-feed` triggers. They are refused at "data to price it". Chainlink staleness (`oracle-stale`) is built, backtested on every round of the feed since 2024.
- No Base Sepolia deployment; the fork shows the real case.
- Uniswap v4 hops are present but not exercised (v3 qualifies for the prize).

## Credits and AI use

- `contracts/src/vendor/`: from Raouf's lw-platform, see `contracts/src/vendor/README.md`.
- Minimal Pyth interface: Apache-2.0.
- See `AI_USAGE.md` for how each file was made, and `FEEDBACK.md` for Uniswap developer feedback.
