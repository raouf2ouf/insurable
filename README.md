# Insurable

**Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not.**

An AI underwriter agent: when the answer is yes, it writes the cover itself, with a trigger anyone can read, a price and a limit; when it is no, it names the check that failed.

**Try it:** [insurable.ifys.fun](https://insurable.ifys.fun), on Hedera testnet. Ask for cover in your own words and pay from a testnet wallet. The hosted copy caps model calls per day, and its Ten buyers and Depeg claim tabs show recorded runs ([details](#hosted-in-docker-public1)).

### The measured result

A real Morpho Blue loan on Base (17.3 cbBTC against 758k USDC) was **liquidated on 2026-12-03 at 12:55:28 UTC for a $33,234 penalty.** We replayed that day's 213 real Chainlink rounds on a fork of Base mainnet, this time with the agent's cover:

- At 09:39:48, LTV 81.16%, the keeper sells 7.20 cbBTC over the two real Uniswap v3 pools and brings the loan back to 70.00%.
- **The borrower's all-in cost is $12,138, against the $33,234 penalty.** It is measured as equity before and after at the same oracle price, so the agent's fee, pool fees and price impact are all included.
- At 12:55, when the real loan was liquidated, an outside liquidator tries and Morpho answers "position is healthy".

### Real and simulated

| Real | Simulated |
|---|---|
| The loan, Morpho, the Uniswap pools, the Chainlink rounds (on the fork) | Base is an anvil **fork** of mainnet; nothing is sent to mainnet |
| Every model decision and its reason; all market data and history, with receipts | `npm run demo` runs the same flow on a **local** Hedera node, so anyone can rerun it without an account |
| On **Hedera testnet** (2026-12-04, [links](#on-hedera-testnet)): x402 premiums settled by Blocky402, HTS policy NFTs, policy contracts, the depeg payout, the HCS log, ERC-8004 identity and feedback, the SaucerSwap reserve swap | Pyth readings come from a MockPyth with Pyth's interface. The depeg claim replays the 2023 SVB-weekend prices. |
| | The buyers are our own agents; money is scaled ($1 of cover reserves $0.0001 of HBAR on the local node, $0.00005 on testnet) |

### Run it: one command

```sh
npm install && echo 'BASE_RPC_URL=<archive RPC for Base>' >> .env
npm run demo          # Hedera local node + setup + contracts + server; open http://localhost:4402
```

Needs Docker, Node 22, Foundry, and the `claude` CLI logged in. The console opens on **Ask**: type a risk in your own words and watch it ride the seven checks. The other three tabs run the scripted showcase (loan rescue, ten buyer agents, depeg claim). [DEMO.md](DEMO.md) is the video script; Ctrl-C stops everything.

![The Ask tab: a request has passed the seven checks, been priced, paid over x402 and written as policy NFT #4](docs/screenshots/ask-bound.png)

### Ask it yourself

A person, not only our agents, can use Insurable:

1. **Ask** in plain words. Asking is free, and limited per browser session, per IP and per wallet (6, 12 and 6 an hour by default; `ASK_*` in `.env`). The text is untrusted input to the model. The model can only pick a recipe from the schema; code runs the checks, prices, caps and binds as for any agent.
2. **Watch** the request ride the line: your words, the seven checks (code stops at the first failure and the station turns red), priced (refused above 25% of cover), paid, policy NFT. Every research step shows its source.
3. **Get** a ticket (cover, term, premium and premium as a share of the cover, the backtest, the model's loading and its reason) or a refusal naming the failed check, with an alternative it can write.
4. **Pay** from your own Hedera testnet wallet over x402:
   - The page builds the premium transfer for one node, with Blocky402's fee payer.
   - The wallet signs it over WalletConnect (`hedera_signTransaction`) and does not submit it.
   - The server verifies the payment, writes the policy, then settles.
   - The policy NFT goes to the paying account.

The page handles each wallet state on screen: not connected, wrong network, account unknown to the mirror node, policy token not linked (one click to link it, before anything is charged), not enough HBAR (with the faucet link), declined in the wallet, signature expired. Every wait has a way out. If the wallet path fails, **pay by plain transfer** (labelled *not x402*): send the exact amount with the memo shown. The server watches the mirror node, writes the policy when the transfer arrives, and refunds automatically if the sender, the amount or the bind is wrong, or if the quote was already bought.

On the local node no real wallet can connect, so the page offers a **local test wallet**, labelled as such. It is a fresh account with no token links, and it signs exactly what a real wallet would sign. `npm run selftest:person` runs the whole person flow against a running local server through the page's own wallet code. It covers refusal before the token link, the token link, the x402 payment, the NFT on the mirror node, a second payment refused, the plain transfer, and the automatic refund.

`npm run check:person-testnet` runs the same flow on testnet against `NETWORK=testnet npm run server`. A demo buyer account signs the transaction body exactly as a wallet does, and the payment goes through Blocky402 ([links](#on-hedera-testnet)). On testnet the wallet needs `WALLETCONNECT_PROJECT_ID` in `.env` (a free Reown project). HashPack is found through its browser extension, or paired by QR code from the phone.

| Refused, the failed check named | Refused at the price, with a counter-offer | Link the token before paying |
|---|---|---|
| ![](docs/screenshots/ask-refused.png) | ![](docs/screenshots/ask-price-refused.png) | ![](docs/screenshots/ask-link-token.png) |
| **Plain transfer**, not x402 | | |
| ![](docs/screenshots/ask-plain-transfer.png) | | |
| **Ten buyers** on the same line | **Loan rescue**: −$12,139 instead of −$33,234 | **Depeg claim** paid by the contract |
| ![](docs/screenshots/board.png) | ![](docs/screenshots/loan-rescue.png) | ![](docs/screenshots/depeg-claim.png) |

### All requests

The **All requests** tab lists every request the agent has decided, from our demo agents, from people and from outside agents. Each row gives who asked (the agent's name, or the wallet account), their words, a mini line showing the checks it passed and where it stopped, the outcome (refused with the check named, quoted but not bought, walked away, written, rescued, paid out), the cover and the premium. Above the list are the book's numbers:
- requests decided, by who asked;
- written against quoted, and refused;
- refusals by the check where they stopped;
- premiums received in HBAR;
- cover in force and the HBAR its contracts hold;
- claims paid and rescues;
- capacity used per trigger family against the 40% limit, computed as the quoting code computes it;
- the ERC-8004 reputation summary.

Every number comes from the HCS decision log, read from the mirror node, joined with the book. So it survives restarts, and it counts every request, whoever sent it. The page refreshes when a new request, policy or payout lands, and a request still on the line shows live at the top. Three groups are labelled:
- **ours**: our demo agents, which carry a per-process token, plus our own wallet-flow tests from demo buyer accounts;
- **person**: someone asking from the Ask tab;
- **outside agent**: anything else that calls `POST /api/quote`, whatever handle it sends.

The request words are **not** put on HCS: a stranger's free text does not belong on a public, permanent log. They are kept in `.state/requests-<network>.json`, beside the book. Requests decided before that store existed take one compact line: "words not stored", except for our demo agents, whose standing request is shown in full on hover. Rows whose words were stored lead. Capacity rows carry the family's name (for example "Morpho cbBTC/USDC (Base) loans"); the raw market or pool id is in the tooltip.

| On testnet: 14 decisions from the HCS log | On the local node: an outside agent's request on the line, live |
|---|---|
| ![](docs/screenshots/requests-testnet.png) | ![](docs/screenshots/requests-live.png) |

### On Hedera testnet

The full flow ran on Hedera testnet on 2026-12-04, with the Base side on the mainnet fork as above:

| Step | On HashScan |
|---|---|
| Agent account (reserve, premiums in, policy writes) | [0.0.11730121](https://hashscan.io/testnet/account/0.0.11730121) |
| Decision log: every quote, refusal, bind, rescue, payout, feedback and the swap | [topic 0.0.11730126](https://hashscan.io/testnet/topic/0.0.11730126) (HashScan opens on Summary; the entries are under its Messages tab, and each entry in the console's Hedera log links to its own message transaction) |
| Policy NFTs | [token 0.0.11730127](https://hashscan.io/testnet/token/0.0.11730127) |
| Loan cover: premium paid over x402 (Blocky402 as facilitator) | [premium](https://hashscan.io/testnet/transaction/0.0.7162784-1796396571-724924525), [policy written](https://hashscan.io/testnet/transaction/0x4c317057f3574e570ae1e59896ceaaf3ce80de18bacf13bad814c0fca878729b), [NFT to the buyer](https://hashscan.io/testnet/transaction/0.0.11730121-1796396585-425965495) |
| Borrower's ERC-8004 feedback after the rescue (net saving $18,913) | [feedback](https://hashscan.io/testnet/transaction/0x18e39532f469ef9be4087c0767dcf8434e6b840c38669b0835c0862a0dcd0e53) |
| DAO depeg cover ($100k, 104.54 HBAR held), then the claim paid by the policy contract | [premium](https://hashscan.io/testnet/transaction/0.0.7162784-1796396684-018185388), [policy written](https://hashscan.io/testnet/transaction/0xe2ba9d2b837a68e19c963cd0dcd7e28d7a13130ef30f39e9b88666eeee228e99), [**paid**](https://hashscan.io/testnet/transaction/0xae9efac26839e092755f66b564f583ff1fea6fd8604adceb4218343c946f0527), [feedback 100/100](https://hashscan.io/testnet/transaction/0x26afb7f252a1222352843a6bc07c381b539d5877be51045e65665be613180540) |
| ERC-8004 registries (agent #1) | [identity](https://hashscan.io/testnet/contract/0x87bad02c95e2d0f2e5e88199d24ae1232093cd4c), [reputation](https://hashscan.io/testnet/contract/0x93b05e4f10cdb1f6968f00fcdc1d2d1f3c6ecdf5) |
| Reserve swap on SaucerSwap V2: 97 HBAR → 199.05 USDC | [swap](https://hashscan.io/testnet/transaction/0.0.11730121-1796396864-318948718) |
| The person flow (2026-12-05), with a demo buyer account signing the transaction body as a wallet does over WalletConnect: x402 through Blocky402 with the page's one-node transfer, then the plain-transfer fallback (not x402) | [x402 premium](https://hashscan.io/testnet/transaction/0.0.7162784-1796463783-567583395), [NFT #6 to the payer](https://hashscan.io/testnet/transaction/0.0.11730121-1796463784-886307055); [plain transfer with memo](https://hashscan.io/testnet/transaction/0.0.11730136-1796463827-671125828), [NFT #7](https://hashscan.io/testnet/transaction/0.0.11730121-1796463836-190415693) |

The testnet deployment was made before the project was named, so the HTS token reads "Underwriter Policy" and the topic memo "underwriter: decision log"; neither has an admin key, so they stay. The ERC-8004 registration of agent #1 was rewritten on chain to "Insurable" ([setAgentURI](https://hashscan.io/testnet/transaction/0x26913499ef9f7c0285324360173ae8e5503650c9bb6514f4e0f73f6743b5d39c), logged as HCS #28); its `tokenURI` is byte-identical to the file the server serves at `/.well-known/agent-registration.json` (`src/identity/set-uri.ts` checks it). Ids are in [`deployments/hedera-testnet.json`](deployments/hedera-testnet.json).

To run it on testnet yourself: put `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` in `.env`, then `NETWORK=testnet npm run setup` (it creates the agent, keeper and buyer accounts, about 720 HBAR) and `NETWORK=testnet npm run server`.

> Unaudited. Do not use with real money. Built for ETHGlobal Agentic Markets (2026-12). Hedera carries the money and the decisions; Uniswap v3 does the rescue ([where](#uniswap-where-it-is-used)).

## What it does

1. A buyer agent describes a risk in words (`POST /api/quote`, free), or a person types it on the Ask tab (`POST /api/ask`, rate-limited).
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
5. Code sets the price floor. The model adds a loading of 1.2–3.0× with a written reason; code clamps it. If the premium comes out above 25% of the cover, code refuses at the price ("price over 25% of cover"). The trigger is then too likely to hit for this to be insurance, and the counter-offer moves the strike further from today's price or shortens the term.
6. Code caps the cover by the free reserve, by 40% of total capital per trigger family (the free reserve plus the caps held in open policies, since each policy holds its own cap), and by the recipe's capacity. A loan already covered by an open policy gets no second one, whoever asks: one loss, one policy. A recipe nobody has written before starts at $2,500 and doubles per clean settlement logged on HCS.
7. The buyer pays the premium over **x402**, an agent with its own key or a person from their wallet. The agent verifies the payment, binds the policy, then settles, so a failed bind never charges the buyer. A person's account is checked for the NFT token link before anything is written.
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
| Whether the price is still insurance | Code (`priceCheck` in `src/engine/pricing.ts`, tested in `test/pricing.test.ts`) | Premium at most 25% of cover, else refused with a counter-offer |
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
| `contracts/test/` | 49 tests. Unit tests: `RescueRight.t.sol` (13, two of them fuzz), `CoverPolicy.t.sol` (17), `ERC8004.t.sol` (11), `ForkReplay.t.sol` (the real loan on a Base fork). Fuzz and invariant tests on the money paths: `CoverInvariants.t.sol` (pays at most once, never above cover, reserve conserved, never above recipe or family caps) and `ERC8004Invariants.t.sol` (no self-feedback under any approvals or transfers). |
| `src/server/ledger.ts` | The All requests view: the HCS log from the mirror node joined with the book and the locally kept request words (`GET /api/ledger`) |
| `test/pricing.test.ts` | The price rule (premium at most 25% of cover), with vitest: `npm run test:ts` |
| `src/identity/erc8004.ts` | Registration file, registry deploy, buyer feedback, reputation reads |
| `src/underwriter/pipeline.ts` | One request from words to decision |
| `src/engine/` | Recipe schema and reviewed recipes, checks, backtest, pricing, capacity |
| `src/data/sources.ts` | Binance, ECB (Frankfurter), Deribit DVOL, Morpho API, DefiLlama |
| `src/underwriter/bind.ts` | HTS mint, `CoverFactory.write`, HCS log |
| `src/x402/index.ts` | x402 gate (verify → bind → settle) and the buyers' paying fetch, with the official `@x402/hedera` scheme |
| `src/keeper/` | Base fork, real Chainlink rounds of 2026-12-03, rescue planning on Uniswap QuoterV2, depeg claim replay |
| `src/server/main.ts`, `src/console/index.html` | API and the console (SSE): Ask, Loan rescue, Ten buyers, Depeg claim, All requests, and the HCS log (it folds away with its Hide button or `?log=hidden`, for recording) |
| `src/human/` | The person flow: rate limits (`limits.ts`), account readiness from the mirror node (`account.ts`), the plain-transfer fallback with refunds (`transfer.ts`), the local test wallet (`devwallet.ts`), and the end-to-end self-test (`selftest.ts`) |
| `src/wallet/` | The page's wallet code (`browser.ts`): WalletConnect to Hedera wallets, the one-node x402 transfer, token association. `bundle.ts` builds it with esbuild when the server starts. |
| `src/demo/` | Buyer agents and their requests |

## Uniswap: where it is used

Every rescue sells the borrower's cbBTC for USDC on **Uniswap v3** on Base, through SwapRouter02 `0x2626664c2603336E57B271c5C0b26F421741e481`. It is sized with QuoterV2 `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` and split across the 0.05% and 0.3% cbBTC/USDC pools. On the fork the pools and their liquidity are the real mainnet ones.

| Step | File and line |
|---|---|
| The rescue entry point: repays debt with the proceeds of `Sale[]` | [`contracts/src/RescueRight.sol#L154`](contracts/src/RescueRight.sol#L154) |
| Each sale slice is sold through the swap path | [`contracts/src/RescueRight.sol#L206`](contracts/src/RescueRight.sol#L206) |
| The price bound on the combined Uniswap output (≤3% under the oracle, else `SoldTooCheap`) | [`contracts/src/RescueRight.sol#L210`](contracts/src/RescueRight.sol#L210), [`#L217`](contracts/src/RescueRight.sol#L217) |
| Hop dispatch: v3 through the router, v4 through the PoolManager | [`contracts/src/vendor/LiquidatorBase.sol#L199`](contracts/src/vendor/LiquidatorBase.sol#L199) |
| The Uniswap v3 call: `ISwapRouter02.exactInputSingle` | [`contracts/src/vendor/LiquidatorBase.sol#L233`](contracts/src/vendor/LiquidatorBase.sol#L233), sent at [`#L250`](contracts/src/vendor/LiquidatorBase.sol#L250) |
| The Uniswap v4 path (`unlock`, `swap`, `settle`, `take`): present in the vendored base, not used by the demo | [`contracts/src/vendor/LiquidatorBase.sol#L256`](contracts/src/vendor/LiquidatorBase.sol#L256) |
| The router and PoolManager addresses wired into the rescue contract | [`src/keeper/fork.ts#L106`](src/keeper/fork.ts#L106) |
| The pool split (60% at 0.05%, 40% at 0.3%) | [`src/keeper/fork.ts#L169`](src/keeper/fork.ts#L169) |
| Quotes: `QuoterV2.quoteExactInputSingle` per pool | [`src/keeper/fork.ts#L177`](src/keeper/fork.ts#L177) |
| Sizing from quotes: repay amount and sale size, iterated on the quoted loss | [`src/keeper/fork.ts#L192`](src/keeper/fork.ts#L192) |
| The sales handed to the contract (venue UniV3, fee tier per slice) | [`src/keeper/fork.ts#L217`](src/keeper/fork.ts#L217), [`#L220`](src/keeper/fork.ts#L220) |
| Fork test: the same two-pool rescue in Foundry | [`contracts/test/ForkReplay.t.sol#L86`](contracts/test/ForkReplay.t.sol#L86), [`#L92`](contracts/test/ForkReplay.t.sol#L92) |

The line numbers are checked against the source by `npm run test:ts` (`test/code-links.test.ts`); `npm run links` rewrites them after code moves.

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

The console has five tabs:
- **Ask**: a person's own request.
- **All requests**: every request decided, and the book's numbers.
- **Loan rescue**: the loan request, then the crash replay.
- **Ten buyers**: the board of ten requests.
- **Depeg claim**: the depeg payout.

`npm run ask -- <buyer>` underwrites one request in the terminal. `npm run replay` runs the loan rescue alone. `npm run selftest:person` tests the person flow against a running local server.

### Settings (`.env`, never committed)

| Variable | Meaning |
|---|---|
| `NETWORK` | `local` (default) or `testnet` |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | Testnet operator (ECDSA); not needed on the local node |
| `BASE_RPC_URL` | Base archive RPC for the fork and the fork test |
| `MODEL_BACKEND`, `MODEL` | `cli` (default, the `claude` CLI) or `api`; default model `claude-opus-5-5` |
| `ANTHROPIC_API_KEY_UNDERWRITER` | Switches the backend to the API |
| `MONEY_SCALE` | Play-money scale from USD cover to HBAR reserved (default 0.0001 local, 0.00005 testnet) |
| `WALLETCONNECT_PROJECT_ID` | Reown project id for wallets on testnet; without it the page offers only the plain transfer |
| `ASK_PER_SESSION_HOUR`, `ASK_PER_IP_HOUR`, `ASK_PER_ACCOUNT_HOUR`, `ASK_GLOBAL_HOUR`, `ASK_CONCURRENT` | Limits on the Ask tab (defaults 6, 12, 6, 60 an hour, 2 at once) |
| `PUBLIC` | `1` for a hosted copy strangers can use (see below) |
| `MODEL_CALLS_PER_DAY`, `REPLAY_COOLDOWN_S`, `RATING_MIN_INTERVAL_S`, `HIDE_OUTSIDE_WORDS` | Public mode: model calls a day for everyone (default 60), rest between loan replays (180 s), least time between replay ratings (3600 s), `0` to show strangers' words |
| `TRUSTED_PROXIES` | IPs or IPv4 CIDRs of the reverse proxy; `X-Forwarded-For` is read only from them |

### Hosted, in Docker (`PUBLIC=1`)

`Dockerfile` and `docker-compose.yml` run the agent on Hedera testnet with anvil inside for the Base fork. `.env` and `.state/` (the agent, keeper and buyer keys, the book) are mounted at run time, never built into the image. On a laptop: `docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build` (port 4410). A server joins its reverse proxy's network with `docker-compose.server.yml`.

Public mode (`src/public.ts`) is for strangers:
- Model calls are capped per day for everyone, on top of the Ask limits.
- The ten-buyer run and the depeg claim are off, and their tabs show the recorded run from the HCS log. Both would write policies or pay a claim from our accounts.
- Button 1 only reads the policy the borrower's agent holds.
- The loan replay runs one at a time with a rest between runs, and sends its ERC-8004 rating at most once an hour.
- People's and outside agents' words are hidden; rows and outcomes stay.
- Asking and paying from your own wallet stays on.

## Real vs simulated

| Real | Simulated or local |
|---|---|
| Model decisions and reasons; all market data and history, with receipts | `npm run demo` uses a local Hedera node; the same flow ran on Hedera testnet with Blocky402 as facilitator ([links](#on-hedera-testnet)) |
| x402 with the official client and facilitator; HCS, HTS, contracts, payouts | Base runs on an anvil fork of mainnet. The loan, Morpho, the Uniswap pools and the Chainlink rounds are all real. |
| The rescue on real Uniswap liquidity (on the fork) | Pyth readings come from MockPyth, because Hermes needs an API key. The depeg claim replays 2023-03-11 prices. |
| A person's payment from their own wallet: the same x402 path, same server checks | Buyers are our agents. Money is scaled ($1 of cover reserves $0.0001 of HBAR locally, $0.00005 on testnet). |
| | On the local node the person's wallet is the labelled local test wallet. On testnet the x402 path ran with a demo buyer key signing like a wallet; a real wallet (HashPack) has not paid yet: it needs a WalletConnect project id. |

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
- Code caps the share at 50%, and one swap at 180 HBAR. It also caps the size at what the live quote fills within 2% of the pool's price.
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

`npm run reserve:swap` is a dry run: quotes, the model's decision and the calldata. Adding `--execute` with `NETWORK=testnet` sends the swap. It ran once on 2026-12-04: the model chose 25% of the 389 HBAR free reserve, citing HBAR's 57% annualized volatility; 97 HBAR went in and 199.05 USDC came out (minimum 198.05) at 0.61% impact ([HashScan](https://hashscan.io/testnet/transaction/0.0.11730121-1796396864-318948718), logged as HCS #27).

## Not built yet

- No x402 purchases of third-party data. All sources are free.
- No history for `evm-event` (pause, governance) and `public-feed` triggers. They are refused at "data to price it". Chainlink staleness (`oracle-stale`) is built, backtested on every round of the feed since 2024.
- No Base Sepolia deployment; the fork shows the real case.
- Uniswap v4 hops are present but not exercised (v3 qualifies for the prize).

## Credits and AI use

- `contracts/src/vendor/`: from Raouf's lw-platform, see `contracts/src/vendor/README.md`.
- Minimal Pyth interface: Apache-2.0.
- The Hedera wallet extension discovery messages (`hedera-extension-*`) follow `@hashgraph/hedera-wallet-connect` (Apache-2.0). The client itself is written on `@walletconnect/sign-client`.
- See `AI_USAGE.md` for how each file was made, and `FEEDBACK.md` for Uniswap developer feedback.
