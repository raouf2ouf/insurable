// The model's loading reason cites code's backtest count, not its own memory: the sentence it is given.
import { describe, expect, it } from "vitest";
import { historyLine } from "../src/underwriter/pipeline.js";

describe("historyLine", () => {
  it("states windows and episodes apart, with code's numbers", () => {
    const s = historyLine({ windows: 3231, hits: 35, hitRate: 35 / 3231, meanPayoutFrac: 0.01, severityGivenHit: 1, episodes: [{ date: "2018-12-15", reading: 3200 }, { date: "2020-03-12", reading: 4800 }], from: "2017-08-17", to: "2026-12-05", years: 9.3 }, 30);
    expect(s).toBe("35 of 3,231 overlapping 30-day windows from 2017-08-17 to 2026-12-05 would have paid (1.1%), in 2 distinct episodes (2018-12-15, 2020-03-12)");
  });
});
