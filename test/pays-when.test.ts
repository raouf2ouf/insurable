// The quote card's "pays when" sentence is built from the fields the policy contract is created with, not from the model.
import { describe, expect, it } from "vitest";
import { paysWhen } from "../src/underwriter/bind.js";
import type { Decision } from "../src/underwriter/pipeline.js";

const base = { trigger: { kind: "price", feed: "BTC/USD" }, payout: { kind: "fixed", ref: null }, coverUsd: 1000, notionalUsd: null, termDays: 30, exclusions: [], title: "t" };

describe("paysWhen", () => {
  it("states the averaging window a Pyth claim must cover", () => {
    const d = { coverUsd: 1000, recipe: { ...base, condition: { cmp: "below", threshold: 20000, mode: "average", windowHours: 24 } } } as unknown as Decision;
    expect(paysWhen(d)).toBe("Pays the full $1,000 if the average of Pyth-signed BTC/USD prices over any 24h window in the next 30 days is below $20,000. Anyone can claim with the signed prices; the policy contract checks them itself (MockPyth on local).");
  });
  it("gives the linear formula the contract pays", () => {
    const d = { coverUsd: 100000, recipe: { ...base, trigger: { kind: "price", feed: "USDC/USD" }, payout: { kind: "linear", ref: 1 }, notionalUsd: 2000000, condition: { cmp: "below", threshold: 0.97, mode: "average", windowHours: 1 } } } as unknown as Decision;
    expect(paysWhen(d)).toContain("$2,000,000 × (1 − reading) / 1, up to $100,000");
  });
  it("names the keeper as the loan gap's attester and the cap", () => {
    const d = { coverUsd: 32107, recipe: { ...base, trigger: { kind: "loan-ltv", marketId: "0x9103c3b4", borrower: "0x1" }, payout: { kind: "reported", ref: null }, termDays: 7, condition: { cmp: "above", threshold: 86, mode: "spot", windowHours: 0 } } } as unknown as Decision;
    const s = paysWhen(d);
    expect(s).toMatch(/^If this loan is liquidated on Morpho anyway \(LTV past the 86% LLTV\) within 7 days, the policy contract pays the liquidation penalty reported by the agent's keeper \(\S+\), with the liquidation transaction as evidence, up to \$32,107\./);
  });
});
