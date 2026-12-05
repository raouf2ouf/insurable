// The README's "Uniswap: where it is used" table links exact source lines (the Uniswap prize asks for them). Line numbers drift
// when code moves, so each link is tied here to a piece of text that must sit on that line; this file finds the line again.
//   npx tsx src/tools/code-links.ts          rewrite the README's line numbers from the source
//   npx tsx src/tools/code-links.ts --check  exit 1 if any link points at the wrong line (also run by test/code-links.test.ts)
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");

/** One per link in the table, in the order the links appear. `text` must occur on exactly one line of `file`. */
export const ANCHORS: { file: string; text: string }[] = [
  { file: "contracts/src/RescueRight.sol", text: "function deleverage(" },
  { file: "contracts/src/RescueRight.sol", text: "got += _sell(" },
  { file: "contracts/src/RescueRight.sol", text: "_checkPrice(mp.oracle, collateralIn, got" },
  { file: "contracts/src/RescueRight.sol", text: "revert SoldTooCheap(" },
  { file: "contracts/src/vendor/LiquidatorBase.sol", text: "function _sell(" },
  { file: "contracts/src/vendor/LiquidatorBase.sol", text: "abi.encodeCall(ISwapRouter02.exactInputSingle" },
  { file: "contracts/src/vendor/LiquidatorBase.sol", text: "(ok,) = target.call(data);" },
  { file: "contracts/src/vendor/LiquidatorBase.sol", text: "function _swapV4(" },
  { file: "src/keeper/fork.ts", text: "config.evm.morpho, [SWAP_ROUTER_02" },
  { file: "src/keeper/fork.ts", text: "const SPLIT = [" },
  { file: "src/keeper/fork.ts", text: 'functionName: "quoteExactInputSingle"' },
  { file: "src/keeper/fork.ts", text: "export async function planRescue(" },
  { file: "src/keeper/fork.ts", text: "hops: [{ venue: 0, tokenOut: USDC" },
  { file: "src/keeper/fork.ts", text: 'functionName: "deleverage", args: [MARKET' },
  { file: "contracts/test/ForkReplay.t.sol", text: "LiquidatorBase.Venue.UniV3, USDC, 500" },
  { file: "contracts/test/ForkReplay.t.sol", text: "rescue.deleverage(mp, BORROWER" },
];

const SECTION = /## Uniswap: where it is used\n[\s\S]*?(?=\n## )/;
// [`path#L12`](path#L12) or [`#L12`](path#L12)
const LINK = /\[`([^`]*?)#L(\d+)`\]\(([^)#\s]+)#L(\d+)\)/g;

export function lineOf(file: string, text: string): number {
  const lines = readFileSync(resolve(ROOT, file), "utf8").split("\n");
  const hits = lines.flatMap((l, i) => (l.includes(text) ? [i + 1] : []));
  if (hits.length !== 1) throw new Error(`${file}: "${text}" is on ${hits.length} lines, expected exactly 1`);
  return hits[0];
}

/** The README's links next to where they should point. */
export function audit(readme = readFileSync(resolve(ROOT, "README.md"), "utf8")) {
  const section = readme.match(SECTION)?.[0];
  if (!section) throw new Error("README has no 'Uniswap: where it is used' section");
  const links = [...section.matchAll(LINK)].map((m) => ({ file: m[3], line: Number(m[4]), shown: Number(m[2]) }));
  if (links.length !== ANCHORS.length) throw new Error(`the table has ${links.length} line links, src/tools/code-links.ts has ${ANCHORS.length} anchors`);
  return links.map((l, i) => {
    const a = ANCHORS[i];
    if (a.file !== l.file) throw new Error(`link ${i + 1} is to ${l.file}, its anchor is in ${a.file}`);
    const want = lineOf(a.file, a.text);
    return { ...l, want, text: a.text, ok: l.line === want && l.shown === want };
  });
}

export function rewrite(readme: string): string {
  const found = audit(readme);
  let i = 0;
  return readme.replace(SECTION, (section) => section.replace(LINK, (_m, label: string, _s, file: string) => `[\`${label}#L${found[i].want}\`](${file}#L${found[i++].want})`));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = resolve(ROOT, "README.md");
  const readme = readFileSync(path, "utf8");
  const found = audit(readme);
  for (const f of found) if (!f.ok) console.log(`${f.file}#L${f.line} -> L${f.want}  (${f.text})`);
  if (process.argv.includes("--check")) process.exit(found.every((f) => f.ok) ? 0 : 1);
  writeFileSync(path, rewrite(readme));
  console.log(found.every((f) => f.ok) ? "README links already match the source" : "README links rewritten");
}
