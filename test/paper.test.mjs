// The live paper test's runner, on the recorded 5-minute data: runs that add a little at a time end
// where one run over the same span ends, a repeated run changes nothing, and the results are the
// engine's own on those candles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = path.join(root, "site", "data");
const S = createRequire(import.meta.url)(path.join(root, "site", "sim.js"));
const have = existsSync(path.join(data, "HYPE-5m.json")) && existsSync(path.join(data, "manifest.json"));
const MIN = 60_000;

function setup(startMs) {
  const dir = mkdtempSync(path.join(tmpdir(), "paper-"));
  const config = JSON.parse(readFileSync(path.join(data, "paper", "config.json"), "utf8"));
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ...config, start: new Date(startMs).toISOString() }));
  return dir;
}
const runAt = (dir, nowMs) => execFileSync(process.execPath, [path.join(root, "tools", "paper.mjs"), dir], { env: { ...process.env, PAPER_SOURCE: data, PAPER_NOW: new Date(nowMs).toISOString() } });
const results = (dir) => {
  const r = JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"));
  delete r.updatedAt;
  return r;
};

test("the paper test adds up the same in steps as in one go, and matches the engine", { skip: !have && "no recorded data" }, () => {
  const candles = JSON.parse(readFileSync(path.join(data, "HYPE-5m.json"), "utf8")).candles;
  const end = (candles.at(-1)[0] + 5) * MIN; // the clock just after the last recorded candle closed
  const start = Math.floor((end - 3 * 86_400_000) / (5 * MIN)) * 5 * MIN;

  const steps = setup(start);
  runAt(steps, start + 86_400_000 + 7 * MIN);
  runAt(steps, start + 2 * 86_400_000 + 31 * MIN);
  runAt(steps, end);
  const once = setup(start);
  runAt(once, end);
  assert.deepEqual(results(steps), results(once));
  runAt(once, end);
  assert.deepEqual(results(once), results(steps), "running again changes nothing");

  const r = results(once);
  for (const coin of ["HYPE", "BTC", "ETH", "SOL"]) {
    assert.equal(r.candles[coin], 3 * 288, `${coin}: three days of 5-minute candles`);
    assert.equal(r.gaps[coin], 0);
  }
  assert.equal(r.plans.length, 16);

  // the same numbers straight from the engine
  const stored = JSON.parse(readFileSync(path.join(once, "HYPE-5m.json"), "utf8"));
  const funding = JSON.parse(readFileSync(path.join(once, "HYPE-funding.json"), "utf8")).funding;
  const config = JSON.parse(readFileSync(path.join(once, "config.json"), "utf8"));
  const lev = JSON.parse(readFileSync(path.join(data, "manifest.json"), "utf8")).maxLeverage.HYPE;
  const direct = S.simulate(S.buildPath(stored, funding), config.plans[1], { mmr: 1 / (2 * lev), cost: config.cost, fee: config.fee });
  const plan = r.plans.find((p) => p.coin === "HYPE" && p.id === "balanced-long");
  assert.equal(plan.sky.end, Math.round(direct.sky.end * 100) / 100);
  assert.equal(plan.plain.end, Math.round(direct.plain.end * 100) / 100);
  assert.equal(plan.sky.trades, direct.sky.trades);
  assert.ok(plan.curve.t.length >= 12, "a curve point every six hours");
  assert.equal(plan.curve.sky.at(-1), plan.sky.end);
});

test("before the start there is nothing to run", { skip: !have && "no recorded data" }, () => {
  const dir = setup(Date.UTC(2030, 0, 1));
  runAt(dir, Date.UTC(2029, 11, 31));
  const r = results(dir);
  assert.equal(r.plans.length, 0);
  assert.equal(r.through, null);
});
