// One command for the whole local demo: Hedera local node, one-time setup, contracts, then the server and console.
//   npm run demo              start (or reuse) everything; Ctrl-C stops the server and the node
//   npm run demo -- --keep    leave the Hedera node running on exit (faster restarts)
//   npm run demo:down         stop the Hedera node
// Needs Docker, Foundry, Node 22 and BASE_RPC_URL (an archive RPC for Base) in .env for the loan replay.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ROOT, config } from "../config.js";
import { loadDeployment } from "../hedera/deployments.js";

// Docker Desktop on macOS cannot mount folders it has no privacy permission for (~/Documents, ~/Desktop, iCloud),
// and the node's compose files bind-mount from the package folder. So the package is copied to a folder Docker shares
// by default (the system temp folder) and run from there. HEDERA_LOCAL_DIR overrides it.
const HL_SRC = resolve(ROOT, "node_modules/@hashgraph/hedera-local");
const BASE = process.env.HEDERA_LOCAL_DIR ?? resolve(tmpdir(), "underwriter-hedera-local");
const HL = resolve(BASE, "pkg");
const WORKDIR = resolve(BASE, "work");
const version = (dir: string) => (existsSync(`${dir}/package.json`) ? JSON.parse(readFileSync(`${dir}/package.json`, "utf8")).version : null);

function stagePackage() {
  if (version(HL) === version(HL_SRC)) return;
  log(`copying the local node package to ${HL} (Docker must be able to mount it)`);
  cpSync(HL_SRC, HL, { recursive: true });
}

/** The copied CLI resolves its dependencies from the repo's node_modules. */
function hedera(args: string[]): number {
  return spawnSync(process.execPath, [resolve(HL, "build/index.js"), ...args], {
    stdio: "inherit",
    cwd: HL,
    env: { ...process.env, NODE_PATH: resolve(ROOT, "node_modules") },
  }).status ?? 1;
}
const MIRROR = "http://127.0.0.1:5551/api/v1";
const log = (s: string) => console.log(`[demo] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): number {
  return spawnSync(cmd, args, { stdio: "inherit", cwd: opts.cwd ?? ROOT, env: process.env }).status ?? 1;
}

async function up(url: string, tries = 1): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).ok) return true;
    } catch {
      // not yet
    }
    if (i + 1 < tries) await sleep(2000);
  }
  return false;
}

/**
 * The local node's compose network is 172.27.0.0/16. If another Docker network already holds that range, Docker refuses to
 * create it; then move the node to 10.77.0.0/16 in the package's own files (idempotent, only when the clash exists).
 */
function fixSubnetClash() {
  const nets = spawnSync("docker", ["network", "ls", "--format", "{{.Name}}"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const clash = nets.filter((n) => !/hedera|network-node|mirror|relay/i.test(n)).some((n) => {
    const sub = spawnSync("docker", ["network", "inspect", n, "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"], { encoding: "utf8" }).stdout;
    return sub.includes("172.27.");
  });
  if (!clash) return;
  const files = ["docker-compose.yml", "config.yaml", "compose-network/grafana/datasources/grafana_ds.yml", "compose-network/prometheus/prometheus.yml"];
  let n = 0;
  for (const f of files) {
    const p = resolve(HL, f);
    const s = readFileSync(p, "utf8");
    if (s.includes("172.27.")) { writeFileSync(p, s.replaceAll("172.27.", "10.77.")); n++; }
  }
  log(`another Docker network uses 172.27.0.0/16: local node moved to 10.77.0.0/16 (${n} files patched in node_modules)`);
}

async function startNode() {
  if (await up(`${MIRROR}/network/nodes`)) return log("Hedera local node already running");
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) throw new Error("Docker is not running");
  stagePackage();
  fixSubnetClash();
  mkdirSync(WORKDIR, { recursive: true });
  log("starting the Hedera local node (first start pulls images and takes a few minutes)…");
  // `hedera start` can give up on port 50211 while the containers are still booting; the node then comes up anyway
  const started = hedera(["start", "-d", "--workdir", WORKDIR]) === 0;
  if (!started) log("hedera start reported a failure; waiting to see whether the node comes up anyway…");
  if (!(await up(`${MIRROR}/network/nodes`, started ? 90 : 180))) throw new Error("mirror node did not come up; see the hedera start output above");
  log("Hedera local node up: relay :7546, mirror :5551, explorer http://localhost:8090");
}

/** Setup is needed when the deployment file is missing or points at a topic this node does not have (the node was wiped). */
async function ensureSetup() {
  let ok = false;
  try {
    // entity endpoints, not /messages: that one answers 200 with an empty list for a topic that does not exist
    const d = loadDeployment();
    ok = !!d.identity && (await up(`${MIRROR}/topics/${d.topic}`)) && (await up(`${MIRROR}/contracts/${d.factory}`)) && (await up(`${MIRROR}/contracts/${d.identity.reputationRegistry}`));
  } catch {
    ok = false;
  }
  if (ok) return log(`deployment (topic ${loadDeployment().topic}, factory) found on this node`);
  const book = resolve(ROOT, `.state/book-${config.network}.json`);
  if (existsSync(book)) {
    renameSync(book, `${book.replace(/\.json$/, "")}.stale-${Date.now()}.json`);
    log("moved aside the book of a previous node");
  }
  log("running setup: topic, policy NFT, factory, MockPyth, seed caps, buyer accounts…");
  if (run(resolve(ROOT, "node_modules/.bin/tsx"), ["src/hedera/setup.ts"]) !== 0) throw new Error("setup failed");
  await sleep(5000); // let the mirror node import the new entities
}

function ensureContracts() {
  if (["CoverFactory", "IdentityRegistry", "ReputationRegistry"].every((n) => existsSync(resolve(ROOT, `contracts/out/${n}.sol/${n}.json`)))) return;
  log("building contracts…");
  const home = resolve(process.env.HOME ?? "", ".foundry/bin/forge");
  const forge = process.env.FORGE_BIN ?? (spawnSync("forge", ["--version"], { stdio: "ignore" }).status === 0 ? "forge" : home);
  if (run(forge, ["build"], { cwd: resolve(ROOT, "contracts") }) !== 0) throw new Error("forge build failed");
}

function stopNode() {
  log("stopping the Hedera local node…");
  if (!existsSync(HL)) return log("no staged local node package: nothing to stop");
  hedera(["stop", "--workdir", WORKDIR]);
}

async function main() {
  if (process.argv.includes("--down")) return stopNode();
  if (config.network !== "local") throw new Error("npm run demo is the local demo (NETWORK=local)");
  if (!process.env.BASE_RPC_URL) log("BASE_RPC_URL is not set: the loan replay on the Base fork will not start");
  await startNode();
  ensureContracts();
  await ensureSetup();

  log("starting the server…");
  const server: ChildProcess = spawn(resolve(ROOT, "node_modules/.bin/tsx"), ["src/server/main.ts"], { stdio: "inherit", cwd: ROOT, env: process.env });
  const keep = process.argv.includes("--keep");
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.kill("SIGTERM");
    if (!keep) stopNode();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.on("exit", (code) => { if (!stopping) { log(`server exited (${code})`); shutdown(); } });
  if (await up(`http://127.0.0.1:${config.port}/api/state`, 30)) log(`console: http://localhost:${config.port}`);
}

await main();
