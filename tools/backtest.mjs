// Every window of the last 180 days, on real Hyperliquid prices: how Skyfloor ended next to a plain
// leveraged position, the same position with a stop at the floor, and 1x.
//
//   node tools/backtest.mjs [days=30] [preset=balanced] [long|short] [--lock]
//
// Windows start every day, on hourly candles (site/data, from tools/fetch-hl.mjs), with Hyperliquid's
// hourly funding and the simulator's costs. Each starts with $1,000. Neighbouring windows overlap, so
// they are not independent samples: read the result as "every month of this period", not a forecast.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const S = createRequire(import.meta.url)(path.join(root, "site", "sim.js"));
const data = path.join(root, "site", "data");
const args = process.argv.slice(2), flags = new Set(args.filter((a) => a.startsWith("--"))), pos = args.filter((a) => !a.startsWith("--"));
const days = Number(pos[0] || 30), preset = pos[1] || "balanced", dir = pos[2] === "short" ? -1 : 1, lock = flags.has("--lock");
if (!S.PRESETS[preset]) throw new Error(`unknown preset ${preset}: ${Object.keys(S.PRESETS).join(", ")}`);
const manifest = JSON.parse(fs.readFileSync(path.join(data, "manifest.json"), "utf8"));
const setup = { dir, ...S.PRESETS[preset], lock }, floor = 1000 * (1 - setup.maxLoss);
const KINDS = [["sky", "Skyfloor"], ["plain", `Plain ${setup.startLev}x`], ["stop", `Plain ${setup.startLev}x, stop at the floor`], ["one", "1x"]];

const q = (a, p) => [...a].sort((x, y) => x - y)[Math.round(p * (a.length - 1))];
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const usd = (x) => "$" + Math.round(x).toLocaleString("en-US");
const share = (n, of) => `${((100 * n) / of).toFixed(1)}%`;

function windows(coin) {
  const set = JSON.parse(fs.readFileSync(path.join(data, `${coin}-1h.json`), "utf8"));
  const funding = JSON.parse(fs.readFileSync(path.join(data, `${coin}-funding.json`), "utf8")).funding;
  const opt = { mmr: 1 / (2 * manifest.maxLeverage[coin]) }, span = 24 * days, out = [];
  for (let a = 0; a + span <= set.candles.length; a += 24) {
    out.push(S.simulate(S.buildPath({ ...set, candles: set.candles.slice(a, a + span) }, funding), setup, opt));
  }
  return out;
}

function report(label, runs) {
  const n = runs.length, end = (k) => runs.map((r) => r[k].end);
  console.log(`\n${label}: ${n} windows`);
  console.log("                                   mean   median      p10    worst  below the floor");
  for (const [k, name] of KINDS) {
    const e = end(k);
    console.log(`${name.padEnd(30)} ${[mean(e), q(e, 0.5), q(e, 0.1), Math.min(...e)].map((x) => usd(x).padStart(8)).join(" ")}  ${share(e.filter((x) => x < floor - 1).length, n)}`);
  }
  const sky = end("sky"), beats = (k) => share(sky.filter((x, i) => x > end(k)[i]).length, n);
  console.log(`Skyfloor ended higher than plain in ${beats("plain")}, than the stop in ${beats("stop")}, than 1x in ${beats("one")}.`);
  console.log(`Plain liquidated in ${share(runs.filter((r) => r.plain.liq >= 0).length, n)}; the stop triggered in ${share(runs.filter((r) => r.stop.stopped).length, n)}; Skyfloor ended out of the market, on its floor, in ${share(runs.filter((r) => S.landedAt(r.sky) >= 0).length, n)}.`);
}

console.log(`${days}-day windows, ${preset}${lock ? " with Lock in gains" : ""}, ${dir > 0 ? "long" : "short"}: $1,000, floor ${usd(floor)}, ${setup.startLev}x at the start, up to ${setup.cap}x`);
const all = [];
for (const coin of manifest.coins) {
  const runs = windows(coin);
  all.push(...runs);
  report(coin, runs);
}
report(`All ${manifest.coins.length} markets`, all);
