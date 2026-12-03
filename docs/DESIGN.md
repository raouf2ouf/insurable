# Underwriter agent: design (for approval)

Status: proposal, 2026-12-03, not approved. No product code exists yet.

## The sentence

**"Tell the agent what you are afraid of losing: it researches the risk, then either sells you cover with a clear trigger and a price, or refuses and tells you why."**

## What it is, plainly

One AI underwriter with a reserve on Hedera. Any request in words goes through the same five checks: is there a measurable trigger, does the buyer control it, is there data to price it, is there capacity, is the price worth paying. It writes two lines today, both with a formula floor; everything else is refused with a reason and, where possible, a counter-offer it can write.

- **Line 1, loan cover with a rescue right (Morpho Blue).** Before the loan is liquidated, the agent's rescue contract sells part of the collateral and repays debt (fee 0.5% of the repaid amount, instead of a 4.4% penalty). If the price gaps past the rescue, the agent pays the penalty.
- **Line 2, stablecoin depeg cover on Hedera (USDC, HTS token 0.0.456858 on mainnet).** Pays `notional x (1 - 1h average price)` if the Pyth USDC/USD price averages under 0.97 for one hour. Pays in HBAR from a separate reserve, so the claim is never paid in the asset that just failed.
- **Changed from the brief: USDC instead of HBARX.** HBARX trades thinly on SaucerSwap, so a market-price trigger can be pushed by one trader. Stader also wound down BNBx (deposits closed 2026-01-29) and MaticX (redeem by 2026-08-03). HBARX becomes a good *loaded or refused* request, not the headline line.

## One request, step by step

| Step | What happens | Where it lives |
|---|---|---|
| 1. Input | A buyer agent sends text plus its addresses to `POST /quote` (x402 endpoint, free to ask). | Off-chain service |
| 2. Classify | The model maps the text to a line (loan, depeg) or to "no line". It checks four things: the trigger can be measured, the buyer does not control it, a data source exists, and the loss can be valued. Any check fails: refuse at once. | Model (Claude Opus 5.5) |
| 3. Research | Bought over x402 on **Hedera testnet via Blocky402**: Supra HBAR/USD reading from `hbar.getqueryflow.xyz` (0.05 HBAR, third party; values the HBAR reserve) and a wallet-risk scan from `meteredsignal.vercel.app` (0.0025 HBAR, third party; the borrower's liquidation history). Free, no payment: Deribit DVOL (implied volatility), Binance candles since 2018 (history floor), Raouf's `liquid.ifys.fun/api/v1` (penalties per market), Pyth Hermes (USDC price history), Hedera mirror node (HTS token keys and supply), Base Sepolia RPC (the position). If a third-party seller is down, our own mock seller on testnet takes its place, marked as ours in the log. | Hedera testnet (payments), public APIs |
| 4. Structure | Code builds the terms per line: trigger, start (10 blocks after binding), term (7 or 30 days), payout formula, limit, exclusions (line 1: any `borrow` or `withdrawCollateral` by the insured voids the policy; liquidator funded by the insured voids the claim). | Off-chain, deterministic |
| 5. Price | **Floor (code):** line 1 = max(barrier-hit probability from DVOL, historical hit rate since 2018) x chance the gap beats the rescue x penalty; line 2 = historical depeg frequency for the asset class x expected loss given depeg. **Loading (model):** 1.2x to 3.0x, enforced by code, with one written reason per risk (governance, contract and custody, counterparty, oracle, liquidity, track record: the six Cork qualitative dimensions, reused as a method). Line 2 also reads the HTS keys: USDC on Hedera has admin, freeze and supply keys set (no wipe, KYC or pause key; mirror node, read 2026-12-03), which is counterparty risk the model must name. | Off-chain: engine (floor) + model (loading) |
| 6. Decide | Code checks capacity: the book's claims in a 1-in-50 move must stay under the reserve, and one collateral asset may not exceed 40% of the book. Then the model accepts, refuses, or offers smaller cover or different terms. Quotes expire after 60 s. | Off-chain; code guardrails + model |
| 7. Bind | The buyer pays the premium over x402 (Blocky402, testnet USDC 0.0.429274). The agent mints the policy as one HTS NFT whose metadata points to the terms message on HCS. Line 1: the borrower authorizes the rescue contract on Base Sepolia. | Hedera testnet + Base Sepolia |
| 8. Log | Every request, research receipt (x402 transaction id), quote, refusal, binding, rescue and claim is one HCS message, with inputs and reasons. | Hedera testnet HCS topic |
| 9. Execute | Deterministic keeper, no model. Line 1: watches the oracle; at 80% LTV it calls the rescue contract, which repays debt through a Uniswap v4 swap down to 70% LTV. If an outside liquidation lands first, it reads the `Liquidate` event and pays the penalty on Hedera. Line 2: watches Pyth; on trigger it pays HBAR from the depeg reserve. | Base Sepolia (rescue), Hedera testnet (payout) |
| 10. Reserve | The model decides how the reserve is split: the loan book holds USDC, the depeg book holds HBAR sized to its 1-in-50 claims plus a 1-in-50 HBAR drop. It executes the split as a swap on **SaucerSwap V2 testnet** (router 0.0.1414040). This is the DeFi action on Hedera that the prize requires. | Hedera testnet |

**Where the money and decisions live: Hedera. Where the loans live: Base Sepolia.** No lending market is live on Hedera (Bonzo paused since 2026-07-11), so loans cannot be there.

**Line 1 chain setup.** Official Morpho Blue on Base Sepolia (`0xBBBB…FFCb`, code checked with `cast code`). A new market of our test tokens tBTC/tUSDC with LLTV 86% and our own oracle, into which we push the real BTC price path of 2026-12-03. The official Uniswap v4 PoolManager on Base Sepolia (`0x05E7…3408`), with a pool we seed. On top of that, one realism check on an anvil fork of Base mainnet: the real borrower who lost $33,234 at 12:15 UTC on 2026-12-03 (tx `0x43ee…ad53`), replayed with our rescue. Fork output appears in the terminal, not on an explorer.

## The three demo requests

1. **"I have 1 BTC on Morpho on Base, borrowed 36,000 USDC. Cover me for a week."** The screen shows two x402 purchases with HashScan links, then the quote card: floor, loading with reasons, capacity left, price. The buyer pays and the policy NFT and HCS message appear. Then the crash replay: the oracle follows the 2026-12-03 BTC path, the rescue transaction runs on Base Sepolia (Basescan link, Uniswap v4 swap), and the borrower keeps the loan. A second, already-bound loan B gets a forced 9% gap: our outside liquidator takes it (Raouf's `MorphoLiquidator`, playing the outsider), and the agent pays the penalty on Hedera.
2. **"Cover my 5,000 USDC treasury on Hedera against a depeg for 30 days."** The agent reads the HTS keys from the mirror node and the USDC peg history, quotes with loading reasons, binds, then decides the reserve split and swaps on SaucerSwap (HashScan link). The payout path runs on a *replay* of the March 2023 USDC price path, labelled simulated, and pays HBAR.
3. **"Cover my startup failing."** Refused in seconds, and the reason goes to HCS. There is no measurable trigger, the buyer controls the outcome, and no data source prices it. The counter-offer: "I can cover your treasury against a stablecoin depeg." This shows the refusal rule on the request a stranger would try first.

On screen: one local web console showing the request, research receipts, the quote card and the decision. A side panel streams the HCS log from the mirror node. Explorer tabs: HashScan (testnet) and Basescan (Base Sepolia).

## Real vs simulated

| Real | Simulated |
|---|---|
| Hedera testnet: x402 payments (Blocky402), HCS log, HTS policy NFTs, SaucerSwap testnet swap, claim payouts | Buyers: our own 3 buyer agents (allowed for Smartest DeFi, not for Most Profitable) |
| Third-party x402 data sellers on testnet (if up) | Testnet money; tBTC/tUSDC test tokens; our Morpho market and oracle; our Uniswap v4 pool liquidity |
| Official Morpho Blue and Uniswap v4 contracts on Base Sepolia | The price path: the real 2026-12-03 BTC path, pushed by us into our oracle |
| Market data: DVOL, Binance history, liquid.ifys.fun penalties, Pyth prices, mirror node | The depeg payout: a replay of March 2023; the outside liquidator is ours |
| Model decisions and their reasons | The anvil mainnet fork replay (real state, local chain, not on an explorer) |

## Sponsors

| Prize | Qualification (verbatim) | How it is met |
|---|---|---|
| **Hedera, Smartest DeFi Agent ($7k)** | "An AI agent that decides on and executes at least one DeFi action on Hedera testnet or mainnet, such as a trade, order, deposit, repayment or vote." Plus a public repo whose README covers setup, architecture and decisions, and a video of 5 minutes or less. | The model decides the reserve split and the agent swaps on SaucerSwap testnet. It also takes premium deposits and pays claims. Bonus points we earn: live data, code guardrails (loading bounds, capacity, quote expiry, payout caps), an HCS decision log, multi-agent (buyers, underwriter, keeper), and paying for its own data via x402. HCS-14 identity is optional. |
| **Uniswap, Build with Uniswap ($3k)** | "A public GitHub repository with open-source code, a FEEDBACK.md file, and a completed submission to the Uniswap Developer Feedback Form … that includes the link to your FEEDBACK.md file." The README must point to the contracts and lines of code. | Every rescue is a Uniswap v4 swap through the official PoolManager on Base Sepolia. FEEDBACK.md is in the repo; Raouf submits the form. |
| Not targeted | Most Profitable (own buyers don't count), ENS (cosmetic here, and it needs a live demo URL), Tachi (no fit), Built on Hedera (continuity only). | That uses 2 of the 3 partner slots. |

## What I need from Raouf

| Need | My recommendation |
|---|---|
| A Hedera testnet operator account (ECDSA) from portal.hedera.com, key in `underwriter/.env` (never committed) | Yes. I create the agent, reserve and 3 buyer accounts from it by script. Testnet HBAR from the faucet. |
| Testnet USDC on Hedera (Circle faucet, faucet.circle.com) to the operator account | Yes, 100 USDC. It needs a browser and a login, so you do it. |
| A Base Sepolia deployer key funded with about 0.2 ETH from a faucet | I generate the key and give you the address; you fund it (faucets need a login). |
| An Anthropic API key with a spend cap, for the agent's model calls (paid API) | Yes, cap $20. There are a few calls per quote; Opus 5.5 only for the decision. |
| A Base mainnet RPC URL for the anvil fork replay | Your existing RPC key in my `.env`. Read-only; no mainnet transactions. |
| Paid x402 data on Base mainnet (duoleads ETH implied vol $0.003, CoinGecko $0.005) | **No.** Testnet sellers plus free sources are enough. Ask again only if a judge-facing gap appears. |
| Ask in the Hedera Discord whether insuring a loan on another chain counts for Smartest DeFi | Yes, early. The reserve swap meets the rule either way. |
| A public GitHub repo before Sun 2026-12-06 18:00 CET (both prizes require it) | Plan the moment; I push nothing until you say. |
| The 2-4 minute video in your own voice; the Uniswap feedback form | You. I write the script and the shot list. |

## Ranked risks

1. **"Covers anything" over-promises.** It writes two lines. A judge who asks for flight-delay cover gets a refusal or a counter-offer, which is correct but may read as narrow. Mitigation: make the refusal smart (it names which of the four checks failed) and say "two lines today" in the video. Stretch: a third line, a generic threshold on any public numeric feed (rain, port delay, AQI), priced only from the feed's own history.
2. **Hedera carries the money, not the risk.** The loans sit on Base. A judge may read the SaucerSwap reserve swap as a token gesture. Mitigation: the depeg line is fully Hedera-native, and the swap follows from underwriting (the reserve must not hold the asset it insures).
3. **Testnet markets are ours.** The Morpho market, oracle and Uniswap pool are real contracts, but we create the markets and the liquidity. Mitigation: the mainnet-fork replay of the real $33,234 liquidation, shown in the video.
4. **SaucerSwap testnet may lack a USDC/HBAR pool or depth.** Then we seed our own pool, which is weaker. To check first in the build.
5. **Third-party x402 sellers are hackathon endpoints and may vanish.** Fallback: own mock sellers, labelled. That loses the "pays a third party" point.
6. **Prior art for insurance on Hedera x402 is no longer absent.** Creance (`api.creance.co`: binding quotes with capacity for job-loss cover, testnet x402) and Skjol (vessel-delay cover, fixed rules) are live. Plus 5 liquidation-cover repos. Our difference: one agent that underwrites across lines, refuses with reasons, and rescues before it pays.
7. **The model's loading looks arbitrary.** Mitigation: the floor and loading are shown separately on every quote, each loading reason names a source, and code bounds the loading.
8. **The rescue contract holds a strong permission** (Morpho authorization is all-or-nothing). It is a narrow contract, testnet only, unaudited, and the README says so.
9. **No live depeg on testnet.** The payout is a labelled replay; the trigger watcher runs live on real Pyth prices.
10. **Reused code under ETHGlobal rules.** Raouf accepted pre-event reuse. The README splits reused from new code (LiquidatorBase/MorphoLiquidator from lw-platform, the Cork method), with small commits.

## Reused, credited

Raouf's `lw-platform`: `LiquidatorBase` (Uniswap v3/v4 hops, settlement), `MorphoLiquidator` (as the demo's outside liquidator), fork tests, and the public liquid.ifys.fun API. All copied into `underwriter/contracts/vendor/` with their origin. Cork skills: the method only (six qualitative dimensions; erc20-check's token checks, adapted to HTS keys). Nothing calls or writes to Cork systems. Research: `research/liquidation-cover/findings.md` (pricing calibration, refusal rules, abuse rules).
