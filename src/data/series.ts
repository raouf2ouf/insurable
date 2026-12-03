// Every data source returns a time series of numbers plus a receipt (what was asked, from where, how many points), shown in the
// console as the research trail. All sources here are free and keyless.

export interface Point {
  t: number; // unix seconds
  v: number;
  lo?: number; // candle low/high where the source has them: a threshold can be crossed inside a candle
  hi?: number;
}

export interface Receipt {
  source: string;
  url: string;
  what: string;
  points: number;
  from?: string;
  to?: string;
  ms: number;
  paid?: { amount: string; asset: string; txLink?: string }; // x402 purchases
}

export interface Series {
  points: Point[];
  resolutionSecs: number;
  receipt: Receipt;
}

const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");

export function receiptFor(source: string, url: string, what: string, points: Point[], t0: number): Receipt {
  return {
    source, url: url.replace(/api_key=[^&]+/, "api_key=…"), what, points: points.length, ms: Date.now() - t0,
    from: points.length ? iso(points[0].t) : undefined, to: points.length ? iso(points[points.length - 1].t) : undefined,
  };
}

export async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${new URL(url).host}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

// simple on-disk cache so the demo does not hammer free APIs (and survives a flaky network while recording)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { ROOT } from "../config.js";

export async function cached<T>(key: string, maxAgeSecs: number, fn: () => Promise<T>): Promise<T> {
  const dir = resolve(ROOT, ".state/cache");
  mkdirSync(dir, { recursive: true });
  const f = resolve(dir, createHash("sha256").update(key).digest("hex").slice(0, 24) + ".json");
  if (existsSync(f)) {
    const { at, value } = JSON.parse(readFileSync(f, "utf8"));
    if (Date.now() / 1000 - at < maxAgeSecs) return value as T;
  }
  const value = await fn();
  writeFileSync(f, JSON.stringify({ at: Math.floor(Date.now() / 1000), value }));
  return value;
}
