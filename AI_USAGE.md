# AI usage

ETHGlobal asks every submission to say where and how AI was used. This file lists every file in the repo.

**Tool:** Claude Code (Claude Opus 5.5), driven by Raouf through a written brief.
- Raouf decides the direction, scope (including the switch to recipes on 2026-12-03), prizes, spending, and what is published.
- The agent drafted and built the code, ran the checks, and wrote the docs.
- "Written by Claude Code" below means the file was written by the agent and reviewed through tests and runs. Raouf has not reviewed it line by line unless noted.

**At runtime:** the underwriter calls Claude Opus 5.5 twice per request:
1. Intake: words to recipe.
2. Loading, or a counter-offer on a refusal.

The model never writes or chooses code in a money path. Floors, checks, capacity, binding, rescue and payouts are deterministic code and contracts.

## Contracts

| File | How it was made | Human input |
|---|---|---|
| `contracts/src/vendor/LiquidatorBase.sol`, `MorphoLiquidator.sol` | **Written by Raouf** before the event (lw-platform), copied in. The only change: `_sweep` made `virtual` (by Claude Code, its own commit). | Original author |
| `contracts/src/vendor/README.md` | Written by Claude Code (origin and credit) | |
| `contracts/src/RescueRight.sol` | Written by Claude Code on top of `LiquidatorBase` | Rescue limits from Raouf's research notes |
| `contracts/src/CoverPolicy.sol`, `CoverFactory.sol` | Written by Claude Code | Raouf set the rule "one reviewed template, never model-written code in money paths" |
| `contracts/src/interfaces/IPythMin.sol` | Written by Claude Code from Pyth's public interface (Apache-2.0) | |
| `contracts/src/erc8004/IdentityRegistry.sol`, `ReputationRegistry.sol` | Written by Claude Code from the ERC-8004 draft text (eips.ethereum.org, read 2026-12-03). This is not the authors' reference code. It builds on OpenZeppelin 5.0.2 (ERC-721, EIP-712), vendored under `lib/v4-core`. | Raouf's manager picked the extra; Claude Code chose ERC-8004 among the options |
| `contracts/src/demo/MockPyth.sol`, `ReplayFeed.sol`, `PushOracle.sol`, `TestToken.sol` | Written by Claude Code (demo and test helpers) | |
| `contracts/script/DemoSetup.sol` | Written by Claude Code (Base Sepolia setup, not yet used) | |
| `contracts/test/*.t.sol`, `contracts/test/utils/*` | Written by Claude Code | |
| `contracts/foundry.toml` | Written by Claude Code | |

## Agent (TypeScript)

| File | How it was made |
|---|---|
| `src/config.ts`, `src/bus.ts` | Written by Claude Code |
| `src/model/*` | Written by Claude Code (claude CLI and API backends, structured output) |
| `src/data/series.ts`, `src/data/sources.ts`, `src/data/chainlink.ts` | Written by Claude Code. The Chainlink staleness history reads every real round of the feed; nothing is generated. |
| `src/engine/recipe.ts`, `checks.ts`, `backtest.ts`, `pricing.ts`, `capacity.ts` | Written by Claude Code. The checks and pricing rules follow Raouf's research notes and the scope change he confirmed. The 25%-of-cover price rule (2026-12-05) was decided by Raouf's manager. |
| `test/pricing.test.ts` | Written by Claude Code (vitest, `npm run test:ts`) |
| `src/server/ledger.ts` and the All requests tab in `src/console/index.html` | Written by Claude Code (2026-12-05) at Raouf's request, passed on by his manager: see every request and the book's numbers. Claude Code chose a tab rather than a panel, and chose to keep request words off HCS. Charts follow the dataviz skill's rules. |
| `src/public.ts`, `test/public.test.ts`, `Dockerfile`, `docker-compose*.yml` | Written by Claude Code (2026-12-06) at Raouf's request, passed on by his manager: host the demo on a server, with a public mode for strangers. The manager set the rules (daily model cap, no buttons that spend our reserve, replay cooldown, hourly rating, hidden words). Claude Code chose to also turn off the depeg claim and to snapshot the fork so every replay starts from the same state. |
| `src/tools/code-links.ts`, `test/code-links.test.ts` | Written by Claude Code (2026-12-05) after the draft-video review found stale Uniswap line links in the README: each link is tied to a text on its line and checked by vitest. |
| `src/underwriter/prompts.ts` | Written by Claude Code (the model's instructions) |
| `src/underwriter/pipeline.ts`, `loan.ts`, `bind.ts`, `book.ts` | Written by Claude Code |
| `src/hedera/*` | Written by Claude Code. `saucerswap-check.ts` is the read-only testnet pre-flight. `reserve-swap.ts` is the reserve swap: the model proposes the share, code bounds it. Contract IDs come from SaucerSwap's docs. |
| `src/evm/chains.ts` | Written by Claude Code |
| `src/x402/index.ts` | Written by Claude Code on the official `@x402/core` and `@x402/hedera` packages |
| `src/keeper/fetch-rounds.ts`, `fork.ts`, `keeper.ts` | Written by Claude Code |
| `src/server/main.ts` | Written by Claude Code |
| `src/console/index.html` | Written by Claude Code. Rewritten on 2026-12-05 in the "Seven stops" direction, which Raouf picked from two mockups. |
| `src/human/limits.ts`, `account.ts`, `transfer.ts`, `devwallet.ts`, `selftest.ts`, `testnet-check.ts` | Written by Claude Code (the person flow: rate limits, account readiness, the plain-transfer fallback, the local test wallet, the self-test). Raouf decided on the fallback "plain transfer, labelled not x402". |
| `src/wallet/browser.ts`, `bundle.ts`, `shims.ts` | Written by Claude Code on `@walletconnect/sign-client`, `@hiero-ledger/sdk` and `@x402/core`. The extension discovery messages follow `@hashgraph/hedera-wallet-connect` (Apache-2.0); no code was copied from it. |
| `src/identity/erc8004.ts` | Written by Claude Code: registration file, setup deploy, buyer feedback, reputation reads | |
| `src/demo/up.ts` | Written by Claude Code: the one-command local demo | |
| `src/demo/buyers.ts`, `agents.ts`, `ask.ts`, `loan-replay.ts` | Written by Claude Code. The board requests (including "cover my startup failing") follow Raouf's brief. |

## Data and config

| File | How it was made |
|---|---|
| `data/replay/btc-usd-base-2026-12-03.json` | Fetched by a script (`src/keeper/fetch-rounds.ts`) from the Chainlink BTC/USD feed on Base. Real data, not generated. |
| `deployments/hedera-local.json` | Written by `src/hedera/setup.ts` against the local node |
| `deployments/saucerswap-testnet.json` | Written by `src/hedera/saucerswap-check.ts` from live testnet reads (mirror node, `eth_call`) |
| `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`, `.gitmodules` | Written by Claude Code and npm |

## Docs

| File | How it was made | Human input |
|---|---|---|
| `docs/DESIGN.md` | Drafted by Claude Code from Raouf's research notes and the checks it ran; rewritten on 2026-12-03 for the recipe scope | Direction and the scope change from Raouf |
| `docs/design-page/index.html` | HTML version of `DESIGN.md` by Claude Code, published as a private claude.ai page | Same |
| `docs/screenshots/*.png` | Taken by Claude Code with headless Chromium from the running local demo | |
| `README.md`, `DEMO.md`, `FEEDBACK.md`, `AI_USAGE.md` | Written by Claude Code. `FEEDBACK.md` is limited to friction actually hit while building. | Raouf records the video and submits the Uniswap form |

Planning artifacts: `docs/DESIGN.md` is the spec this build follows. It is committed, as ETHGlobal asks for spec-driven work.
