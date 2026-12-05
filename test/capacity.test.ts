// The book's limits. Every policy holds its cap, moved out of the agent's balance when it is written, so the free balance is
// not reduced again by written cover, and the 40% family limit is 40% of total capital (balance + caps held in open policies).
// One loss, one policy: a loan already covered by an open policy gets no second one.
import { describe, expect, it } from "vitest";
import { activeLoanPolicy, capacity, coversLoan, totalCapitalUsd, type BookPolicy } from "../src/engine/capacity.js";

const MARKET = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const BORROWER = "0x72E57aa96E4F22d36C49C015632A166FAD3D6139";
const loan = (serial: number, coverUsd: number, extra: Partial<BookPolicy> = {}): BookPolicy => ({ serial, recipeId: "r", family: "loans 0x9103c3b4", coverUsd, status: "active", ...extra });

describe("capacity", () => {
  it("does not subtract written cover from a balance that already paid for it", () => {
    const book = [loan(1, 30_000), { recipeId: "p", family: "BTC/USD", coverUsd: 20_000, status: "active" as const }];
    const c = capacity(100_000, book, "ETH/USD", 1_000_000);
    expect(c.allowedUsd).toBe(60_000); // 40% of (100k free + 50k held) = 60k for a new family; free 100k does not bind
    expect(c.binding).toMatch(/40% limit \$60,000 of \$150,000 total capital/);
  });

  it("measures the family limit against total capital, so a bind does not push its own family over", () => {
    // testnet on 2026-12-05: three loan policies ($98,639) held, free balance $216,301 of cover
    const book = [loan(1, 33_266), loan(9, 33_266), loan(10, 32_107)];
    const total = totalCapitalUsd(216_301, book);
    expect(total).toBe(216_301 + 98_639);
    expect(98_639 / (0.4 * total)).toBeLessThan(1); // 78%, not the 114% the old rule showed
  });

  it("the free balance still binds when it is smaller than the family room", () => {
    const c = capacity(5_000, [], "BTC/USD", 50_000);
    expect(c.allowedUsd).toBe(2_000); // 40% of 5k total capital
    const c2 = capacity(5_000, [loan(1, 45_000)], "BTC/USD", 50_000);
    expect(c2.allowedUsd).toBe(5_000); // family room 20k, free 5k binds
    expect(c2.binding).toMatch(/^free reserve/);
  });

  it("refuses a second policy on a loan that is already covered, naming the policy", () => {
    const c = capacity(500_000, [loan(10, 32_107)], "loans 0x9103c3b4", 50_000, loan(10, 32_107));
    expect(c.allowedUsd).toBe(0);
    expect(c.binding).toBe("policy #10 already covers this loan: one loss, one policy");
  });
});

describe("one loss, one policy", () => {
  it("finds the newest open policy on the loan, by recorded loan or, for older entries, by the showcase loan", () => {
    const book = [loan(1, 1), loan(9, 1), loan(10, 1), loan(11, 1, { status: "expired" })];
    expect(activeLoanPolicy(book, MARKET, BORROWER)?.serial).toBe(10);
    expect(activeLoanPolicy([loan(12, 1, { loan: { chainId: 8453, marketId: MARKET, borrower: BORROWER.toLowerCase() } })], MARKET, BORROWER)?.serial).toBe(12);
  });

  it("does not match another borrower or another market", () => {
    const other = loan(12, 1, { loan: { chainId: 8453, marketId: MARKET, borrower: "0x0000000000000000000000000000000000000001" } });
    expect(coversLoan(other, MARKET, BORROWER)).toBe(false);
    expect(coversLoan(loan(1, 1), MARKET, "0x0000000000000000000000000000000000000001")).toBe(false);
    expect(activeLoanPolicy([other], MARKET, BORROWER)).toBeUndefined();
  });
});
