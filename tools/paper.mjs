// The live paper test. Every plan in <dir>/config.json started with $1,000 at the config's start and runs
// on Hyperliquid's real 5-minute prices from then on, with the config's costs and Hyperliquid's hourly
// funding, through the same engine as the simulator. Each run appends the candles and funding since the
// last one to <dir>/{COIN}-5m.json and {COIN}-funding.json, then recomputes <dir>/results.json from the
// start. Hyperliquid serves the latest 5000 candles, about 17 days of 5-minute ones, so a run can be
// missed for two weeks without a gap.
//
//   node tools/paper.mjs [dir=site/data/paper]
//
// For tests: PAPER_SOURCE=<a site/data-style directory> reads candles, funding and max leverage from its
// files instead of Hyperliquid, and PAPER_NOW=<ISO time> stands in for the clock.
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const S = createRequire(import.meta.url)(path.join(root, "site", "sim.js"));
const DIR = process.argv[2] || path.join(root, "site", "data", "paper");
const API = "https://api.hyperliquid.xyz/info";
const MIN = 60_000, STEP = 5 * MIN, HOUR = 60 * MIN;
const CURVE_EVERY = 72; // candles between curve points: six hours

const read = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cents = (x) => Math.round(x * 100) / 100;

const config = read(path.join(DIR, "config.json"));
if (!config) throw new Error(`no config.json in ${DIR}`);
const start = Date.parse(config.start);
const now = process.env.PAPER_NOW ? Date.parse(process.env.PAPER_NOW) : Date.now();
const lastClosed = Math.floor(now / STEP) * STEP - STEP; // open time of the last finished 5-minute candle

async function info(body) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (r.ok) return r.json();
      console.warn(`HTTP ${r.status} for ${body.type}, retrying`);
    } catch (e) {
      console.warn(`${e.message} for ${body.type}, retrying`);
    }
    await sleep(1500 * (i + 1));
  }
  throw new Error(`Hyperliquid kept failing for ${JSON.stringify(body)}`);
}

// Where prices come from. Candles are [open time in minutes, open, high, low, close]; funding is
// [hours since epoch, rate], positive rates paid by longs.
const local = process.env.PAPER_SOURCE;
const source = local
  ? {
      candles: async (coin, from, to) => read(path.join(local, `${coin}-5m.json`)).candles.filter(([t]) => t * MIN >= from && t * MIN <= to),
      funding: async (coin, from, to) => read(path.join(local, `${coin}-funding.json`)).funding.filter(([h]) => h * HOUR >= from && h * HOUR <= to),
      maxLeverage: async () => read(path.join(local, "manifest.json")).maxLeverage,
    }
  : {
      async candles(coin, from, to) {
        const raw = await info({ type: "candleSnapshot", req: { coin, interval: "5m", startTime: from, endTime: to } });
        return raw.map((c) => [Math.round(c.t / MIN), +c.o, +c.h, +c.l, +c.c]).filter((c) => c.slice(1).every((x) => Number.isFinite(x) && x > 0));
      },
      async funding(coin, from, to) {
        const out = [];
        for (let t = from, page = 0; t <= to && page < 40; page++) {
          const rows = await info({ type: "fundingHistory", coin, startTime: t, endTime: to });
          for (const f of rows) out.push([Math.round(f.time / HOUR), +f.fundingRate]);
          if (rows.length < 500) break;
          t = rows.at(-1).time + 1;
          await sleep(300);
        }
        return out;
      },
      async maxLeverage() {
        const meta = await info({ type: "meta" });
        return Object.fromEntries(meta.universe.filter((u) => config.coins.includes(u.name)).map((u) => [u.name, u.maxLeverage]));
      },
    };

const merge = (old, rows) => [...new Map([...old, ...rows].map((r) => [r[0], r])).values()].sort((a, b) => a[0] - b[0]);

function summary(r) {
  return { end: cents(r.end), low: cents(r.low), trades: r.trades, liquidated: r.liq >= 0, stopped: !!r.stopped, funding: cents(r.funding), costs: cents(r.costs + r.fees) };
}

const results = { start: config.start, updatedAt: new Date(now).toISOString(), through: null, maxLeverage: {}, candles: {}, gaps: {}, plans: [] };
if (lastClosed >= start) {
  results.maxLeverage = await source.maxLeverage();
  for (const coin of config.coins) {
    const cFile = path.join(DIR, `${coin}-5m.json`), fFile = path.join(DIR, `${coin}-funding.json`);
    const stored = read(cFile, { coin, interval: "5m", minutes: 5, candles: [] });
    const from = stored.candles.length ? (stored.candles.at(-1)[0] + 5) * MIN : start;
    if (from <= lastClosed) {
      const fresh = (await source.candles(coin, from, lastClosed + STEP - 1)).filter(([t]) => t * MIN >= start && t * MIN <= lastClosed);
      stored.candles = merge(stored.candles, fresh);
    }
    const storedF = read(fFile, { coin, funding: [] });
    const fFrom = storedF.funding.length ? (storedF.funding.at(-1)[0] + 1) * HOUR : start;
    if (fFrom <= now) storedF.funding = merge(storedF.funding, (await source.funding(coin, fFrom, now)).filter(([h]) => h * HOUR >= start));
    write(cFile, stored);
    write(fFile, storedF);

    const c = stored.candles;
    let gaps = 0;
    for (let i = 1; i < c.length; i++) if (c[i][0] - c[i - 1][0] !== 5) gaps++;
    results.gaps[coin] = gaps;
    results.candles[coin] = c.length;
    console.log(`${coin}: ${c.length} candles since the start, ${gaps} gaps, ${storedF.funding.length} funding hours`);
    if (!c.length) continue;
    const through = new Date((c.at(-1)[0] + 5) * MIN).toISOString();
    if (!results.through || through < results.through) results.through = through;

    const pathOf = S.buildPath(stored, storedF.funding);
    const opt = { mmr: 1 / (2 * results.maxLeverage[coin]), cost: config.cost, fee: config.fee };
    for (const plan of config.plans) {
      const r = S.simulate(pathOf, plan, opt);
      const K = r.sky.eq.length, curve = { t: [], sky: [], plain: [], one: [], floor: [] };
      for (let k = 0; k < K; k += CURVE_EVERY) addPoint(k);
      if ((K - 1) % CURVE_EVERY) addPoint(K - 1);
      function addPoint(k) {
        curve.t.push(c[k][0] + 5);
        curve.sky.push(cents(r.sky.eq[k]));
        curve.plain.push(cents(r.plain.eq[k]));
        curve.one.push(cents(r.one.eq[k]));
        curve.floor.push(cents(r.sky.floor[k]));
      }
      results.plans.push({
        coin, id: plan.id, name: plan.name, dir: plan.dir, maxLoss: plan.maxLoss, startLev: plan.startLev, cap: plan.cap, lock: plan.lock,
        sky: { ...summary(r.sky), floor: cents(r.sky.floorEnd), leverage: +r.sky.lev[K - 1].toFixed(2), out: S.landedAt(r.sky) >= 0 },
        plain: summary(r.plain), stop: summary(r.stop), one: summary(r.one), curve,
      });
    }
  }
}
write(path.join(DIR, "results.json"), results);
console.log(`results through ${results.through || "the start"}: ${results.plans.length} plans`);
