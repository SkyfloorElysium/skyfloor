// Fetches Hyperliquid candles, hourly funding rates and max leverage for the Skyfloor simulator.
// Public market data only. Usage: node tools/fetch-hl.mjs [output dir, default site/data]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API = "https://api.hyperliquid.xyz/info";
const OUT = process.argv[2] || "site/data";
const COINS = ["HYPE", "BTC", "ETH", "SOL"];
// Hyperliquid serves only the latest 5000 candles of each interval.
const SETS = [
  { interval: "5m", minutes: 5, days: 7 },
  { interval: "15m", minutes: 15, days: 30 },
  { interval: "1h", minutes: 60, days: 180 },
];
const DAY = 86_400_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const now = Date.now();
mkdirSync(OUT, { recursive: true });
const manifest = { generatedAt: new Date(now).toISOString(), coins: COINS, maxLeverage: {}, sets: {} };

const meta = await info({ type: "meta" });
for (const u of meta.universe) if (COINS.includes(u.name)) manifest.maxLeverage[u.name] = u.maxLeverage;
for (const c of COINS) if (!manifest.maxLeverage[c]) throw new Error(`No max leverage for ${c} in Hyperliquid's meta`);

for (const coin of COINS) {
  for (const s of SETS) {
    // Only closed candles: stop at the start of the current one.
    const endTime = Math.floor(now / (s.minutes * 60_000)) * s.minutes * 60_000 - 1;
    const raw = await info({ type: "candleSnapshot", req: { coin, interval: s.interval, startTime: endTime + 1 - s.days * DAY, endTime } });
    // [open time in minutes since epoch, open, high, low, close]
    const candles = raw
      .map((c) => [Math.round(c.t / 60_000), +c.o, +c.h, +c.l, +c.c])
      .filter((c) => c.slice(1).every((x) => Number.isFinite(x) && x > 0))
      .sort((a, b) => a[0] - b[0]);
    if (candles.length < 10) throw new Error(`Only ${candles.length} ${s.interval} candles for ${coin}`);
    let gaps = 0;
    for (let i = 1; i < candles.length; i++) if (candles[i][0] - candles[i - 1][0] !== s.minutes) gaps++;
    console.log(`${coin} ${s.interval}: ${candles.length} candles, ${gaps} gaps, ${new Date(candles[0][0] * 60_000).toISOString()} to ${new Date(candles.at(-1)[0] * 60_000).toISOString()}`);
    writeFileSync(join(OUT, `${coin}-${s.interval}.json`), JSON.stringify({ coin, interval: s.interval, minutes: s.minutes, candles }));
    manifest.sets[`${coin}-${s.interval}`] = { count: candles.length, from: candles[0][0], to: candles.at(-1)[0], gaps };
    await sleep(300);
  }

  // Hourly funding: [hours since epoch, rate]. Positive rates are paid by longs to shorts.
  const byHour = new Map();
  let t = now - 181 * DAY;
  for (let page = 0; page < 40 && t < now; page++) {
    const rows = await info({ type: "fundingHistory", coin, startTime: t, endTime: now });
    if (!rows.length) break;
    for (const f of rows) byHour.set(Math.round(f.time / 3_600_000), +f.fundingRate);
    t = rows.at(-1).time + 1;
    if (rows.length < 500) break;
    await sleep(300);
  }
  const funding = [...byHour].sort((a, b) => a[0] - b[0]);
  const mean = funding.reduce((s, [, r]) => s + r, 0) / Math.max(1, funding.length);
  console.log(`${coin} funding: ${funding.length} hours, mean ${(mean * 100).toFixed(5)}%/h (${(mean * 24 * 365 * 100).toFixed(1)}%/yr)`);
  writeFileSync(join(OUT, `${coin}-funding.json`), JSON.stringify({ coin, funding }));
  manifest.sets[`${coin}-funding`] = { count: funding.length, meanHourly: mean };
}

writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1));
console.log("max leverage", JSON.stringify(manifest.maxLeverage));
