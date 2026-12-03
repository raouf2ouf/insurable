# Underwriter agent: design

Status: 2026-12-03 night. Phase 2 build. Scope changed from two fixed lines to recipes (Raouf confirmed, 2026-12-03). This file describes what is built, what is measured, and what is still missing.

## The sentence

**"Tell the agent what you are afraid of losing: it researches the risk, then writes cover with a trigger, a price and a limit, or refuses and says which check failed."**

## What changed on 2026-12-03

The first design wrote two fixed lines (Morpho loan cover, USDC depeg). Raouf asked for an agent that "underwrites and covers lots of things, not only the two lines". The breadth now comes from **recipes**:

- Every product is composed from the same primitives: trigger source, condition, payout, cap, term, exclusions.
- The model fills a recipe from the buyer's words. Code validates it, runs the checks, backtests it on the feed's own history, prices the floor and sizes capacity.
- On-chain there is **one reviewed policy template**. A factory clones it per policy with parameters. The model never writes code in a money path.
- A recipe nobody has written before starts at **$2,500 capacity per policy**. Capacity doubles with each clean settlement logged on HCS, up to $100,000.
- The loan with its rescue right stays the deep showcase.

## Primitives

| Primitive | Options |
|---|---|
| Trigger source | `price`: Pyth feed (USDC, BTC, ETH, HBAR, SOL, EUR, GBP) · `loan-ltv`: a Morpho Blue position · `oracle-stale`: a Chainlink feed on Base going silent · `protocol-metric`: Morpho market utilization, DefiLlama pool APY or TVL · `evm-event`: a contract event · `public-feed`: an off-chain number |
| Condition | above / below a threshold; spot, average over a window, or sustained for a window |
| Payout | fixed, linear (notional × distance from a reference), reported loss; always capped |
| Cap and term | cover in USD, term in days, scaled to a play-money HBAR reserve on screen |
| Exclusions | written per recipe, e.g. "void if the borrower adds debt or withdraws collateral" |

Reviewed recipes with their seed capacity: stablecoin depeg, average, linear ($100k); BTC/ETH crash, spot, fixed ($50k); Morpho loan gap paying the liquidation penalty ($50k). Everything else counts as composed and starts at $2,500.

## One request, step by step (as built)

| Step | What happens | Who decides |
|---|---|---|
| 1. Ask | A buyer agent posts its request in words to `POST /api/quote`. Asking is free. | |
| 2. Intake | The model maps the words to a recipe, or to "no recipe fits", and states whether the buyer can influence the outcome. | Model (Claude Opus 5.5, structured output) |
| 3. Checks | 1. Measurable trigger. 2. Buyer does not control it. 3. Loss can be valued. 4. Independent reading: the buyer and the agent are never the only judge of a payout. 5. Not already triggered at today's price. 6. Data to price it: at least 1–3 years of history. 7. Capacity. A failure refuses at once and names the failed check. | Code; checks 2 and 3 take the model's reason, code enforces the rule |
| 4. Research | Free sources with a receipt per fetch: Binance candles (BTC hourly since 2018; the USDC/USDT 2023 depeg is in them), ECB FX (Frankfurter), Deribit DVOL, the Morpho API, DefiLlama yields, and the loan read on-chain. | Code |
| 5. Backtest | Overlapping windows of the term length over the whole history: how many would have paid, and how much. Price-level triggers are tested relative to today's spot, so a past regime does not price today's risk. | Code |
| 6. Price | Floor = max(historical expected loss, volatility-model barrier probability × severity, 0.25%). Loading 1.2–3.0× is chosen by the model with a written reason. Code clamps it, with a minimum of 1.5× for composed recipes. | Floor: code. Loading: model, bounded by code |
| 7. Capacity | Cover is capped by free reserve, by 40% of the reserve per trigger family, and by the recipe's cap. The cover is cut to the cap and the quote says so. | Code |
| 8. Refuse well | On a refusal the model writes a reply and one alternative, chosen only from the recipes that pass the checks today and from thresholds not already crossed. | Model, grounded by code |
| 9. Pay | The buyer pays the premium over **x402** (HBAR, exact scheme). The server verifies the payment, binds the policy, and only then settles: a failed bind never charges the buyer. | Code |
| 10. Bind | An HTS NFT is minted per policy and sent to the buyer. `CoverFactory.write` clones the template, holding the full cap, and the recipe cap is checked on-chain. For the loan, the borrower authorizes `RescueRight` in Morpho. | Code |
| 11. Log | Every quote, refusal, bind, premium, rescue and settlement is an HCS message on one topic. | Code |
| 12. Settle | Price policies: anyone submits signed Pyth updates; the contract checks the feed, the window, the minimum number of samples and the average, then pays the buyer and returns the rest to the agent. Other kinds: a named attester reports the reading. Loan: the keeper (no model) calls `RescueRight` at 80% LTV. | Contracts and keeper, no model |

## On-chain pieces

- **`CoverPolicy`** is the reviewed template. It is cloned with EIP-1167. Each policy holds its whole cap in HBAR, so a claim never waits on the reserve. It pays once, then closes.
- **`CoverFactory`** holds the template. It sets each recipe's cap (`setRecipeCap`, emitting a reason), writes policies, and rejects any policy over its recipe's cap (`OverCapacity`).
- **`RescueRight`** is the narrow rescue contract a borrower authorizes in Morpho Blue. It acts only at ≥80% LTV and must end between 68% and 76% (aiming for 70%), so it can never sell more than the band needs. The fee is ≤0.5% of the debt repaid. Each sale must land within 3% of the oracle price, and sales are split across Uniswap v3 pools. Leftover collateral goes back to the borrower.
- Tests: `RescueRight` 10, `CoverPolicy`/`CoverFactory` 13, plus the mainnet-fork replay test. All pass.

## The demo

1. **Showcase: the real loan of 2026-12-03.** The borrower `0x72E5…6139` (cbBTC/USDC, LLTV 86%) crossed 80% LTV at 09:39:50 UTC. Morpho liquidated it at 12:55:28 UTC for a $33,234 penalty.
   - On screen, the borrower's agent asks for cover. The agent reads the loan on-chain at block 65,502,077 and prices the gap (BTC falling 7% inside one hour). It quotes **$33,266 of cover for about $2,000 (6%)**. The buyer pays over x402 and the policy NFT, the template policy and the HCS entries appear.
   - Then the 213 real Chainlink rounds replay on a Base mainnet fork. At 09:39:48 the keeper sells 7.20 cbBTC over two Uniswap v3 pools and takes LTV from 81.16% to 70.00%.
   - **The borrower's measured all-in cost is $12,138** (the agent's 1,882 USDC fee plus pool fees and price impact), against the $33,234 penalty. At 12:55 the loan sits at 74.29%, and an outside liquidator gets "position is healthy".
2. **The board: 10 requests at once.**
   - Written:
     - DAO USDC depeg: $100k, cut to the recipe cap.
     - EUR/USD payroll, composed, $2,500.
     - Morpho utilization stuck at 100% for 6h, composed, $2,500.
     - Lido stETH APY under 2%, composed, $2,500.
     - ETH under $1,300 in 14 days: quoted at 27.5–28.6% across runs, and the buyer walks away.
     - Chainlink BTC/USD on Base silent for more than 45 minutes in 30 days, composed. The backtest covers every one of the feed's 255,430 rounds since 2024-04: 2 real stalls (77 and 47.5 minutes) put 60 of 931 windows over the threshold. Quoted $2,500 for about $300 (12–13%), and the buyer walks away on price.
   - Refused, with the check named, and a counter-offer whose amount code clamps to what that family can take today:
     - startup failing;
     - hot wallet hack;
     - a token launched last month (no history);
     - rainfall from the co-op's own gauge (the buyer would be the only judge).
3. **Depeg claim.** The USDC hourly closes of 2023-03-11 (the SVB weekend) are replayed into the price feed, inside the term. The policy verifies 5 readings, averages them at 0.9254 (below 0.97), pays the buyer, and logs "settled". This is a clean settlement, so the depeg recipe's track record grows by 1.

## Real vs simulated (now)

| Real | Simulated or local |
|---|---|
| Model decisions and their written reasons | Hedera: a **local node** (hiero local-node) until a testnet operator account exists. The code switches with `NETWORK=testnet`. |
| All market data and histories, with receipts | Base: an **anvil fork of Base mainnet** at block 65,502,075, where the real loan, real Morpho, real Uniswap pools and real Chainlink rounds are replayed |
| x402 payments with the official `@x402/hedera` client and facilitator (in-process on local; Blocky402 on testnet) | Buyers are our own agents |
| HCS log, HTS policy NFTs, template policies, payouts, the ERC-8004 identity and buyer feedback (on the local node) | Pyth readings: Hermes now needs an API key, so a MockPyth with Pyth's interface signs the readings locally. The depeg claim replays 2023 prices. |
| The rescue: real contracts and liquidity on the fork | Money is scaled: $1 of cover reserves $0.0001 of HBAR (labelled on screen) |

## Not built yet

- **Pause and governance events, and off-chain feeds, have no history fetcher.** `evm-event` and `public-feed` recipes are parsed and checked, then refused at "data to price it". These events are too rare to price honestly. Stale oracles are built (`oracle-stale`), and liquidation is covered through `loan-ltv`.
- **The Hedera DeFi action is prepared, not executed.** In `src/hedera/reserve-swap.ts` the model proposes the share of the free reserve to hold in USDC, and code caps it by live price impact. The swap is SaucerSwap V2 WHBAR/USDC (token 0.0.5449, 0.3%, pool 0.0.9283328: 7,905 WHBAR and 29,120 USDC on 2026-12-03). A read-only dry run on testnet quotes 176 HBAR → 403 USDC. Executing needs the testnet operator.
- **Buying research over x402 from third-party sellers** is not built. Every source used is free.
- **Base Sepolia deployment** of `RescueRight` with a test market is not built. The fork shows the real loan instead.
- **Uniswap v4.** The rescue routes through the two Uniswap v3 cbBTC/USDC pools on Base (fees 0.05% and 0.3%). v4 pools were not evaluated. The vendored `LiquidatorBase` supports v4 hops, but they are not exercised.
- **ERC-8004 beyond identity and reputation.** The Validation Registry, `readAllFeedback` and an HCS-14 universal agent id are not built. The registries follow the draft spec text; they are not the authors' reference contracts.

## What I need from Raouf

| Need | Recommendation |
|---|---|
| Hedera testnet operator (ECDSA) in `underwriter/.env` | Yes. `src/hedera/setup.ts` then creates the agent, keeper, buyers, topic, NFT and contracts on testnet. |
| Pyth: a Hermes/Benchmarks API key (free trial in Pyth Terminal) | Yes, if testnet claims should verify real Pyth signatures. Without it, local MockPyth stays. |
| Base Sepolia funds | Only if the rescue should also run on a public explorer. The fork already shows the real case. |
| Public repo timing | Before 2026-12-06 18:00 CET. Nothing is pushed until you say. |
| Anthropic API key with a cap | Optional. The `claude` CLI backend works today. |

## Ranked risks

1. **Hedera prize fit.** The model-decided SaucerSwap swap is built and dry-run against live testnet quotes, but has not executed.
   - The testnet WHBAR/USDC pool is shallow: about 180 HBAR fills within 2%.
   - Its price (2.34 USDC per HBAR) has nothing to do with the real one.
   - The execute path (native HBAR as value, gas, USDC association) is unproven until the operator key lands.
   - Until then, the "DeFi action on Hedera" rests on premium deposits and payouts.
2. **Everything runs locally today.** There are no HashScan or Basescan links until testnet. Judges see local explorer links.
3. **Composed products are priced on short histories** (Morpho utilization: the last 2 years; stETH APY: DefiLlama daily since the pool was listed). The 1.5× minimum loading and the $2,500 cap are the answer, and the quote says so.
4. **Model variance.** The loading varies by ±0.2× between runs on the same request. The floor does not.
5. **The rescue holds a strong permission** (Morpho authorization is all-or-nothing). The contract is narrow, tested and unaudited, and the README says so.
6. **Prior art:** Creance and Skjol sell cover on Hedera with x402, and five liquidation-cover repos exist. Our difference is one agent across risk classes that refuses with reasons and rescues before it pays.

## Reused, credited

- From Raouf's `lw-platform`: `LiquidatorBase` and `MorphoLiquidator` (Uniswap v3/v4 hops, settlement), vendored with their origin in `contracts/src/vendor/`.
- A minimal Pyth interface (Apache-2.0).
- The Cork qualitative-risk method, as a method only. Nothing calls or writes to Cork systems.
