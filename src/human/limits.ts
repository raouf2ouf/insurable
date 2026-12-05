// Limits on what strangers can make the agent do. Free text is untrusted: it only ever reaches the model as a request to read,
// and every model output still passes the code checks, caps and the one reviewed contract. These limits protect the model budget
// and the log from floods: asks per hour per browser session, per IP and per wallet, a global hourly cap, and at most a few
// requests underwritten at once.
const HOUR = 3_600_000;

export const LIMITS = {
  perSession: Number(process.env.ASK_PER_SESSION_HOUR ?? 6),
  perIp: Number(process.env.ASK_PER_IP_HOUR ?? 12),
  perAccount: Number(process.env.ASK_PER_ACCOUNT_HOUR ?? 6),
  global: Number(process.env.ASK_GLOBAL_HOUR ?? 60),
  concurrent: Number(process.env.ASK_CONCURRENT ?? 2),
  minChars: 12,
  maxChars: 400,
};

const seen = new Map<string, number[]>();
let running = 0;

function recent(key: string, now: number): number[] {
  const l = (seen.get(key) ?? []).filter((t) => now - t < HOUR);
  seen.set(key, l);
  return l;
}

export type Verdict = { ok: true; left: number } | { ok: false; status: 400 | 429; why: string; retryInS?: number };

/** Checks one ask against every limit and, when it passes, counts it. */
export function admit(input: { request: string; session: string; ip: string; account?: string }, now = Date.now()): Verdict {
  const text = input.request.trim();
  if (text.length < LIMITS.minChars) return { ok: false, status: 400, why: "Say a little more: what could you lose, and what would trigger the payout?" };
  if (text.length > LIMITS.maxChars) return { ok: false, status: 400, why: `Keep it under ${LIMITS.maxChars} characters.` };
  if (running >= LIMITS.concurrent) return { ok: false, status: 429, why: "The agent is underwriting other requests. Try again in a few seconds.", retryInS: 10 };
  const keys: [string, number][] = [[`s:${input.session}`, LIMITS.perSession], [`i:${input.ip}`, LIMITS.perIp], ["g", LIMITS.global]];
  if (input.account) keys.push([`a:${input.account}`, LIMITS.perAccount]);
  for (const [k, max] of keys) {
    const l = recent(k, now);
    if (l.length >= max) {
      const retryInS = Math.ceil((l[0] + HOUR - now) / 1000);
      return { ok: false, status: 429, why: `Limit reached: ${max} requests an hour${k === "g" ? " for everyone" : ""}. Next one in ${Math.ceil(retryInS / 60)} min.`, retryInS };
    }
  }
  for (const [k] of keys) recent(k, now).push(now);
  return { ok: true, left: LIMITS.perSession - recent(`s:${input.session}`, now).length };
}

/** Asks left this hour for a session, for the page to show. */
export function left(session: string, now = Date.now()): number {
  return Math.max(0, LIMITS.perSession - recent(`s:${session}`, now).length);
}

export function started() { running++; }
export function finished() { running = Math.max(0, running - 1); }
