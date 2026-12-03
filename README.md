# Underwriter

**Tell the agent what you are afraid of losing. It researches the risk, then writes cover with a trigger, a price and a limit, or refuses and says which check failed.**

Built for ETHGlobal Agentic Markets (2026-12). Hedera carries the money and the decisions: x402 premiums, HTS policy NFTs, template policies, and an HCS decision log. The showcase is a real Morpho Blue loan on Base that was liquidated on 2026-12-03 for a $33,234 penalty. Replayed on a mainnet fork with this agent's rescue right, the borrower keeps the loan for a measured all-in cost of $12,138.

> Status: runs end to end on a local Hedera node and a Base mainnet fork. Testnet deployment waits on accounts (see "Not built yet"). Unaudited. Do not use with real money.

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
   - For loans, a keeper calls `RescueRight` at 80% LTV. It sells part of the collateral on Uniswap, repays debt, and must end at or below 76% LTV.

The model never writes code in a money path. Every product, however new, is an instance of the same reviewed contracts.

## Where decisions are made

| Decision | Made by | Bound by |
|---|---|---|
| Which recipe fits the words; whether the buyer can influence the outcome | Model (`src/underwriter/prompts.ts`, intake) | Code checks the recipe against the schema and the seven checks (`src/engine/checks.ts`) |
| Price floor | Code (`src/engine/backtest.ts`, `src/engine/pricing.ts`) | |
| Loading and its reason | Model (loading) | Clamped to 1.2–3.0×, ≥1.5× for new recipes (`src/engine/pricing.ts`) |
| Cover size | Code (`src/engine/capacity.ts`) | On-chain recipe cap (`CoverFactory.recipeCap`) |
| Counter-offer on a refusal | Model (counter) | Only recipes that pass the checks today; only thresholds not yet crossed |
| Rescue size and route | Keeper code (`src/keeper/fork.ts`, `planRescue`) from Uniswap quotes | `RescueRight`: ≥80% LTV to act, ≤76% after, fee ≤0.5%, each sale within 3% of the oracle |
| Payout | Contract (`CoverPolicy`) | Feed id, window, minimum samples, average, cap, term |

## Code map

| Path | What |
|---|---|
| `contracts/src/CoverPolicy.sol` | The reviewed policy template (EIP-1167 clones). Pyth-verified averages or a named attester; fixed, linear or reported payout; capped; pays once. |
| `contracts/src/CoverFactory.sol` | Clones the template per policy and enforces each recipe's capacity on-chain. |
| `contracts/src/RescueRight.sol` | The narrow rescue contract a Morpho borrower authorizes. **Uniswap:** `deleverage` and `Sale[]` split the sale across pools and bound the price. |
| `contracts/src/vendor/` | `LiquidatorBase`, `MorphoLiquidator` from lw-platform (Uniswap v3/v4 hops), credited |
| `contracts/test/` | `RescueRight.t.sol` (10), `CoverPolicy.t.sol` (13), `ForkReplay.t.sol` (the real loan on a Base fork) |
| `src/underwriter/pipeline.ts` | One request from words to decision |
| `src/engine/` | Recipe schema and reviewed recipes, checks, backtest, pricing, capacity |
| `src/data/sources.ts` | Binance, ECB (Frankfurter), Deribit DVOL, Morpho API, DefiLlama |
| `src/underwriter/bind.ts` | HTS mint, `CoverFactory.write`, HCS log |
| `src/x402/index.ts` | x402 gate (verify → bind → settle) and the buyers' paying fetch, with the official `@x402/hedera` scheme |
| `src/keeper/` | Base fork, real Chainlink rounds of 2026-12-03, rescue planning on Uniswap QuoterV2, depeg claim replay |
| `src/server/main.ts`, `src/console/index.html` | API and the live console (SSE) |
| `src/demo/` | Buyer agents and their requests |

## Run it locally

Needs Node 22, Foundry, Docker, and the `claude` CLI logged in (or `ANTHROPIC_API_KEY_UNDERWRITER`).

```sh
npm install
npm run build:contracts
npx @hashgraph/hedera-local start -d      # Hedera local node: relay :7546, mirror :5551, explorer :8090
npm run setup                             # topic, policy NFT, factory, MockPyth, seed caps, buyer accounts
BASE_RPC_URL=<archive RPC for Base> npm run server
open http://localhost:4402
```

The console has four buttons: the loan request, the crash replay, the board of nine requests, and the depeg claim. `npm run ask -- <buyer>` underwrites one request in the terminal. `npm run replay` runs the loan rescue alone.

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

## Not built yet

- No SaucerSwap reserve swap, the planned Hedera DeFi action. It needs testnet.
- No x402 purchases of third-party data. All sources are free.
- No history for `evm-event` and `public-feed` triggers. They are refused at "data to price it".
- No Base Sepolia deployment.
- Uniswap v4 hops are not exercised.

## Credits and AI use

- `contracts/src/vendor/`: from Raouf's lw-platform, see `contracts/src/vendor/README.md`.
- Minimal Pyth interface: Apache-2.0.
- See `AI_USAGE.md` for how each file was made, and `FEEDBACK.md` for Uniswap developer feedback.
