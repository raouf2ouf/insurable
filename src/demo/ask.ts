// Underwrite one demo request from the command line: npx tsx src/demo/ask.ts <buyer-handle>
import { buyer } from "./buyers.js";
import { underwrite } from "../underwriter/pipeline.js";

const b = buyer(process.argv[2] ?? "dao-treasury");
const t0 = Date.now();
const d = await underwrite(b.handle, b.request, b.context, (s) => {
  console.log(`+${((s.at - t0) / 1000).toFixed(1)}s ${s.kind.padEnd(9)} ${s.title}`);
});
console.log(JSON.stringify({
  verdict: d.verdict, product: d.product, recipe: d.recipe && { trigger: d.recipe.trigger.kind, condition: d.recipe.condition, payout: d.recipe.payout, term: d.recipe.termDays },
  cover: d.coverUsd, premium: d.premiumUsd, floor: d.floor?.why, loading: d.loading && { applied: d.loading.applied, note: d.loading.note },
  counter: d.counter, model: d.model,
}, null, 2));
