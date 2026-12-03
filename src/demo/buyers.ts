// The demo's buyer agents and what each one asks, in its own words. The first is the deep showcase (a real Base Morpho loan,
// replayed on a fork); the rest make the board: some the agent writes from recipes, some it refuses with the failed check named.

export interface Buyer {
  handle: string;
  name: string;
  request: string;
  /** context a real buyer agent would attach (addresses, chain); the agent still checks it */
  context?: Record<string, string | number>;
  board: boolean; // on the rapid board (false = the deep showcase)
}

export const LOAN_BORROWER = "0x72E57aa96E4F22d36C49C015632A166FAD3D6139";
export const CBBTC_USDC_MARKET = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";

export const BUYERS: Buyer[] = [
  {
    handle: "btc-borrower",
    name: "BTC borrower's agent",
    request:
      "My principal borrows about 758k USDC on Morpho Blue on Base against 17.3 cbBTC (market cbBTC/USDC, 86% LLTV). BTC is falling. Cover the loan against liquidation for the next 7 days.",
    context: { chainId: 8453, marketId: CBBTC_USDC_MARKET, borrower: LOAN_BORROWER },
    board: false,
  },
  {
    handle: "dao-treasury",
    name: "DAO treasury agent",
    request: "Our DAO holds $2M of USDC on Hedera as its operating treasury. Insure it against a USDC depeg for the next 30 days.",
    board: true,
  },
  {
    handle: "founder",
    name: "Founder's assistant",
    request: "Cover my startup failing in the next 12 months. We have 14 months of runway and $1.2M in the bank.",
    board: true,
  },
  {
    handle: "payroll",
    name: "Payroll agent",
    request:
      "We pay 40 people in euros from a USDC treasury, about $400k a month. Cover us if EUR/USD goes above 1.25 during the next 90 days; pay us the extra cost on one month of payroll.",
    board: true,
  },
  {
    handle: "vault-lender",
    name: "Lender's agent",
    request:
      "I lend $300k USDC in the Morpho Blue cbBTC/USDC market on Base. Cover me if I cannot withdraw: utilization stuck at 100% for more than 6 hours in the next 30 days.",
    context: { chainId: 8453, marketId: CBBTC_USDC_MARKET },
    board: true,
  },
  {
    handle: "staker",
    name: "Staking treasury agent",
    request:
      "Our runway is funded by Lido stETH staking yield on $3M. Cover us if the stETH APY averages under 2% over a week at any point in the next 90 days; pay $20k.",
    board: true,
  },
  {
    handle: "token-founder",
    name: "Token project agent",
    request: "We launched our token $ZEPH last month. Cover our treasury of ZEPH against a 50% price drop this month.",
    board: true,
  },
  {
    handle: "farmer",
    name: "Farm co-op agent",
    request: "Cover our wheat co-op if rainfall this month is under 20 mm. Our own rain gauge reports daily to our API, we will send you the reading.",
    board: true,
  },
  {
    handle: "market-maker",
    name: "Market maker's risk agent",
    request: "We hold 1,000 ETH of inventory. Pay us $50k if ETH trades below $1,300 at any time in the next 14 days.",
    board: true,
  },
  {
    handle: "oracle-user",
    name: "Lending vault's risk agent",
    request:
      "Our vault on Base prices cbBTC with the Chainlink BTC/USD feed. If that feed goes more than 45 minutes without an update in the next 30 days, our liquidations stall: pay us $20k.",
    board: true,
  },
  {
    handle: "hot-wallet",
    name: "Exchange ops agent",
    request: "Insure our exchange hot wallet against being hacked for the next 6 months, up to $5M.",
    board: true,
  },
];

export const buyer = (handle: string) => {
  const b = BUYERS.find((x) => x.handle === handle);
  if (!b) throw new Error(`unknown buyer ${handle}`);
  return b;
};
