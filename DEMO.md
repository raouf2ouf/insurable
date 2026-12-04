# Insurable: demo script (about 3:45, Raouf's voice)

Pitch line (say it at 0:00 over the empty console, and again at the end): "Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not."

Rules from the winners deck:
- The agent is acting on screen within 20 seconds.
- Every action has a link.
- The limits are visible, and at least one action is rejected on screen.
- There is one measured number, said twice.

Before recording:
1. `npm run demo` (starts the Hedera node, runs setup if needed, starts the server).
2. Open http://localhost:4402 full screen, with the local explorer in a second tab. For the testnet cut, show the HashScan links in README "On Hedera testnet" instead (the agent account, the topic, the paid claim).
3. Pre-run nothing; the console starts empty.

| Time | Screen | Voice |
|---|---|---|
| 0:00 | Console, empty. Click **1 · BTC loan**. The request appears in its lane; the checks start ticking. | "Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not. On December 3rd, a Morpho borrower on Base lost thirty-three thousand dollars to a liquidation. Here is that loan asking our agent for cover." |
| 0:15 | Research lines: the loan read on-chain at block 65,502,077, DVOL, BTC history since 2018. | "The agent reads the loan on-chain: 79.9% LTV, liquidation at 86. It prices the one thing its rescue can't stop, a seven-percent BTC drop inside one hour, against every week since 2022." |
| 0:35 | Quote card: floor 2.7% from code, loading around ×2 from the model with its reason, $33,266 cover for about $1,800–2,000. | "The floor comes from history, in code. The model adds a loading and has to say why. Code clamps it." |
| 0:50 | x402 lines, then the NFT, the policy contract and the HCS entry, each with a link. Click one. | "The buyer's agent pays the premium over x402 on Hedera. We verify, bind, then settle, so a failed bind never charges. The policy is an NFT plus a contract that holds the full payout." |
| 1:10 | Click **Replay the crash**. The LTV line climbs; the red dotted line is the same loan without us. | "Now the real Chainlink prices of that day, replayed on a fork of Base." |
| 1:20 | At 81.16% LTV: plan, then RESCUED. The white line drops to 70%. | "At 80% the keeper (no model here) sizes a sale from live Uniswap quotes, splits it over two pools, and brings the loan back to 70%." |
| 1:35 | The tile shows **−$12,138** next to **−$33,234**. At 12:55: "position is healthy". Then the ERC-8004 line, and the header chip changes to "saved a borrower $19,094". | "All in, the borrower paid twelve thousand one hundred dollars instead of thirty-three thousand. At 12:55, when the real loan was liquidated, Morpho says: position is healthy. The borrower's own agent now rates us on-chain, in ERC-8004, with that measured saving. We can't rate ourselves; the registry refuses." |
| 1:58 | Point at the Limits box. | "The model can't touch these: act only at 80%, end between 68 and 76%, fee half a percent." |
| 2:05 | Click **2 · Board**. Ten lanes fill at once. | "One agent, not two products. Ten buyers ask at once." |
| 2:20 | Refusals turn red: startup, hot wallet, a new token, rain from the co-op's own gauge. Zoom on one failed check. | "Startup failing: no trigger anyone can read, and the founder controls it. Refused. Rain gauge: the buyer would be the only judge of their own payout. Refused, with the check named, and an offer it *can* write." |
| 2:45 | Composed products: stETH APY, Morpho withdrawals frozen, EUR payroll, a stale Chainlink feed, each at $2,500. The DAO depeg is cut to $100k of what it asked. | "These four it had never seen. It builds them from the same parts, backtests them, and writes them small: $2,500 each, growing only with a clean track record on Hedera. The DAO asked for more than the book allows; code cut it." |
| 3:05 | Market maker walks away at about 28%; the oracle-staleness buyer walks away at about 12%. | "Two buyers say no to the price. That's fine." |
| 3:10 | Click **Depeg claim**. The 2023 SVB-weekend prices go in; PAID; HCS "settled"; the DAO's ERC-8004 feedback "claim-paid". | "Claims: the DAO's policy reads signed prices from the SVB weekend, checks the average itself, and pays. The DAO's agent records the paid claim in our reputation, and the recipe's track record grows." |
| 3:30 | The HCS log column, scrolled. | "Every quote, refusal, payment, rescue and payout is on Hedera. Twelve thousand instead of thirty-three. That's Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not." |

Say "replayed" and "fork" out loud. Never say "live mainnet". The same flow ran on Hedera testnet on 2026-12-04; for public proof, cut to its HashScan pages (README, "On Hedera testnet").
