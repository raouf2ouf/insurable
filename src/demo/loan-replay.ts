// Runs the loan showcase on its own: fork Base the block before the crossing, bind the rescue right, replay the real rounds,
// let the keeper rescue, then replay to the real liquidation price and try an outside liquidation. npx tsx src/demo/loan-replay.ts
import { authorizeAsBorrower, executeRescue, loadRounds, loanPosition, ltvBps, planRescue, pushRound, setCover, setupLoanDemo, startFork, stopFork, tryOutsideLiquidation } from "../keeper/fork.js";
import { RESCUE } from "../underwriter/loan.js";

const { rounds, crossedBlock } = loadRounds();
const t0 = Date.now();
const log = (m: string) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${m}`);
const time = (t: number) => new Date(t * 1000).toISOString().slice(11, 19);
const btc = (a: string) => `$${(Number(a) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

try {
  await startFork(crossedBlock - 1);
  log(`fork of Base at block ${crossedBlock - 1}`);
  const demo = await setupLoanDemo();
  log(`rescue contract ${demo.rescue}; LTV ${(await ltvBps(demo.rescue)) / 100}% at ${btc(rounds[0].answer)} (${time(rounds[0].updatedAt)} UTC)`);
  await authorizeAsBorrower(demo.rescue);
  await setCover(demo.rescue, 1, 7);
  log("borrower authorized the rescue contract; agent registered the cover (trigger 80%, end between 68% and 76%, fee 0.5%, max slippage 3%)");

  let rescued = false;
  for (const r of rounds.slice(1)) {
    await pushRound(r);
    const ltv = (await ltvBps(demo.rescue)) / 100;
    if (!rescued && ltv >= RESCUE.triggerLtv) {
      log(`${time(r.updatedAt)} UTC BTC ${btc(r.answer)}: LTV ${ltv}%, past the ${RESCUE.triggerLtv}% trigger`);
      const plan = await planRescue();
      log(`plan: repay ${(Number(plan.repay) / 1e6).toFixed(0)} USDC, sell ${(Number(plan.sell) / 1e8).toFixed(4)} cbBTC 60/40 over the 0.05% and 0.3% pools, quoted loss ${plan.lossBps / 100}%`);
      const res = await executeRescue(demo.rescue, plan);
      log(`RESCUED tx ${res.hash}: LTV ${ltv}% -> ${res.ltvAfter / 100}%, agent fee ${(Number(res.fee) / 1e6).toFixed(0)} USDC`);
      rescued = true;
    }
  }
  const last = rounds[rounds.length - 1];
  const p = await loanPosition();
  log(`${time(last.updatedAt)} UTC BTC ${btc(last.answer)} (the real loan was liquidated at 12:55:28): our loan LTV ${(await ltvBps(demo.rescue)) / 100}%, debt ${(Number(p.debt) / 1e6).toFixed(0)} USDC`);
  log(`outside liquidator: ${JSON.stringify(await tryOutsideLiquidation())}`);
} finally {
  stopFork();
}
