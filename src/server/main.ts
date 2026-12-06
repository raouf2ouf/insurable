// The agent's front door and the console. Buyer agents call POST /api/quote (free) and POST /api/bind/:id (x402: the premium).
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, config, scaleName } from "../config.js";
import { usd } from "../engine/pricing.js";
import { publish, subscribe, past } from "../bus.js";
import { underwrite, type Decision } from "../underwriter/pipeline.js";
import { bind, hcs, logDecision, paysWhen, premiumTinybars } from "../underwriter/bind.js";
import { gate, requirements, settle } from "../x402/index.js";
import { loadDeployment } from "../hedera/deployments.js";
import { book, reserve, saveBook } from "../underwriter/book.js";
import { BUYERS } from "../demo/buyers.js";
import { runBuyer } from "../demo/agents.js";
import { bindLoan, prepareLoanFork, replayLoan, replayDepegClaim } from "../keeper/keeper.js";
import { stopFork } from "../keeper/fork.js";
import { txLink } from "../hedera/client.js";
import { agentRegistry, identityLinks, registrationFile, reputation } from "../identity/erc8004.js";
import { admit, left, started, finished, LIMITS } from "../human/limits.js";
import { readiness, ACCOUNT_ID } from "../human/account.js";
import { memoFor, nowTs, watch, type Incoming, type Watch } from "../human/transfer.js";
import { devWallet, devSign, devAssociate, devTransfer } from "../human/devwallet.js";
import { sendHbar, mirror } from "../hedera/client.js";
import { party } from "../hedera/accounts.js";
import { agentHedera } from "../underwriter/bind.js";
import { walletBundle } from "../wallet/bundle.js";
import { DEMO_TOKEN, askedFor, ledger, markAccount, markWalked, remember, type Who } from "./ledger.js";
import type { Bound } from "../underwriter/bind.js";
import { BUDGET_MESSAGE, HIDE_WORDS, PUBLIC, ipOf, modelCallsLeft, publicInfo, redactEvent, replayEnded, replayWaitS } from "../public.js";
import { isReplaying } from "../keeper/keeper.js";

const decisions = new Map<string, Decision>();
const bound = new Set<string>();
const pinned = new Map<string, bigint>(); // quote id -> premium in tinybars, set at its first 402
const binding = new Set<string>(); // quotes being bound right now: one payment path wins, the other is refused or refunded
const watches = new Map<string, Watch & { lane: string; result?: Bound; refundTx?: string }>(); // plain-transfer payments by quote id
let personSeq = 0;
// Person lanes carry this server run's id (date + 3 random characters), so "you-1" after a restart is not the earlier "you-1" on HCS.
const RUN = `${new Date().toISOString().slice(5, 10).replace("-", "")}${randomUUID().slice(0, 3)}`;
/** A person asking from the page (lanes you-<run>-1, you-<run>-2, ...), as opposed to the demo's buyer agents. */
const isPerson = (d: Decision) => d.buyer.startsWith("you-");

async function pinnedPremium(d: Decision): Promise<bigint> {
  const t = pinned.get(d.id) ?? (await premiumTinybars(d));
  pinned.set(d.id, t);
  return t;
}

/** Writes the policy, one bind at a time, and only once per quote. The account comes from the payment, never from the model. */
function writePolicy(d: Decision, pay: { payer: string; txId?: string; via: "x402" | "transfer" }, account?: { id: string; evm: `0x${string}` }): Promise<Bound> {
  return serially(async () => {
    if (bound.has(d.id) || binding.has(d.id)) throw new Error("this quote is already bound");
    binding.add(d.id);
    try {
      const out = await bind(d, pay, account);
      if (d.recipe!.trigger.kind === "loan-ltv" && !isPerson(d)) await bindLoan(out.policy.serial, d.recipe!.termDays);
      bound.add(d.id);
      if (account) markAccount(d.id, account.id);
      return out;
    } finally {
      binding.delete(d.id);
    }
  });
}

/** A person's account must be able to receive the policy NFT before anything is written. */
async function personAccount(d: Decision, payer: string, tinybars?: bigint): Promise<{ id: string; evm: `0x${string}` } | { error: string; blocker?: string; token?: string }> {
  const r = await readiness(payer, tinybars);
  if (!r.exists || !r.evm) return { error: `account ${payer} not found on the mirror node`, blocker: "no-account" };
  if (!r.associated && !r.autoSlot) return { error: `account ${payer} can't receive the policy NFT yet: link token ${r.token} first`, blocker: "not-associated", token: r.token };
  if (d.recipe?.trigger.kind === "loan-ltv") return { error: "loan rescue cover needs the borrower's rescue authorization; it is only in the scripted showcase" };
  return { id: payer, evm: r.evm };
}

async function refund(lane: string, t: Incoming, tinybars: number, why: string): Promise<string | undefined> {
  try {
    const r = await sendHbar(agentHedera(), party("agent").id, t.from, tinybars / 1e8);
    publish({ lane, kind: "transfer", title: `refunded ${(tinybars / 1e8).toFixed(4)} HBAR to ${t.from}: ${why}`, link: r.link, chain: "hedera" });
    return r.txId;
  } catch (e) {
    publish({ lane, kind: "error", title: `refund of ${(tinybars / 1e8).toFixed(4)} HBAR to ${t.from} failed (${(e as Error).message.slice(0, 120)}); it is owed` });
    return undefined;
  }
}

// One agent account signs every bind: run them one at a time (nonces, capacity reads).
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => undefined);
  return p;
}
export const getDecision = (id: string) => decisions.get(id);
const laneQuote = new Map<string, string>(); // lane -> its latest quote id
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0e1116"/><circle cx="32" cy="32" r="17" fill="none" stroke="#00b368" stroke-width="9"/></svg>`;

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE", ...headers });
  res.end(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export async function quote(buyer: string, request: string, context?: Record<string, unknown>, who: Who = "outside", account?: string): Promise<Decision> {
  const d = await underwrite(buyer, request, context, (s) => publish({ lane: buyer, kind: s.kind, title: s.title, detail: s.detail, link: s.link }));
  decisions.set(d.id, d);
  remember({ id: d.id, lane: buyer, who, request, at: d.at, account });
  laneQuote.set(buyer, d.id);
  await logDecision(d).catch((e) => publish({ lane: buyer, kind: "error", title: `HCS log failed: ${(e as Error).message}` }));
  publish({ lane: buyer, kind: "quote", title: d.verdict === "quote" ? `quote ${d.id} ready` : `refusal ${d.id}`, detail: summary(d) });
  return d;
}

function summary(d: Decision) {
  return {
    id: d.id, buyer: d.buyer, verdict: d.verdict, summary: d.summary, product: d.product, composed: d.composed, recipe: d.recipe, recipeId: d.recipeId,
    checks: d.checks, backtest: d.backtest, floor: d.floor, loading: d.loading, premiumUsd: d.premiumUsd, coverUsd: d.coverUsd, requestedCoverUsd: d.requestedCoverUsd,
    capacity: d.capacity, counter: d.counter, loan: d.loan && { ...d.loan, gapSeries: undefined, gapRecipe: undefined, receipts: undefined }, research: d.research,
    basisRisk: d.basisRisk, model: d.model, paysWhen: d.verdict === "quote" ? paysWhen(d) : null,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(readFileSync(resolve(ROOT, "src/console/index.html")));
    }
    if (req.method === "GET" && url.pathname === "/wallet.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" });
      return res.end(await walletBundle());
    }
    if (req.method === "GET" && url.pathname === "/icon.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return res.end(ICON);
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      // behind nginx and Cloudflare: no buffering, and a comment line every 25 s so idle streams are not cut
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
      const beat = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => clearInterval(beat));
      // public site: people's and outside agents' words are not sent to other viewers (src/public.ts)
      for (const e of past()) res.write(`data: ${JSON.stringify(redactEvent(e))}\n\n`);
      const off = subscribe((e) => res.write(`data: ${JSON.stringify(redactEvent(e))}\n\n`));
      req.on("close", off);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const dep = loadDeployment();
      return json(res, 200, {
        network: config.network, moneyScale: config.moneyScale, model: `${config.modelBackend}:${config.model}`,
        hedera: { topic: dep.topic, topicLink: config.hedera.explorer("topic", dep.topic), policyToken: dep.policyToken, tokenLink: config.hedera.explorer("token", dep.policyToken), factory: dep.factory, template: dep.template },
        identity: dep.identity && {
          ...dep.identity, agentRegistry: agentRegistry(dep.identity.identityRegistry), links: identityLinks(dep.identity),
          reputation: await reputation().catch(() => null),
        },
        person: {
          // a WalletConnect project id is public by design: every dapp ships it to the browser
          walletConnectProjectId: process.env.WALLETCONNECT_PROJECT_ID || null, testWallet: config.network === "local",
          agent: party("agent").id, facilitator: config.hedera.facilitator === "local" ? "local facilitator" : "Blocky402",
          nodeAccountId: config.hedera.nodeAccountId ?? "0.0.3", limits: LIMITS,
        },
        public: publicInfo(),
        reserve: await reserve(), book: await book(), buyers: BUYERS.map((b) => ({ handle: b.handle, name: b.name, request: b.request, board: b.board, account: dep.buyers[b.handle]?.id })),
      });
    }
    // ERC-8004 domain verification: the same registration file the Identity Registry holds on-chain
    if (req.method === "GET" && (url.pathname === "/.well-known/agent-registration.json" || url.pathname === "/api/agent")) {
      const dep = loadDeployment();
      if (!dep.identity) return json(res, 404, { error: "no ERC-8004 identity: run setup" });
      return json(res, 200, registrationFile(dep.identity.agentId, dep.identity.identityRegistry, dep.topic));
    }
    if (req.method === "POST" && url.pathname === "/api/quote") {
      const b = await body(req);
      // our demo agents carry this process's token; any other caller is an outside agent, whatever handle it sends
      const who: Who = req.headers["x-insurable-demo"] === DEMO_TOKEN ? "ours" : "outside";
      const handle = String(b.buyer ?? "anonymous").slice(0, 60), request = String(b.request ?? "");
      if (PUBLIC && who === "outside") {
        // the public site: outside agents share the people's limits (per caller, per IP, global) and the day's model budget
        if (modelCallsLeft() < 1) return json(res, 429, { error: BUDGET_MESSAGE() });
        const v = admit({ request, session: `agent:${handle}`, ip: ipOf(req) });
        if (!v.ok) return json(res, v.status, { error: v.why, retryInS: v.retryInS });
        started();
        try {
          publish({ lane: handle, kind: "buyer", title: `outside agent "${handle}" asks: "${request.slice(0, 300)}"`, detail: { request: request.slice(0, 600) } });
          return json(res, 200, summary(await quote(handle, request, b.context as Record<string, unknown> | undefined, who)));
        } finally { finished(); }
      }
      if (who === "outside") publish({ lane: handle, kind: "buyer", title: `outside agent "${handle}" asks: "${request.slice(0, 300)}"`, detail: { request: request.slice(0, 600) } });
      const d = await quote(handle, request, b.context as Record<string, unknown> | undefined, who);
      return json(res, 200, summary(d));
    }
    const m = url.pathname.match(/^\/api\/bind\/([\w-]+)$/);
    if (req.method === "POST" && m) {
      const d = decisions.get(m[1]);
      if (!d || d.verdict !== "quote") return json(res, 404, { error: "no such quote" });
      // the HBAR amount is fixed at the first 402: the buyer signs exactly these requirements, and a facilitator rejects any change
      const tinybars = await pinnedPremium(d);
      const r = await requirements(tinybars, `premium for policy quote ${d.id}: ${d.recipe!.title}`);
      const g = await gate(req.headers["payment-signature"] as string | undefined ?? req.headers["x-payment"] as string | undefined, r, url.toString());
      if (!g.verified) {
        publish({ lane: d.buyer, kind: "x402", title: `402: premium ${(Number(tinybars) / 1e8).toFixed(4)} HBAR to ${r.payTo} (the ${usd(d.premiumUsd!)} premium at ${scaleName()})` });
        return json(res, g.status, g.body, g.headers);
      }
      if (bound.has(d.id) || binding.has(d.id)) return json(res, 409, { error: "already bound" });
      let account: { id: string; evm: `0x${string}` } | undefined;
      if (isPerson(d)) {
        // a person's wallet: the NFT and any payout go to the account that signed the payment
        const a = await personAccount(d, g.payer);
        if ("error" in a) return json(res, 409, a); // nothing settled, nothing charged
        account = a;
      }
      publish({ lane: d.buyer, kind: "x402", title: `payment from ${g.payer} verified; binding before settling` });
      // verify -> bind -> settle: if binding fails, the buyer is never charged
      let b: Bound;
      try {
        b = await writePolicy(d, { payer: g.payer, via: "x402" }, account);
      } catch (e) {
        publish({ lane: d.buyer, kind: "error", title: `policy not written, payment not settled: ${(e as Error).message.slice(0, 200)}` });
        return json(res, 409, { error: `policy not written, nothing charged: ${(e as Error).message}` });
      }
      const s = await settle(g.payload, g.req);
      if (!s.ok) {
        publish({ lane: d.buyer, kind: "error", title: `policy #${b.policy.serial} bound but premium ${s.error}` });
        return json(res, 402, { error: s.error, policy: b.policy });
      }
      const txId = (s.settlement as { transaction?: string }).transaction;
      publish({ lane: d.buyer, kind: "x402", title: `premium settled over x402 (${g.payer} → ${r.payTo})`, link: txId ? txLink(txId) : undefined, chain: "hedera" });
      await hcs(d.buyer, { t: "premium", q: d.id, serial: b.policy.serial, via: "x402", paymentTx: txId ?? null, tinybars: Number(tinybars) });
      if (txId) {
        await serially(async () => {
          const bk = await book();
          const p = bk.find((x) => x.serial === b.policy.serial);
          if (p) { p.premiumTx = txId; await saveBook(bk); }
        });
      }
      publish({ lane: d.buyer, kind: "bound", title: `policy #${b.policy.serial} written for ${b.policy.holder}`, detail: { policy: b.policy, links: b.links, premiumTx: txId ? txLink(txId) : null, via: "x402" } });
      return json(res, 200, { policy: b.policy, links: b.links, premiumTx: txId ? txLink(txId) : null }, s.headers);
    }
    // ---------------------------------------------------------------- a person asking from the page
    if (req.method === "POST" && url.pathname === "/api/ask") {
      const b = await body(req);
      const request = String(b.request ?? "").trim();
      const session = String(b.session ?? "").replace(/[^\w-]/g, "").slice(0, 64) || "none";
      const account = typeof b.account === "string" && ACCOUNT_ID.test(b.account) ? b.account : undefined;
      if (modelCallsLeft() < 1) return json(res, 429, { error: BUDGET_MESSAGE() });
      const v = admit({ request, session, ip: ipOf(req), account });
      if (!v.ok) return json(res, v.status, { error: v.why, retryInS: v.retryInS });
      const lane = `you-${RUN}-${++personSeq}`;
      publish({ lane, kind: "buyer", title: `you ask: "${request}"`, detail: { request, account: account ?? null } });
      started();
      // the words go to the model as a request to read; only code checks, caps and the reviewed contract decide what is written
      quote(lane, request, undefined, "person", account)
        .catch((e) => publish({ lane, kind: "error", title: `underwriting failed: ${(e as Error).message.slice(0, 200)}` }))
        .finally(finished);
      return json(res, 202, { lane, left: v.left });
    }
    if (req.method === "GET" && url.pathname === "/api/limits") {
      return json(res, 200, { left: left(String(url.searchParams.get("session") ?? "none")), limits: LIMITS, public: publicInfo() });
    }
    if (req.method === "GET" && url.pathname === "/api/ledger") {
      const l = await ledger();
      // public site: rows and outcomes stay, the words of people and outside agents do not
      if (HIDE_WORDS) l.rows = l.rows.map((r) => (r.who === "ours" ? r : { ...r, request: null, words: r.words === "stored" ? "hidden" : r.words }));
      return json(res, 200, l);
    }
    if (req.method === "GET" && url.pathname === "/api/hcs/recent") {
      // the log as the mirror node has it, so the page shows history after a server restart (the event stream starts empty)
      type Msg = { sequence_number: number; consensus_timestamp: string; message: string; chunk_info?: { initial_transaction_id?: { account_id: string; transaction_valid_start: string } } };
      const r = await mirror<{ messages: Msg[] }>(`/topics/${loadDeployment().topic}/messages?order=desc&limit=40`).catch(() => ({ messages: [] as Msg[] }));
      return json(res, 200, r.messages.reverse().map((m) => {
        let detail: Record<string, unknown> = {};
        try { detail = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { detail = { t: "text" }; }
        const id = m.chunk_info?.initial_transaction_id;
        return { lane: "book", kind: "hcs", title: `HCS #${m.sequence_number}: ${detail.t}`, detail, at: Math.round(Number(m.consensus_timestamp) * 1000), link: id ? txLink(`${id.account_id}@${id.transaction_valid_start}`) : undefined };
      }));
    }
    const pm = url.pathname.match(/^\/api\/policy\/(\d+)\/payment$/);
    if (req.method === "GET" && pm) {
      // how a held policy was paid, from its own HCS entries ("bound", then "premium"): the loan tab shows the agent's x402
      // payment for a policy it already holds. Read-only, from the mirror node, newest first, at most 10 pages.
      type Msg = { sequence_number: number; message: string; chunk_info?: { initial_transaction_id?: { account_id: string; transaction_valid_start: string } } };
      const serial = Number(pm[1]);
      const found: Record<string, { seq: number; link?: string; d: Record<string, unknown> }> = {};
      let path: string | null = `/topics/${loadDeployment().topic}/messages?order=desc&limit=100`;
      for (let i = 0; path && i < 10 && !(found.bound && found.premium); i++) {
        const r: { messages: Msg[]; links?: { next?: string | null } } = await mirror<{ messages: Msg[]; links?: { next?: string | null } }>(path).catch(() => ({ messages: [] }));
        for (const m of r.messages) {
          let d: Record<string, unknown>; try { d = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")); } catch { continue; }
          if ((d.t === "bound" || d.t === "premium") && d.serial === serial && !found[d.t as string]) {
            const id = m.chunk_info?.initial_transaction_id;
            found[d.t as string] = { seq: m.sequence_number, link: id ? txLink(`${id.account_id}@${id.transaction_valid_start}`) : undefined, d };
          }
        }
        path = r.links?.next ? r.links.next.replace(/^\/api\/v1/, "") : null;
      }
      const b = found.bound, p = found.premium;
      if (!b) return json(res, 404, { error: `no HCS bound entry for policy #${serial}` });
      const tx = (p?.d.paymentTx ?? b.d.paymentTx) as string | null | undefined;
      // how it started: the request that wrote this policy, as its agent sent it (words from the local request store; the
      // body is what src/demo/agents.ts posts: buyer, request, context). No keys, no demo token.
      const qid = String(b.d.q ?? ""), a0 = qid ? askedFor(qid) : undefined, a = a0 && (!HIDE_WORDS || a0.who === "ours") ? a0 : undefined, ag = a ? BUYERS.find((x) => x.handle === a.lane) : undefined;
      const asked = a ? { quoteId: qid, at: a.at, who: a.who, request: a.request, endpoint: "/api/quote", body: ag ? { buyer: ag.handle, request: a.request, ...(ag.context ? { context: ag.context } : {}) } : null } : null;
      return json(res, 200, {
        serial, via: b.d.via ?? "x402", payer: b.d.payer, payTo: party("agent").id, facilitator: config.hedera.facilitator === "local" ? "local facilitator" : "Blocky402",
        hbar: p ? Number(p.d.tinybars) / 1e8 : null, paymentTx: tx ? txLink(tx) : null,
        hcs: { bound: { seq: b.seq, link: b.link }, premium: p ? { seq: p.seq, link: p.link } : null }, asked,
      });
    }
    const lm = url.pathname.match(/^\/api\/lane\/([\w-]+)$/);
    if (req.method === "GET" && lm) return json(res, 200, { quote: laneQuote.get(lm[1]) ?? null });
    const qm = url.pathname.match(/^\/api\/quote\/([\w-]+)$/);
    if (req.method === "GET" && qm) {
      const d = decisions.get(qm[1]);
      if (!d) return json(res, 404, { error: "no such quote" });
      return json(res, 200, { ...summary(d), premiumTinybars: d.verdict === "quote" ? (await pinnedPremium(d)).toString() : null, bound: bound.has(d.id) });
    }
    const am = url.pathname.match(/^\/api\/account\/([\d.]+)$/);
    if (req.method === "GET" && am) {
      if (!ACCOUNT_ID.test(am[1])) return json(res, 400, { error: "not a Hedera account id (0.0.x)" });
      const d = url.searchParams.get("quote") ? decisions.get(url.searchParams.get("quote")!) : undefined;
      const t = d && d.verdict === "quote" ? await pinnedPremium(d) : undefined;
      return json(res, 200, { ...(await readiness(am[1], t)), premiumTinybars: t?.toString() ?? null });
    }
    // the fallback: a plain transfer with the quote id as memo (not x402; refunded automatically if the policy can't be written)
    const tm = url.pathname.match(/^\/api\/transfer\/([\w-]+)$/);
    if (tm && req.method === "GET") {
      const w = watches.get(tm[1]);
      if (!w) return json(res, 404, { error: "no transfer expected for this quote" });
      return json(res, 200, { state: w.state, note: w.note, policy: w.result?.policy, links: w.result?.links, refundTx: w.refundTx ? txLink(w.refundTx) : null, expiresAt: w.expiresAt });
    }
    if (tm && req.method === "POST") {
      const d = decisions.get(tm[1]);
      if (!d || d.verdict !== "quote" || !isPerson(d)) return json(res, 404, { error: "no such quote" });
      if (bound.has(d.id)) return json(res, 409, { error: "already bound" });
      const b = await body(req);
      const account = String(b.account ?? "");
      if (!ACCOUNT_ID.test(account)) return json(res, 400, { error: "say which account will send it (0.0.x)" });
      const tinybars = await pinnedPremium(d);
      const a = await personAccount(d, account, tinybars);
      if ("error" in a) return json(res, 409, a);
      const existing = watches.get(d.id);
      if (existing && existing.state === "waiting" && existing.account === account) {
        return json(res, 200, { payTo: existing.payTo, tinybars: tinybars.toString(), hbar: (Number(tinybars) / 1e8).toFixed(8), memo: existing.memo, expiresAt: existing.expiresAt });
      }
      const lane = d.buyer;
      const w: Watch & { lane: string; result?: Bound; refundTx?: string } = {
        quoteId: d.id, account, tinybars, payTo: party("agent").id, memo: memoFor(d.id), since: nowTs(), expiresAt: Date.now() + 15 * 60_000,
        state: "waiting", seen: new Set(), lane,
      };
      watches.set(d.id, w);
      publish({ lane, kind: "transfer", title: `waiting for a plain transfer of ${(Number(tinybars) / 1e8).toFixed(4)} HBAR (the ${usd(d.premiumUsd!)} premium at ${scaleName()}) from ${account} to ${w.payTo}, memo "${w.memo}" (not x402)` });
      watch(w, async (t) => {
        if (t.from !== account) {
          await refund(lane, t, t.tinybars, `sent from ${t.from}, but the quote was asked for ${account}`);
          return "continue";
        }
        if (BigInt(t.tinybars) < tinybars) {
          await refund(lane, t, t.tinybars, `less than the premium of ${(Number(tinybars) / 1e8).toFixed(4)} HBAR`);
          return "continue";
        }
        w.state = "received";
        publish({ lane, kind: "transfer", title: `premium of ${(t.tinybars / 1e8).toFixed(4)} HBAR received from ${t.from} by plain transfer (not x402); writing the policy`, link: txLink(t.sdkTxId), chain: "hedera" });
        try {
          const acct = await personAccount(d, t.from);
          if ("error" in acct) throw new Error(acct.error);
          const out = await writePolicy(d, { payer: t.from, txId: t.sdkTxId, via: "transfer" }, acct);
          w.result = out;
          w.state = "bound";
          const extra = t.tinybars - Number(tinybars);
          if (extra > 0) await refund(lane, t, extra, "paid more than the premium");
          await hcs(lane, { t: "premium", q: d.id, serial: out.policy.serial, via: "transfer", paymentTx: t.sdkTxId, tinybars: Number(tinybars) });
          await serially(async () => {
            const bk = await book();
            const p = bk.find((x) => x.serial === out.policy.serial);
            if (p) { p.premiumTx = t.sdkTxId; await saveBook(bk); }
          });
          publish({ lane, kind: "bound", title: `policy #${out.policy.serial} written for ${t.from}`, detail: { policy: out.policy, links: out.links, premiumTx: txLink(t.sdkTxId), via: "transfer" } });
        } catch (e) {
          w.note = (e as Error).message;
          w.refundTx = await refund(lane, t, t.tinybars, `policy not written: ${w.note.slice(0, 160)}`);
          w.state = w.refundTx ? "refunded" : "failed";
        }
        return "done";
      }, (ww) => publish({ lane, kind: "transfer", title: `no transfer arrived for quote ${ww.quoteId} within 15 minutes; the quote is still open` }));
      return json(res, 200, { payTo: w.payTo, tinybars: tinybars.toString(), hbar: (Number(tinybars) / 1e8).toFixed(8), memo: w.memo, expiresAt: w.expiresAt });
    }
    // ---------------------------------------------------------------- local node only: the test wallet (HashPack can't reach a local node)
    if (url.pathname.startsWith("/api/dev/wallet")) {
      if (config.network !== "local") return json(res, 404, { error: "the test wallet exists only on the local node" });
      if (req.method === "GET" && url.pathname === "/api/dev/wallet") return json(res, 200, await devWallet(url.searchParams.has("fresh")));
      const b = req.method === "POST" ? await body(req) : {};
      if (url.pathname === "/api/dev/wallet/sign") return json(res, 200, { signatureMap: await devSign(String(b.transactionBody ?? "")) });
      if (url.pathname === "/api/dev/wallet/associate") return json(res, 200, { txId: await devAssociate(loadDeployment().policyToken) });
      if (url.pathname === "/api/dev/wallet/transfer") {
        const w = watches.get(String(b.quote ?? ""));
        if (!w) return json(res, 404, { error: "ask for the transfer details first" });
        return json(res, 200, { txId: await devTransfer(w.payTo, w.tinybars, w.memo) });
      }
      return json(res, 404, { error: "not found" });
    }
    const dm = url.pathname.match(/^\/api\/demo\/buyer\/([\w-]+)$/);
    if (req.method === "POST" && dm) {
      // public site: only the borrower's agent, and only to read the policy it holds (it never buys there)
      if (PUBLIC && dm[1] !== "btc-borrower") return json(res, 403, { error: "off on the public site: our buyer agents would write policies from our accounts", recorded: true });
      runBuyer(dm[1], { readOnly: PUBLIC }).catch((e) => publish({ lane: dm[1], kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: dm[1] });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/board") {
      if (PUBLIC) return json(res, 403, { error: "off on the public site: the ten buyer agents would write policies from our accounts; the page shows the recorded run", recorded: true });
      for (const b of BUYERS.filter((x) => x.board)) runBuyer(b.handle).catch((e) => publish({ lane: b.handle, kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: "board" });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/loan/replay") {
      if (isReplaying()) return json(res, 409, { error: "a replay is running: watch it, the next one can start when it ends" });
      const wait = replayWaitS();
      if (wait > 0) return json(res, 429, { error: `the replay rests between runs on the public site: next one in ${wait}s`, retryInS: wait });
      replayLoan().catch((e) => publish({ lane: "keeper", kind: "error", title: (e as Error).message })).finally(() => replayEnded());
      return json(res, 202, { started: "replay" });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/depeg/claim") {
      if (PUBLIC) return json(res, 403, { error: "off on the public site: the claim pays out a live policy; the page shows the recorded claim", recorded: true });
      const p = (await book()).find((x) => x.buyer === "dao-treasury" && x.status === "active");
      if (!p) return json(res, 404, { error: "no active depeg policy" });
      replayDepegClaim(p.contract as `0x${string}`, p.serial, p.recipeId).catch((e) => publish({ lane: "keeper", kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: "depeg claim" });
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    publish({ lane: "server", kind: "error", title: (e as Error).message.slice(0, 300) });
    json(res, 500, { error: (e as Error).message });
  }
});

// an agent that read its quote and declined the price: recorded so the ledger can say "walked away"
subscribe((e) => {
  if (e.kind === "buyer" && /walks away/.test(e.title)) { const q = laneQuote.get(e.lane); if (q) markWalked(q); }
});

server.listen(config.port, process.env.HOST || undefined, async () => {
  publish({ lane: "book", kind: "info", title: `underwriter up on :${config.port} (${config.network}; model ${config.modelBackend}:${config.model}; x402 facilitator ${config.hedera.facilitator}${PUBLIC ? "; public site" : ""})` });
  if (process.env.BASE_RPC_URL) {
    prepareLoanFork().catch((e) => publish({ lane: "keeper", kind: "error", title: `fork: ${(e as Error).message}` }));
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopFork(); server.close(); process.exit(0); });
