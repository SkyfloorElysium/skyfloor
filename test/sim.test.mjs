import { test } from "node:test";
import assert from "node:assert/strict";
import S from "../site/sim.js";

const T0 = 1440 * 20000; // a UTC midnight, in minutes since epoch

// Candles that move from prices[i] to prices[i + 1].
function series(prices, minutes = 60) {
  const out = [];
  for (let i = 0; i + 1 < prices.length; i++) {
    const o = prices[i], c = prices[i + 1];
    out.push([T0 + i * minutes, o, Math.max(o, c), Math.min(o, c), c]);
  }
  return { coin: "TEST", interval: `${minutes}m`, minutes, candles: out };
}

// Geometric random walk with intrabar highs and lows.
function walk(seed, n, minutes, dailyVol, dailyDrift = 0) {
  let a = seed >>> 0;
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const sub = 12, dt = minutes / 1440 / sub;
  let p = 100;
  const candles = [];
  for (let i = 0; i < n; i++) {
    const o = p; let h = p, l = p;
    for (let j = 0; j < sub; j++) {
      p *= Math.exp(dailyDrift * dt + dailyVol * Math.sqrt(dt) * gauss());
      h = Math.max(h, p); l = Math.min(l, p);
    }
    candles.push([T0 + i * minutes, o, h, l, p]);
  }
  return { coin: "TEST", interval: `${minutes}m`, minutes, candles };
}

const flatFunding = (set, r) => set.candles.map(([t]) => [(t + set.minutes) / 60, r]).filter(([h]) => Number.isInteger(h));
const balanced = { maxLoss: 0.25, startLev: 2, cap: 3 };
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} != ${b}`);

test("the path never moves more than one step at a time and ends on each close", () => {
  const set = series([100, 110, 95, 95, 120, 60]);
  const path = S.buildPath(set, []);
  for (let i = 1; i < path.price.length; i++) {
    assert.ok(Math.abs(Math.log(path.price[i] / path.price[i - 1])) <= Math.log(1.002) + 1e-12);
  }
  set.candles.forEach((c, k) => {
    assert.equal(path.price[path.closeIdx[k]], c[4]);
    assert.ok(path.flags[path.closeIdx[k]] & S.CLOSE);
  });
  assert.equal(path.price[0], 100);
});

test("up candles dip to the low first, down candles reach the high first", () => {
  const up = { minutes: 60, candles: [[T0, 100, 104, 98, 103]] };
  const pu = S.buildPath(up, [], 0.002).price;
  const iLow = pu.indexOf(98), iHigh = pu.indexOf(104);
  assert.ok(iLow > 0 && iHigh > iLow);
  const down = { minutes: 60, candles: [[T0, 100, 104, 98, 99]] };
  const pd = S.buildPath(down, [], 0.002).price;
  assert.ok(pd.indexOf(104) < pd.indexOf(98));
});

test("hour and day ends are flagged and carry the hour's funding rate", () => {
  const set = series(Array.from({ length: 97 }, () => 100), 15); // one day of 15m candles
  const path = S.buildPath(set, flatFunding(set, 0.0001));
  let hours = 0, days = 0;
  for (let i = 0; i < path.flags.length; i++) {
    if (path.flags[i] & S.HOUR) { hours++; assert.equal(path.fund[i], 0.0001); }
    if (path.flags[i] & S.DAY) days++;
  }
  assert.equal(hours, 24);
  assert.equal(days, 1);
});

test("1x long and 1x short pay entry costs and follow the price", () => {
  const up = S.buildPath(series([100, 120, 150]), []);
  const long = S.run(up, { kind: "plain", dir: 1, lev: 1 });
  close(long.end, 1000 - 0.6 + 500);
  const down = S.buildPath(series([100, 80, 50]), []);
  const short = S.run(down, { kind: "plain", dir: -1, lev: 1 });
  close(short.end, 1000 - 0.6 + 500);
});

test("funding is charged to longs and paid to shorts every hour", () => {
  const set = series(Array.from({ length: 101 }, () => 100));
  const path = S.buildPath(set, flatFunding(set, 0.0001));
  const long = S.run(path, { kind: "plain", dir: 1, lev: 1 });
  const short = S.run(path, { kind: "plain", dir: -1, lev: 1 });
  close(long.funding, 10);
  close(long.end, 1000 - 0.6 - 10);
  close(short.end, 1000 - 0.6 + 10);
});

test("equity always equals start + price PnL - costs - fees - funding", () => {
  for (const seed of [1, 2, 3]) {
    const set = walk(seed, 24 * 60, 60, 0.05);
    const path = S.buildPath(set, flatFunding(set, 0.00002));
    const r = S.simulate(path, { ...balanced, lock: seed === 2 });
    for (const x of Object.values(r)) {
      if (x.liq >= 0) continue;
      close(x.end, x.start + x.pnl - x.costs - x.fees - x.funding, 1e-9);
      assert.ok(Number.isFinite(x.end) && x.trades >= 1);
    }
    assert.equal(r.sky.fees > 0, true);
    assert.equal(r.plain.fees, 0);
  }
});

test("a plain leveraged position is liquidated in a deep drop and keeps what is left", () => {
  const path = S.buildPath(series([100, 90, 80, 70, 60, 70, 100]), []);
  const r = S.run(path, { kind: "plain", dir: 1, lev: 3 }, { mmr: 0.05 });
  assert.ok(r.liq >= 0);
  assert.ok(r.end > 0 && r.end < 150, `left ${r.end}`);
  assert.equal(r.eq[r.eq.length - 1], r.end); // nothing changes after liquidation
});

test("reacting to every move keeps Skyfloor above its floor through a 60% crash", () => {
  const prices = [100]; for (let i = 0; i < 20; i++) prices.push(prices.at(-1) * 0.955);
  const path = S.buildPath(series(prices), []);
  const r = S.run(path, { kind: "sky", dir: 1, ...balanced, react: "move" });
  assert.equal(r.floorStart, 750);
  assert.ok(r.gap > 0, `went ${-r.gap} below the floor`);
  assert.ok(r.end > 750 && r.end < 1000);
  assert.equal(r.lev[r.lev.length - 1], 0); // the parachute is out
});

test("checking once a day lets the same crash punch through the floor", () => {
  const prices = Array.from({ length: 25 }, () => 100); // day 1 flat
  for (let i = 0; i < 8; i++) prices.push(prices.at(-1) * 0.956); // day 2: -30% in 8 hours
  while (prices.length < 49) prices.push(prices.at(-1));
  const path = S.buildPath(series(prices), []);
  const daily = S.run(path, { kind: "sky", dir: 1, ...balanced, react: "day" });
  const fast = S.run(path, { kind: "sky", dir: 1, ...balanced, react: "move" });
  assert.ok(daily.gap < -250, `daily gap ${daily.gap}`);
  assert.ok(fast.gap > 0);
  assert.ok(fast.end > daily.end + 300);
});

test("in a rally leverage climbs to the cap and beats 1x", () => {
  const prices = [100]; for (let i = 0; i < 40; i++) prices.push(prices.at(-1) * 1.02);
  const path = S.buildPath(series(prices), []);
  const r = S.simulate(path, balanced);
  const maxLev = Math.max(...r.sky.lev);
  assert.ok(maxLev > 2.9 && maxLev <= 3 * 1.2 + 1e-9, `max leverage ${maxLev}`);
  assert.ok(r.sky.end > r.one.end * 1.3);
});

test("locking gains raises the floor with new highs", () => {
  const prices = [100]; for (let i = 0; i < 25; i++) prices.push(prices.at(-1) * 1.02);
  for (let i = 0; i < 30; i++) prices.push(prices.at(-1) * 0.96);
  const path = S.buildPath(series(prices), []);
  const locked = S.run(path, { kind: "sky", dir: 1, ...balanced, lock: true });
  const open = S.run(path, { kind: "sky", dir: 1, ...balanced, lock: false });
  assert.ok(locked.floorEnd > 1000, `floor ${locked.floorEnd}`);
  assert.ok(locked.end >= locked.floorEnd);
  assert.ok(locked.end > open.end);
});

test("a short Skyfloor profits from a fall and is protected in a squeeze", () => {
  const fall = [100]; for (let i = 0; i < 20; i++) fall.push(fall.at(-1) * 0.98);
  const rf = S.run(S.buildPath(series(fall), []), { kind: "sky", dir: -1, ...balanced });
  assert.ok(rf.end > 1300);
  const squeeze = [100]; for (let i = 0; i < 20; i++) squeeze.push(squeeze.at(-1) * 1.05);
  const rs = S.run(S.buildPath(series(squeeze), []), { kind: "sky", dir: -1, ...balanced });
  assert.ok(rs.gap > 0 && rs.end > 750);
});

test("the floor holds on volatile random paths when Skyfloor reacts to every move", () => {
  for (let seed = 10; seed < 30; seed++) {
    const set = walk(seed, 24 * 30, 60, 0.08);
    const path = S.buildPath(set, flatFunding(set, 0.00003));
    for (const setup of [{ maxLoss: 0.1, startLev: 1.5, cap: 2 }, balanced, { maxLoss: 0.35, startLev: 3, cap: 5 }]) {
      const r = S.run(path, { kind: "sky", dir: seed % 2 ? 1 : -1, ...setup, lock: seed % 3 === 0 });
      assert.ok(r.gap > -0.5, `seed ${seed}: ${r.gap}`);
      assert.equal(r.liq, -1);
    }
  }
});

test("worst move between checks and the landing candle", () => {
  const prices = Array.from({ length: 25 }, () => 100);
  for (let i = 0; i < 8; i++) prices.push(prices.at(-1) * 0.956);
  while (prices.length < 49) prices.push(prices.at(-1));
  const path = S.buildPath(series(prices), []);
  const day = S.worstMove(path, "day", 1), hour = S.worstMove(path, "hour", 1), move = S.worstMove(path, "move", 1);
  assert.ok(Math.abs(day.worst - (1 - 0.956 ** 8)) < 1e-9, `day ${day.worst}`);
  assert.ok(Math.abs(hour.worst - 0.044) < 1e-9, `hour ${hour.worst}`);
  assert.ok(move.worst <= 0.002 + 1e-12);
  assert.equal(day.at, 31);
  assert.equal(S.worstMove(path, "day", -1).worst, 0);
  const crash = [100]; for (let i = 0; i < 20; i++) crash.push(crash.at(-1) * 0.955);
  const r = S.run(S.buildPath(series(crash), []), { kind: "sky", dir: 1, ...balanced });
  const k = S.landedAt(r);
  assert.ok(k > 0 && r.lev[k] === 0 && r.lev[k - 1] > 0);
  assert.equal(S.landedAt(S.run(path, { kind: "sky", dir: 1, ...balanced })), -1);
});

test("reshuffled histories are made of whole days of the real one", () => {
  const set = walk(9, 24 * 5, 60, 0.05);
  const path = S.buildPath(set, flatFunding(set, 0.00001));
  const blocks = S.blocksOf(path, 1440);
  assert.equal(blocks.length, 5);
  assert.equal(blocks[0][0], 1);
  for (let j = 1; j < blocks.length; j++) assert.equal(blocks[j][0], blocks[j - 1][1] + 1);
  assert.equal(blocks.at(-1)[1], path.price.length - 1);

  const same = S.reshuffle(path, blocks, () => 0); // always the first day
  const day = blocks[0], dayMove = path.price[day[1]] / path.price[day[0] - 1];
  assert.equal(same.closeIdx.length, 24 * 5);
  close(same.price[same.price.length - 1], path.price[0] * dayMove ** 5, 1e-9);
  let hours = 0, days = 0;
  for (const f of same.flags) { if (f & S.HOUR) hours++; if (f & S.DAY) days++; }
  assert.equal(hours, 120);
  assert.equal(days, 5);

  const a = S.reshuffle(path, blocks, S.rng(42)), b = S.reshuffle(path, blocks, S.rng(42));
  assert.deepEqual(Array.from(a.price), Array.from(b.price)); // same seed, same history
  assert.notDeepEqual(Array.from(a.price), Array.from(S.reshuffle(path, blocks, S.rng(43)).price));
  const o = S.outcome(a, { dir: 1, ...balanced }, {});
  for (const k of ["sky", "plain", "token", "one"]) assert.ok(Number.isFinite(o[k]) && o[k] >= 0);
  assert.ok(o.sky >= 750 - 1 || o.skyBelow);
});

test("the live view plays the same plan as the simulation, step by step", () => {
  const set = walk(11, 24 * 20, 60, 0.06);
  const path = S.buildPath(set, flatFunding(set, 0.00002));
  for (const setup of [{ dir: 1, ...balanced, lock: true }, { dir: -1, maxLoss: 0.3, startLev: 3, cap: 5 }]) {
    const r = S.run(path, { kind: "sky", ...setup, react: "move" });
    const lv = S.live(path, setup);
    const events = [];
    while (!lv.done()) events.push(...lv.advance(997));
    close(lv.state.E, r.end, 1e-12);
    assert.equal(lv.state.trades, r.trades);
    assert.equal(events.filter((e) => e.kind !== "floor").length, r.trades);
    assert.equal(events[0].kind, "open");
    assert.equal(lv.state.k, set.candles.length);
  }
});

test("the live view says at which prices the rule acts next", () => {
  const path = S.buildPath(series([100, 100]), []);
  const lv = S.live(path, { dir: 1, ...balanced });
  lv.advance(1); // opens 20 coins at $100, paying the costs and Skyfloor's fee on $2,000
  const E0 = 1000 - 2000 * (S.DEFAULTS.cost + S.DEFAULTS.fee), t = lv.triggers();
  // It trims once the position is 20% over target: 20P = 1.2 x 8 x (E0 + 20(P - 100) - 750)
  close(t.down, (9.6 * (2750 - E0)) / 172, 1e-6);
  // and adds once it is 20% under: 20P = 0.8 x 8 x (E0 + 20(P - 100) - 750)
  close(t.up, (6.4 * (2750 - E0)) / 108, 1e-6);
});

test("a stop at the floor closes the plain position once and for all", () => {
  const crash = [100]; for (let i = 0; i < 20; i++) crash.push(crash.at(-1) * 0.98);
  const r = S.simulate(S.buildPath(series(crash), []), balanced);
  assert.equal(r.stop.stopped, true);
  assert.ok(r.stop.end < 750 && r.stop.end > 740, `stopped at ${r.stop.end}`);
  assert.equal(r.stop.eq.at(-1), r.stop.end);

  const rally = [100]; for (let i = 0; i < 20; i++) rally.push(rally.at(-1) * 1.02);
  const up = S.simulate(S.buildPath(series(rally), []), balanced);
  assert.equal(up.stop.stopped, false);
  assert.equal(up.stop.end, up.plain.end);

  // A dip deep enough to hit the stop, then a recovery: the stop is out, Skyfloor is still in.
  const dip = [100]; for (let i = 0; i < 8; i++) dip.push(dip.at(-1) * 0.98); for (let i = 0; i < 20; i++) dip.push(dip.at(-1) * 1.02);
  const v = S.simulate(S.buildPath(series(dip), []), balanced);
  assert.equal(v.stop.stopped, true);
  assert.ok(v.sky.end > v.stop.end, `Skyfloor ${v.sky.end} vs stop ${v.stop.end}`);
});

test("helpers: last days, daily volatility, determinism", () => {
  const set = walk(5, 24 * 180, 60, 0.05);
  assert.equal(S.lastDays(set, 90).candles.length, 24 * 90);
  const v = S.dailyVol(set);
  assert.ok(v > 0.04 && v < 0.06, `vol ${v}`);
  const path = S.buildPath(set, []);
  const a = S.simulate(path, balanced), b = S.simulate(path, balanced);
  assert.equal(a.sky.end, b.sky.end);
});

test("180 days of hourly candles simulate quickly", () => {
  const set = walk(7, 24 * 180, 60, 0.06);
  const t = performance.now();
  const path = S.buildPath(set, flatFunding(set, 0.00001));
  const r = S.simulate(path, balanced);
  const ms = performance.now() - t;
  assert.ok(ms < 400, `${ms.toFixed(0)} ms for ${path.price.length} points`);
  assert.equal(r.sky.eq.length, set.candles.length);
});
