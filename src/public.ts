// PUBLIC=1: the mode for strangers on a hosted copy. What it changes:
//   - a global daily cap on model calls (MODEL_CALLS_PER_DAY, default 60), on top of the per-session, per-IP and per-wallet
//     limits in src/human/limits.ts; it resets at 00:00 UTC and survives restarts (.state/public-<network>.json)
//   - X-Forwarded-For is read only when the TCP peer is a trusted proxy (TRUSTED_PROXIES: IPs or IPv4 CIDRs, comma-separated)
//   - nothing a stranger presses writes a policy or locks reserve from our accounts: the ten-buyer run and the depeg claim are
//     off (the page shows recorded results), button 1 only reads the policy the borrower's agent already holds
//   - the loan replay runs one at a time with a cooldown (REPLAY_COOLDOWN_S, default 180), and its ERC-8004 rating goes out at
//     most once an hour (RATING_MIN_INTERVAL_S, default 3600)
//   - strangers' words are hidden by default (HIDE_OUTSIDE_WORDS=0 shows them): rows and outcomes stay
// The Ask flow (a person pays with their own wallet) stays on.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { IncomingMessage } from "node:http";
import { ROOT, config } from "./config.js";

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

export const PUBLIC = process.env.PUBLIC === "1";
export const PUBLIC_LIMITS = {
  modelCallsPerDay: num(process.env.MODEL_CALLS_PER_DAY, 60),
  replayCooldownS: num(process.env.REPLAY_COOLDOWN_S, 180),
  ratingMinIntervalS: num(process.env.RATING_MIN_INTERVAL_S, 3600),
};
export const HIDE_WORDS = PUBLIC && process.env.HIDE_OUTSIDE_WORDS !== "0";

// ------------------------------------------------------------------ persisted counters
interface PublicState { day: string; modelCalls: number; lastRatingAt: number; lastReplayEndAt: number }
const path = () => process.env.PUBLIC_STATE_PATH || resolve(ROOT, `.state/public-${config.network}.json`);
let st: PublicState | null = null;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
function load(now = Date.now()): PublicState {
  st ??= existsSync(path()) ? JSON.parse(readFileSync(path(), "utf8")) : { day: today(now), modelCalls: 0, lastRatingAt: 0, lastReplayEndAt: 0 };
  if (st!.day !== today(now)) { st!.day = today(now); st!.modelCalls = 0; }
  return st!;
}
function save() {
  mkdirSync(dirname(path()), { recursive: true });
  writeFileSync(path(), JSON.stringify(st, null, 1));
}

// ------------------------------------------------------------------ the model budget
export const BUDGET_MESSAGE = () =>
  `The agent has used today's model budget for the public site (${PUBLIC_LIMITS.modelCallsPerDay} calls). It resets at 00:00 UTC. The log, the ledger and the loan replay still work.`;

export class ModelBudgetError extends Error {}

/** Calls left today; Infinity when the site is not public. */
export function modelCallsLeft(now = Date.now()): number {
  if (!PUBLIC) return Infinity;
  return Math.max(0, PUBLIC_LIMITS.modelCallsPerDay - load(now).modelCalls);
}

/** Counts one model call before it is made; throws when the day's budget is spent. */
export function spendModelCall(now = Date.now()) {
  if (!PUBLIC) return;
  const s = load(now);
  if (s.modelCalls >= PUBLIC_LIMITS.modelCallsPerDay) throw new ModelBudgetError(BUDGET_MESSAGE());
  s.modelCalls++;
  save();
}

// ------------------------------------------------------------------ the replay and its rating
/** Seconds until the next public replay may start (0: now). */
export function replayWaitS(now = Date.now()): number {
  if (!PUBLIC) return 0;
  return Math.max(0, Math.ceil((load(now).lastReplayEndAt + PUBLIC_LIMITS.replayCooldownS * 1000 - now) / 1000));
}
export function replayEnded(now = Date.now()) {
  if (!PUBLIC) return;
  load(now).lastReplayEndAt = now;
  save();
}

/** Whether the replay's ERC-8004 rating may go out now; when it may, the time is recorded. */
export function mayRate(now = Date.now()): { ok: true } | { ok: false; nextAt: number } {
  if (!PUBLIC) return { ok: true };
  const s = load(now);
  const nextAt = s.lastRatingAt + PUBLIC_LIMITS.ratingMinIntervalS * 1000;
  if (now < nextAt) return { ok: false, nextAt };
  s.lastRatingAt = now;
  save();
  return { ok: true };
}

// ------------------------------------------------------------------ the client's address behind the proxy
const toV4 = (ip: string) => ip.replace(/^::ffff:/, "");
function v4num(ip: string): number | null {
  const p = ip.split(".");
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((a, x) => a * 256 + Number(x), 0);
}
/** Whether `ip` is in the list: exact addresses (v4 or v6) or IPv4 CIDRs like 172.16.0.0/12. */
export function inList(ip: string, list: string[]): boolean {
  const a = toV4(ip);
  for (const entry of list) {
    const [base, bits] = entry.split("/");
    if (bits === undefined) { if (toV4(base) === a) return true; continue; }
    const n = v4num(a), b = v4num(toV4(base)), k = Number(bits);
    if (n === null || b === null || !(k >= 0 && k <= 32)) continue;
    const mask = k === 0 ? 0 : (0xffffffff << (32 - k)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

export const TRUSTED_PROXIES = (process.env.TRUSTED_PROXIES ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * The client address for rate limits. X-Forwarded-For is trusted only when the TCP peer is a trusted proxy; then the
 * right-most address that is not itself a trusted proxy is the client (nginx appends the address it saw last).
 */
export function clientIp(peer: string | undefined, xff: string | string[] | undefined, trusted = TRUSTED_PROXIES): string {
  const p = toV4(peer ?? "?");
  if (!trusted.length || !inList(p, trusted) || !xff) return p;
  const hops = (Array.isArray(xff) ? xff.join(",") : xff).split(",").map((s) => toV4(s.trim())).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) if (!inList(hops[i], trusted)) return hops[i];
  return p;
}
export const ipOf = (req: IncomingMessage) => clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]);

// ------------------------------------------------------------------ strangers' words
/** On the public site, the verbatim words of people and outside agents are not sent to other viewers. */
// Our own agents' titles read "<name> (<account>) asks:", so only people's and outside agents' asks match.
export function redactEvent<E extends { kind: string; title: string; detail?: unknown }>(e: E, hide = HIDE_WORDS): E {
  if (!hide || e.kind !== "buyer") return e;
  const m = e.title.match(/^(you ask|outside agent "[^"]*" asks): /);
  if (!m) return e;
  const detail = e.detail && typeof e.detail === "object" ? { ...(e.detail as Record<string, unknown>), request: null, hidden: true } : e.detail;
  return { ...e, title: `${m[1]}: (words hidden on the public site)`, detail };
}

/** What the page needs to know. */
export function publicInfo(now = Date.now()) {
  return PUBLIC
    ? { on: true, hideWords: HIDE_WORDS, modelCallsLeft: modelCallsLeft(now), ...PUBLIC_LIMITS, replayWaitS: replayWaitS(now) }
    : { on: false };
}
