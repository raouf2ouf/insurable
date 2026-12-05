# Insurable: demo script (about 4:25, Raouf's voice)

Pitch line (say it at 0:00 over the Ask tab, and again at the end): "Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not."

Rules from the winners deck:
- The agent is acting on screen within 20 seconds.
- Every action has a link.
- The limits are visible, and at least one action is rejected on screen.
- There is one measured number, said twice.

Before recording:
1. `npm run demo -- --keep` (Hedera node, setup if needed, server). Open http://localhost:4402 full screen at 1440×900 or larger, with the local explorer (http://localhost:8090) in a second tab.
2. **Testnet cut** (a real wallet): `NETWORK=testnet npm run server` with `WALLETCONNECT_PROJECT_ID` in `.env`, HashPack installed in the same browser on testnet, with a few testnet HBAR from portal.hedera.com/faucet. On the local node, use "Local test wallet" instead and say "test wallet" out loud.
3. Pre-run nothing. The Hedera log on the right fills from the mirror node; that is fine.

| Time | Screen | Voice |
|---|---|---|
| 0:00 | **Ask** tab. Type: "Insure my wallet against me getting phished. Up to $10,000." Press Enter. | "Insurable: tell it what you are afraid of losing, and it tells you whether that is insurable, at what price, or why not. Anyone can ask. Let me try something it should refuse." |
| 0:10 | The token leaves "Your words" and stops at **Measurable trigger**: the station turns red, the rest of the line goes dark. The ticket reads "Stopped at check 1: measurable trigger", with what it can write instead. | "Seven checks, in code. It stops at the first one that fails, and says which: no public number shows a phish happened, and only I could report it. It offers what it can cover instead." |
| 0:22 | Optional: click the HBAR example ($0.040, about 10% under today). The line runs all seven checks and stops red at **Priced**: "price over 25% of cover", with a counter-offer at $0.025. | "Seven passes, and still no: the premium would be more than the payout. Code refuses above a quarter of the cover and offers a strike further away." |
| 0:30 | Type: "Pay me $1,000 if BTC/USD closes below $20,000 on any day in the next 30 days." Ask. The token rides the blue stations, one tick each; "What it found" fills with sources: Binance closes since 2017, Deribit volatility. | "A fair request. It reads my words into a recipe, checks it, then researches: every 30-day window of BTC since 2017, and the options market's volatility." |
| 0:55 | The token reaches **Priced**. The ticket: $1,000 for 30 days, premium about $7, "2 of 3,231 past windows would have paid", the loading and the model's reason. | "Two windows in three thousand would have paid. Code sets that floor; the model adds a loading and has to say why; code clamps it." |
| 1:10 | Click **Connect a wallet to pay** → HashPack (or the local test wallet). The ticket says "Link the policy token" → click, approve in HashPack. | "I pay from my own wallet. First my account has to accept the policy NFT: one approval, before anything is charged." |
| 1:25 | Click **Pay**. HashPack shows the transfer; approve. The token reaches **Policy NFT**; the ticket turns green: "Policy #N is in 0.0.…", with links. Click **NFT**: HashScan opens. | "x402 on Hedera: my wallet signs the premium, the agent verifies it, writes the policy, and only then settles. The NFT is in my wallet; the contract holds the full payout." |
| 1:45 | **Loan rescue** tab. Click **1 · The borrower's agent asks for cover**. The row runs the line to **quoted**, then the agent pays. | "Agents use it too. On December 3rd a Morpho borrower on Base lost thirty-three thousand dollars to a liquidation. Here is that loan's own agent asking for cover." |
| 2:00 | Click **2 · Replay the crash**. The LTV line climbs; the red line is the same loan without cover. | "Now the real Chainlink prices of that day, replayed on a fork of Base." |
| 2:10 | At 81.16%: plan, then RESCUED. The white line drops to 70%. The tile shows **−$12,138** beside **−$33,234**. At 12:55: "Morpho says position is healthy". | "At 80% the keeper (no model here) sizes a sale from live Uniswap quotes, splits it over two pools, and brings the loan back to 70%. All in, the borrower paid twelve thousand instead of thirty-three. At 12:55, when the real loan was liquidated, Morpho says: position is healthy." |
| 2:35 | Point at **Limits the model can't touch**; then the ERC-8004 chip in the header changes to "saved a borrower $…". | "The model can't touch these limits. And the borrower's agent now rates us on-chain, in ERC-8004, with the measured saving. We can't rate ourselves; the registry refuses." |
| 2:50 | **Ten buyers** tab. Click **Ten buyer agents ask at once**. Ten lines fill. | "Ten buyers at once, all on the same line." |
| 3:05 | Red stops: the startup, the token project, the hot wallet at **Trigger**; the farm co-op at **Not theirs**. Point at one card's "Can write instead". | "Startup failing: no trigger anyone can read. Rain from the co-op's own gauge: the buyer would judge their own payout. Refused, each with the check named." |
| 3:25 | Green rows: payroll, lender, staker at $2,500; the DAO at $100,000 of the $200,000 it asked. The market maker stops red at **Priced**: "price over 25% of cover". The vault's risk agent "walked away". | "These products it had never seen. It builds them from the same parts and writes them small, $2,500 each, growing only with a clean record on Hedera. The DAO asked for more than the book allows; code cut it. The market maker's crash is so likely that the premium would be most of the payout: that is not insurance, and code refuses it. One buyer says no to the price. That's fine." |
| 3:45 | **Depeg claim** tab. Click **Replay the SVB weekend**. Average reading, then **Paid by the policy contract**. | "Claims: the DAO's policy reads signed prices from the SVB weekend, checks the average itself, and pays. No model decides a payout." |
| 3:55 | **All requests** tab. Every row from the last four minutes is there, ours labelled "ours", mine as "person" with my account; the refusal bars show where they stopped. | "Everything it was asked, by our agents, by me, or by anyone else, with where each stopped and what it earned. Read from the Hedera log, not from memory." |
| 4:05 | The Hedera log column, scrolled. | "Every quote, refusal, payment, policy, rescue and payout is on Hedera. Twelve thousand instead of thirty-three. That's Insurable." |

Say "replayed", "fork" and, on the local cut, "test wallet" out loud. Never say "live mainnet". Pyth readings come from MockPyth (say "Pyth-shaped readings" if asked). The same agent flow ran on Hedera testnet on 2026-12-04; for public proof, cut to its HashScan pages (README, "On Hedera testnet").
