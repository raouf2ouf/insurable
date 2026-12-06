// The public site's guards (src/public.ts): the client address behind the proxy, the daily model budget, the rating gate,
// and strangers' words kept from other viewers.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "insurable-public-"));
let P: typeof import("../src/public.js");
beforeAll(async () => {
  vi.stubEnv("PUBLIC", "1");
  vi.stubEnv("MODEL_CALLS_PER_DAY", "3");
  vi.stubEnv("PUBLIC_STATE_PATH", join(dir, "public.json"));
  vi.resetModules();
  P = await import("../src/public.js");
});
afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("client address", () => {
  it("ignores X-Forwarded-For unless the peer is a trusted proxy", () => {
    expect(P.clientIp("203.0.113.9", "1.2.3.4", [])).toBe("203.0.113.9");
    expect(P.clientIp("203.0.113.9", "1.2.3.4", ["172.16.0.0/12"])).toBe("203.0.113.9");
  });
  it("takes the right-most untrusted hop behind a trusted proxy, so a forged left-most entry does not count", () => {
    expect(P.clientIp("::ffff:172.18.0.5", "6.6.6.6, 198.51.100.7", ["172.16.0.0/12"])).toBe("198.51.100.7");
    expect(P.clientIp("172.18.0.5", "198.51.100.7, 172.18.0.9", ["172.16.0.0/12"])).toBe("198.51.100.7");
    expect(P.clientIp("172.18.0.5", undefined, ["172.16.0.0/12"])).toBe("172.18.0.5");
  });
  it("matches exact addresses and IPv4 CIDRs", () => {
    expect(P.inList("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(P.inList("11.1.2.3", ["10.0.0.0/8"])).toBe(false);
    expect(P.inList("::ffff:127.0.0.1", ["127.0.0.1"])).toBe(true);
  });
});

describe("daily model budget", () => {
  it("counts calls and refuses past the cap with a clear message, then resets the next UTC day", () => {
    const day1 = Date.parse("2026-12-06T10:00:00Z");
    expect(P.modelCallsLeft(day1)).toBe(3);
    P.spendModelCall(day1); P.spendModelCall(day1); P.spendModelCall(day1);
    expect(P.modelCallsLeft(day1)).toBe(0);
    expect(() => P.spendModelCall(day1)).toThrow(/model budget for the public site \(3 calls\)\. It resets at 00:00 UTC/);
    expect(P.modelCallsLeft(Date.parse("2026-12-07T00:00:01Z"))).toBe(3);
  });
});

describe("replay and rating", () => {
  it("sends the replay's rating at most once an hour", () => {
    const t = Date.parse("2026-12-07T12:00:00Z");
    expect(P.mayRate(t).ok).toBe(true);
    expect(P.mayRate(t + 30 * 60_000).ok).toBe(false);
    expect(P.mayRate(t + 61 * 60_000).ok).toBe(true);
  });
  it("rests between replays", () => {
    const t = Date.parse("2026-12-07T13:00:00Z");
    P.replayEnded(t);
    expect(P.replayWaitS(t + 1000)).toBe(179);
    expect(P.replayWaitS(t + 181_000)).toBe(0);
  });
});

describe("strangers' words", () => {
  it("hides people's and outside agents' words, keeps our agents' asks", () => {
    const you = P.redactEvent({ kind: "buyer", title: 'you ask: "my secret plan"', detail: { request: "my secret plan", account: null } }, true);
    expect(you.title).toBe("you ask: (words hidden on the public site)");
    expect((you.detail as { request: unknown }).request).toBeNull();
    const out = P.redactEvent({ kind: "buyer", title: 'outside agent "bot" asks: "x"', detail: { request: "x" } }, true);
    expect(out.title).toBe('outside agent "bot" asks: (words hidden on the public site)');
    const ours = { kind: "buyer", title: "BTC borrower's agent (0.0.1) asks: \"cover my loan\"" };
    expect(P.redactEvent(ours, true)).toBe(ours);
    expect(P.redactEvent({ kind: "buyer", title: 'you ask: "a"' }, false).title).toBe('you ask: "a"');
  });
});
