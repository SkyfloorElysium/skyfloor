// Checks the fetched Hyperliquid data, when present, and runs every simulator view over it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import S from "../site/sim.js";

const DIR = new URL("../site/data/", import.meta.url);
const has = existsSync(new URL("manifest.json", DIR));
const load = (name) => JSON.parse(readFileSync(new URL(name, DIR), "utf8"));
const PERIODS = [[7, "5m"], [30, "15m"], [90, "1h"], [180, "1h"]];

test("fetched data is complete and in order", { skip: !has && "no data in site/data yet" }, () => {
  const m = load("manifest.json");
  assert.deepEqual(m.coins, ["HYPE", "BTC", "ETH", "SOL"]);
  for (const coin of m.coins) {
    assert.ok(m.maxLeverage[coin] >= 3, `${coin} max leverage ${m.maxLeverage[coin]}`);
    for (const [days, interval] of PERIODS) {
      const set = load(`${coin}-${interval}.json`);
      const need = (days * 1440) / set.minutes;
      assert.ok(set.candles.length >= need * 0.98, `${coin} ${interval}: ${set.candles.length} candles for ${days} days`);
      for (let i = 1; i < set.candles.length; i++) assert.ok(set.candles[i][0] > set.candles[i - 1][0]);
      for (const [, o, h, l, c] of set.candles) assert.ok(l > 0 && l <= Math.min(o, c) && h >= Math.max(o, c), `${coin} ${interval} bad candle`);
    }
    const f = load(`${coin}-funding.json`).funding;
    assert.ok(f.length > 24 * 170, `${coin}: ${f.length} funding hours`);
    for (const [, r] of f) assert.ok(Math.abs(r) < 0.05);
  }
});

test("every market and period simulates cleanly", { skip: !has && "no data in site/data yet" }, () => {
  const m = load("manifest.json");
  for (const coin of m.coins) {
    const fund = load(`${coin}-funding.json`).funding;
    for (const [days, interval] of PERIODS) {
      const path = S.buildPath(S.lastDays(load(`${coin}-${interval}.json`), days), fund);
      for (const dir of [1, -1]) for (const p of Object.values(S.PRESETS)) {
        const r = S.simulate(path, { dir, ...p, lock: dir > 0 }, { mmr: 1 / (2 * m.maxLeverage[coin]) });
        for (const x of Object.values(r)) assert.ok(Number.isFinite(x.end) && x.end >= 0, `${coin} ${days}d ${x.kind}`);
        assert.ok(r.sky.gap > -1, `${coin} ${days}d dir ${dir}: every-move Skyfloor went ${-r.sky.gap} below its floor`);
      }
    }
  }
});
