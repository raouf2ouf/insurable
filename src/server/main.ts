// The agent's front door and the console. Buyer agents call POST /api/quote (free) and POST /api/bind/:id (x402: the premium).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, config } from "../config.js";
import { publish, subscribe, past } from "../bus.js";
import { underwrite, type Decision } from "../underwriter/pipeline.js";
import { bind, hcs, logDecision, premiumTinybars } from "../underwriter/bind.js";
import { gate, requirements, settle } from "../x402/index.js";
import { loadDeployment } from "../hedera/deployments.js";
import { book, reserve, saveBook } from "../underwriter/book.js";
import { BUYERS } from "../demo/buyers.js";
import { runBuyer } from "../demo/agents.js";
import { bindLoan, prepareLoanFork, replayLoan, replayDepegClaim } from "../keeper/keeper.js";
import { stopFork } from "../keeper/fork.js";
import { txLink } from "../hedera/client.js";
import { agentRegistry, identityLinks, registrationFile, reputation } from "../identity/erc8004.js";

const decisions = new Map<string, Decision>();
const bound = new Set<string>();
const pinned = new Map<string, bigint>(); // quote id -> premium in tinybars, set at its first 402

// One agent account signs every bind: run them one at a time (nonces, capacity reads).
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => undefined);
  return p;
}
export const getDecision = (id: string) => decisions.get(id);

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE", ...headers });
  res.end(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export async function quote(buyer: string, request: string, context?: Record<string, unknown>): Promise<Decision> {
  const d = await underwrite(buyer, request, context, (s) => publish({ lane: buyer, kind: s.kind, title: s.title, detail: s.detail, link: s.link }));
  decisions.set(d.id, d);
  await logDecision(d).catch((e) => publish({ lane: buyer, kind: "error", title: `HCS log failed: ${(e as Error).message}` }));
  publish({ lane: buyer, kind: "quote", title: d.verdict === "quote" ? `quote ${d.id} ready` : `refusal ${d.id}`, detail: summary(d) });
  return d;
}

function summary(d: Decision) {
  return {
    id: d.id, buyer: d.buyer, verdict: d.verdict, summary: d.summary, product: d.product, composed: d.composed, recipe: d.recipe, recipeId: d.recipeId,
    checks: d.checks, backtest: d.backtest, floor: d.floor, loading: d.loading, premiumUsd: d.premiumUsd, coverUsd: d.coverUsd, requestedCoverUsd: d.requestedCoverUsd,
    capacity: d.capacity, counter: d.counter, loan: d.loan && { ...d.loan, gapSeries: undefined, gapRecipe: undefined, receipts: undefined }, research: d.research,
    basisRisk: d.basisRisk, model: d.model,
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(readFileSync(resolve(ROOT, "src/console/index.html")));
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const e of past()) res.write(`data: ${JSON.stringify(e)}\n\n`);
      const off = subscribe((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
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
      const d = await quote(String(b.buyer ?? "anonymous"), String(b.request ?? ""), b.context as Record<string, unknown> | undefined);
      return json(res, 200, summary(d));
    }
    const m = url.pathname.match(/^\/api\/bind\/([\w-]+)$/);
    if (req.method === "POST" && m) {
      const d = decisions.get(m[1]);
      if (!d || d.verdict !== "quote") return json(res, 404, { error: "no such quote" });
      // the HBAR amount is fixed at the first 402: the buyer signs exactly these requirements, and a facilitator rejects any change
      const tinybars = pinned.get(d.id) ?? (await premiumTinybars(d));
      pinned.set(d.id, tinybars);
      const r = await requirements(tinybars, `premium for policy quote ${d.id}: ${d.recipe!.title}`);
      const g = await gate(req.headers["payment-signature"] as string | undefined ?? req.headers["x-payment"] as string | undefined, r, url.toString());
      if (!g.verified) {
        publish({ lane: d.buyer, kind: "x402", title: `402: premium ${(Number(tinybars) / 1e8).toFixed(4)} HBAR to ${r.payTo}` });
        return json(res, g.status, g.body, g.headers);
      }
      if (bound.has(d.id)) return json(res, 409, { error: "already bound" });
      publish({ lane: d.buyer, kind: "x402", title: `payment from ${g.payer} verified; binding before settling` });
      // verify -> bind -> settle: if binding fails, the buyer is never charged
      const b = await serially(async () => {
        const out = await bind(d, { payer: g.payer });
        if (d.recipe!.trigger.kind === "loan-ltv") await bindLoan(out.policy.serial, d.recipe!.termDays);
        return out;
      });
      bound.add(d.id);
      const s = await settle(g.payload, g.req);
      if (!s.ok) {
        publish({ lane: d.buyer, kind: "error", title: `policy #${b.policy.serial} bound but premium ${s.error}` });
        return json(res, 402, { error: s.error, policy: b.policy });
      }
      const txId = (s.settlement as { transaction?: string }).transaction;
      publish({ lane: d.buyer, kind: "x402", title: `premium settled over x402 (${g.payer} → ${r.payTo})`, link: txId ? txLink(txId) : undefined, chain: "hedera" });
      await hcs(d.buyer, { t: "premium", q: d.id, serial: b.policy.serial, x402: txId ?? null, tinybars: Number(tinybars) });
      if (txId) {
        await serially(async () => {
          const bk = await book();
          const p = bk.find((x) => x.serial === b.policy.serial);
          if (p) { p.premiumTx = txId; await saveBook(bk); }
        });
      }
      return json(res, 200, { policy: b.policy, links: b.links }, s.headers);
    }
    const dm = url.pathname.match(/^\/api\/demo\/buyer\/([\w-]+)$/);
    if (req.method === "POST" && dm) {
      runBuyer(dm[1]).catch((e) => publish({ lane: dm[1], kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: dm[1] });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/board") {
      for (const b of BUYERS.filter((x) => x.board)) runBuyer(b.handle).catch((e) => publish({ lane: b.handle, kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: "board" });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/loan/replay") {
      const p = (await book()).find((x) => x.buyer === "btc-borrower" && x.status === "active");
      replayLoan(p?.serial ?? 0).catch((e) => publish({ lane: "keeper", kind: "error", title: (e as Error).message }));
      return json(res, 202, { started: "replay" });
    }
    if (req.method === "POST" && url.pathname === "/api/demo/depeg/claim") {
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

server.listen(config.port, async () => {
  publish({ lane: "book", kind: "info", title: `underwriter up on :${config.port} (${config.network}; model ${config.modelBackend}:${config.model}; x402 facilitator ${config.hedera.facilitator})` });
  if (process.env.BASE_RPC_URL) {
    prepareLoanFork().catch((e) => publish({ lane: "keeper", kind: "error", title: `fork: ${(e as Error).message}` }));
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopFork(); server.close(); process.exit(0); });
