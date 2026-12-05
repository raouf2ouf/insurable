// The README's Uniswap file:line links must point at the lines they describe (fix with: npm run links).
import { describe, expect, it } from "vitest";
import { audit } from "../src/tools/code-links.js";

describe("README Uniswap links", () => {
  it("every link points at its anchor line", () => {
    const wrong = audit().filter((f) => !f.ok).map((f) => `${f.file}#L${f.line} should be L${f.want} (${f.text})`);
    expect(wrong).toEqual([]);
  });
});
