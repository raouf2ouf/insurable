// The price rule: a premium above 25% of the cover is refused by code, whatever the model's loading.
import { describe, expect, it } from "vitest";
import { clampLoading, MAX_PREMIUM_SHARE, priceCheck } from "../src/engine/pricing.js";

describe("priceCheck", () => {
  it("passes at exactly 25% of cover", () => {
    const c = priceCheck(250, 1000);
    expect(c.pass).toBe(true);
    expect(c.name).toBe("price at most 25% of cover");
    expect(c.by).toBe("code");
  });

  it("refuses just above 25%, naming the failure and the numbers", () => {
    const c = priceCheck(250.01, 1000);
    expect(c.pass).toBe(false);
    expect(c.why).toMatch(/^price over 25% of cover: \$250 for \$1,000 \(25\.0%\)/);
  });

  it("refuses the HBAR request seen on 2026-12-05 ($2,460 for $2,500)", () => {
    const c = priceCheck(2460, 2500);
    expect(c.pass).toBe(false);
    expect(c.why).toContain("98.4%");
  });

  it("passes the board's ordinary quotes (BTC crash, DAO depeg, loan gap)", () => {
    for (const [p, cover] of [[7, 1000], [1764, 100_000], [2134, 33_266]]) expect(priceCheck(p, cover).pass).toBe(true);
  });

  it("cannot be bypassed by the model: asking for a tiny loading is clamped, and a high floor still refuses", () => {
    const floor = MAX_PREMIUM_SHARE / 1.2 + 0.01; // even the lowest loading the model may pick (1.2) cannot bring this under the cap
    const { loading } = clampLoading(0.1, false); // the model asks for ×0.1; code clamps it to the minimum
    expect(loading).toBe(1.2);
    expect(priceCheck(1000 * floor * loading, 1000).pass).toBe(false);
  });
});
