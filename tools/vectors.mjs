// Writes test vectors that hold the contracts to the simulator's rule:
//   contracts/test/vectors/decide.json  random account states and what decide() makes of them
//   contracts/test/vectors/replay.json  price paths replayed through Skyfloor, with the simulator's result
// Usage: node tools/vectors.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import S from "../site/sim.js";

const OUT = new URL("../contracts/test/vectors/", import.meta.url);
mkdirSync(OUT, { recursive: true });

let seed = 20261201;
const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a, b, digits = 6) => +(a + (b - a) * rnd()).toFixed(digits);

// An exact decimal string as an 18-decimal integer string, e.g. "12.5" -> "12500000000000000000".
function wad(x) {
  const neg = x < 0, s = Math.abs(x).toFixed(12);
  const [i, f] = s.split(".");
  const digits = (i + f.padEnd(18, "0")).replace(/^0+(?=\d)/, "");
  return (neg && digits !== "0" ? "-" : "") + digits;
}

// decide(): random states, including floors above the account value and positions held the wrong way.
const MIN = 10;
const d = { equity: [], floor: [], top: [], exposure: [], maxLoss: [], startLev: [], cap: [], band: [], lock: [], maxTarget: [], newFloor: [], newTop: [], target: [], trade: [], edge: [] };
for (let n = 0; n < 400; n++) {
  const maxLoss = pick(0.02, 0.6, 4), startLev = pick(0.2, 5, 3), cap = +(startLev + pick(0, 6, 3)).toFixed(3), band = pick(0.02, 0.5, 4);
  const equity = pick(0, 5000), floor = rnd() < 0.15 ? pick(equity, equity * 1.2 + 1) : pick(0, equity);
  const top = rnd() < 0.5 ? pick(equity * 0.6, equity) : pick(equity, equity * 1.5);
  const exposure = rnd() < 0.1 ? pick(-3000, 0) : rnd() < 0.1 ? 0 : pick(0, 15000);
  const lock = rnd() < 0.5;
  const maxTarget = rnd() < 0.3 ? pick(MIN, 8000) : 0; // a deployment's position limit, binding or not
  const r = S.decide(equity, floor, top, exposure, { maxLoss, startLev, cap, band, lock }, MIN, maxTarget);
  const dev = Math.abs(exposure - r.target);
  const edge = (lock && Math.abs(equity - top * (1 + S.LOCK_STEP)) < 1e-6) || (r.target > 0 && (Math.abs(dev - band * r.target) < 1e-6 || Math.abs(dev - MIN) < 1e-6 || Math.abs(r.target - MIN) < 1e-6 || Math.abs(r.target - maxTarget) < 1e-6 && Math.abs(maxTarget - MIN) < 1e-6));
  d.equity.push(wad(equity)); d.floor.push(wad(floor)); d.top.push(wad(top)); d.exposure.push(wad(exposure));
  d.maxLoss.push(wad(maxLoss)); d.startLev.push(wad(startLev)); d.cap.push(wad(cap)); d.band.push(wad(band)); d.lock.push(lock); d.maxTarget.push(wad(maxTarget));
  d.newFloor.push(wad(+r.F.toFixed(9))); d.newTop.push(wad(+r.top.toFixed(9))); d.target.push(wad(+r.target.toFixed(9))); d.trade.push(r.trade); d.edge.push(edge);
}
writeFileSync(new URL("decide.json", OUT), JSON.stringify(d));

// Replays: random price paths, run through the simulator's engine with Skyfloor checking every step.
const scenarios = [
  { id: "longBalanced", dir: 1, plan: { maxLoss: 0.25, startLev: 2, cap: 3, lock: false }, vol: 0.006, drift: 0 },
  { id: "longLockedRally", dir: 1, plan: { maxLoss: 0.2, startLev: 1.5, cap: 4, lock: true }, vol: 0.006, drift: 0.0006 },
  { id: "shortBold", dir: -1, plan: { maxLoss: 0.35, startLev: 3, cap: 5, lock: false }, vol: 0.008, drift: 0.0002 },
  { id: "longCrash", dir: 1, plan: { maxLoss: 0.15, startLev: 1.5, cap: 2, lock: true }, vol: 0.004, drift: -0.002 },
];
const replay = { cases: scenarios.map((s) => s.id), feeRate: wad(0.0008), band: wad(0.2), minOrder: wad(MIN) };
for (const sc of scenarios) {
  const prices = [40];
  for (let i = 1; i < 1500; i++) {
    const step = sc.drift + sc.vol * (rnd() * 2 - 1) * 1.7;
    prices.push(+(prices[i - 1] * (1 + step)).toPrecision(10));
  }
  const flags = new Uint8Array(prices.length); flags[prices.length - 1] = S.CLOSE;
  const path = { price: Float64Array.from(prices), flags, fund: new Float64Array(prices.length), closeIdx: Int32Array.from([prices.length - 1]), times: Float64Array.from([0]), minutes: 1 };
  const r = S.run(path, { kind: "sky", dir: sc.dir, ...sc.plan, band: 0.2, react: "move" }, { cost: 0.0006, fee: 0.0002, start: 1000, minOrder: MIN });
  replay[sc.id] = {
    dir: sc.dir, maxLoss: wad(sc.plan.maxLoss), startLev: wad(sc.plan.startLev), cap: wad(sc.plan.cap), lock: sc.plan.lock,
    prices: prices.map(wad), end: wad(+r.end.toFixed(9)), floor: wad(+r.floorEnd.toFixed(9)), trades: r.trades,
  };
  console.log(`${sc.id}: ${r.trades} trades, ended ${r.end.toFixed(2)}, floor ${r.floorEnd.toFixed(2)}, closest to floor ${r.gap.toFixed(2)}`);
}
writeFileSync(new URL("replay.json", OUT), JSON.stringify(replay));
console.log(`decide: ${d.trade.length} states, ${d.edge.filter(Boolean).length} on an edge`);
