// Builds the page's wallet code (src/wallet/browser.ts) into one browser script, once per server start, served at /wallet.js.
// No build step to remember and nothing generated in git; esbuild takes about a second.
import { build } from "esbuild";
import { resolve } from "node:path";
import { ROOT } from "../config.js";

let cached: Promise<string> | null = null;

export function walletBundle(): Promise<string> {
  cached ??= build({
    entryPoints: [resolve(ROOT, "src/wallet/browser.ts")],
    bundle: true,
    format: "iife",
    globalName: "InsurableWallet",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
    inject: [resolve(ROOT, "src/wallet/shims.ts")],
  }).then((r) => r.outputFiles[0].text).catch((e) => {
    cached = null;
    throw e;
  });
  return cached;
}

// `npx tsx src/wallet/bundle.ts` prints the bundle size: a quick check that it builds
if (process.argv[1]?.endsWith("bundle.ts")) {
  walletBundle().then((s) => console.log(`wallet.js: ${(s.length / 1024).toFixed(0)} KB`)).catch((e) => { console.error(e.message); process.exit(1); });
}
