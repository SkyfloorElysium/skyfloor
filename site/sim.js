/*!
 * Skyfloor simulator engine.
 *
 * Replays Hyperliquid candles as a price path and runs ways of holding a perp position over it:
 *   sky   - Skyfloor: leverage with a floor (CPPI). Exposure = multiplier x (equity - floor),
 *           capped at `cap` x equity. The multiplier is startLev / maxLoss, so the position opens
 *           at startLev and can never be designed to lose more than maxLoss.
 *   plain - an ordinary leveraged position opened once and left alone (can be liquidated).
 *   token - a constant-leverage token that rebalances back to its leverage (no floor).
 *   stop  - a plain leveraged position with a stop-loss at the floor: closed in full once the
 *           account falls to it, then out for good.
 *
 * Works in the browser (window.Skyfloor) and in Node (require / import).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Skyfloor = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CLOSE = 1, HOUR = 2, DAY = 4;

  const DEFAULTS = {
    start: 1000,     // USDC in the account at the start
    cost: 0.0006,    // taker fee + slippage, per dollar traded
    fee: 0.00025,    // Skyfloor's fee, per dollar traded (Skyfloor only): its Hyperliquid builder fee
    minOrder: 10,    // Hyperliquid's smallest order, in dollars
    mmr: 0.05,       // maintenance margin rate: 1 / (2 x the market's max leverage)
    band: 0.2,       // rebalance once exposure is this far (relative) from its target
    step: 0.002,     // biggest price move between two points of the replayed path
  };

  const PRESETS = {
    careful: { maxLoss: 0.2, startLev: 1, cap: 2 },
    balanced: { maxLoss: 0.25, startLev: 2, cap: 3 },
    bold: { maxLoss: 0.35, startLev: 3, cap: 5 },
  };

  // Lock in gains lifts the floor each time the account sets a high at least this much above the last one.
  const LOCK_STEP = 0.01;

  // The Skyfloor rule, shared with the contracts (SkyfloorMath.decide). Pure: given the account value E,
  // the floor F, the last recorded high `top`, the current exposure `cur` (dollars in the plan's
  // direction) and the plan, it returns the new floor, the new recorded high, the target exposure and
  // whether to trade to it.
  // maxTarget: the largest position a deployment allows, in dollars (the contract's maxExposure); 0 for none.
  function decide(E, F, top, cur, plan, minOrder, maxTarget = 0) {
    if (plan.lock && E >= top * (1 + LOCK_STEP)) { top = E; F = Math.max(F, (1 - plan.maxLoss) * top); }
    const cushion = E - F;
    let target = cushion > 0 ? Math.min((cushion * plan.startLev) / plan.maxLoss, plan.cap * E) : 0;
    if (maxTarget > 0 && target > maxTarget) target = maxTarget;
    if (target < minOrder) target = 0;
    const dev = Math.abs(cur - target);
    const trade = target === 0 ? cur !== 0 : dev > plan.band * target && dev >= minOrder;
    return { F, top, target, trade };
  }

  // Turn candles into a price path. Up candles go open -> low -> high -> close, down candles
  // open -> high -> low -> close, in geometric steps no bigger than `step`. Each candle's close
  // is flagged, and so are closes that end an hour (with that hour's funding rate) or a UTC day.
  function buildPath(set, fundingRows, step) {
    step = step || DEFAULTS.step;
    const candles = set.candles, minutes = set.minutes;
    const rate = new Map(fundingRows || []);
    const lnStep = Math.log(1 + step);
    const price = [], flags = [], fund = [];
    const closeIdx = new Int32Array(candles.length);
    const times = new Float64Array(candles.length);
    const push = (x) => { price.push(x); flags.push(0); fund.push(0); };
    const walk = (a, b) => {
      if (!(a > 0 && b > 0) || a === b) return;
      const span = Math.log(b / a);
      const n = Math.max(1, Math.ceil(Math.abs(span) / lnStep - 1e-9));
      for (let j = 1; j < n; j++) push(a * Math.exp((span * j) / n));
      push(b);
    };
    let last = null;
    for (let k = 0; k < candles.length; k++) {
      const [t, o, h, l, c] = candles[k];
      if (last === null) push(o);
      else walk(last, o);
      const before = price.length;
      if (c >= o) { walk(o, l); walk(l, h); walk(h, c); }
      else { walk(o, h); walk(h, l); walk(l, c); }
      if (price.length === before) push(c);
      const i = price.length - 1, end = t + minutes;
      let f = CLOSE;
      if (end % 60 === 0) { f |= HOUR; fund[i] = rate.get(end / 60) || 0; }
      if (end % 1440 === 0) f |= DAY;
      flags[i] = f;
      closeIdx[k] = i;
      times[k] = end;
      last = c;
    }
    return {
      price: Float64Array.from(price),
      flags: Uint8Array.from(flags),
      fund: Float64Array.from(fund),
      closeIdx,
      times, // candle close times, minutes since epoch
      minutes,
    };
  }

  // Run one strategy over a path.
  //   s.kind: "sky" | "plain" | "token"; s.dir: 1 long, -1 short
  //   sky:   s.maxLoss, s.startLev, s.cap, s.lock (floor rises with new highs), s.react ("move" | "hour" | "day")
  //   plain: s.lev        token: s.lev        stop: s.lev, s.maxLoss (the stop sits at the floor)
  function run(path, s, opt) {
    const o = Object.assign({}, DEFAULTS, opt);
    const p = path.price, fl = path.flags, fr = path.fund, N = p.length, K = path.closeIdx.length;
    const sky = s.kind === "sky";
    const dir = s.dir < 0 ? -1 : 1;
    const feeRate = sky ? o.fee : 0;
    const band = s.band == null ? o.band : s.band;
    const mask = s.react === "hour" ? HOUR : s.react === "day" ? DAY : 0;
    const m = sky ? s.startLev / s.maxLoss : 0;
    const plan = sky ? { maxLoss: s.maxLoss, startLev: s.startLev, cap: s.cap, lock: !!s.lock, band } : null;

    let E = o.start, q = 0, P = p[0];
    const stop = s.kind === "stop";
    let F = sky || stop ? (1 - s.maxLoss) * o.start : 0, top = o.start;
    let peak = E, low = E, lowAt = 0, maxDD = 0;
    let trades = 0, traded = 0, costs = 0, fees = 0, funding = 0, pnl = 0;
    let gap = Infinity, gapAt = 0, liq = -1, dead = false, out = 0, levSum = 0, k = 0;
    const eq = new Float64Array(K), lev = new Float64Array(K), floor = sky ? new Float64Array(K) : null;

    function trade(qNew) {
      const n = Math.abs(qNew - q) * P;
      if (n === 0) return;
      const c = n * o.cost, f = n * feeRate;
      E -= c + f; costs += c; fees += f; traded += n; trades++;
      q = qNew;
    }

    for (let i = 0; i < N; i++) {
      const x = p[i];
      if (q !== 0) { const d = q * (x - P); E += d; pnl += d; }
      P = x;

      // Liquidated once equity falls to the maintenance margin. The book closes the position
      // and whatever is left stays in the account.
      if (q !== 0 && E <= o.mmr * Math.abs(q) * P) {
        trade(0); dead = true; liq = k;
        if (E < 0) E = 0;
      }

      // Hourly funding: longs pay a positive rate, shorts receive it.
      if (q !== 0 && (fl[i] & HOUR)) { const f = q * P * fr[i]; E -= f; funding += f; }

      if (!dead && (i === 0 || mask === 0 || (fl[i] & mask))) {
        if (s.kind === "plain" || stop) {
          if (i === 0) trade((dir * s.lev * E) / P);
          else if (stop && q !== 0 && E <= F) { trade(0); dead = true; }
        } else if (s.kind === "token") {
          const target = s.lev * E, dev = Math.abs(Math.abs(q) * P - target);
          if (i === 0 || (dev > band * target && dev >= o.minOrder)) trade((dir * target) / P);
        } else {
          const d = decide(E, F, top, dir * q * P, plan, o.minOrder);
          F = d.F; top = d.top;
          if (d.trade) trade((dir * d.target) / P);
        }
      }

      if (E > peak) peak = E;
      if (E < low) { low = E; lowAt = k; }
      const dd = peak > 0 ? 1 - E / peak : 0;
      if (dd > maxDD) maxDD = dd;
      if (sky && E - F < gap) { gap = E - F; gapAt = k; }
      if (fl[i] & CLOSE) {
        eq[k] = E;
        lev[k] = E > 0 ? (Math.abs(q) * P) / E : 0;
        if (floor) floor[k] = F;
        if (q === 0) out++;
        levSum += lev[k];
        k++;
      }
    }

    return {
      kind: s.kind, react: s.react || null,
      start: o.start, end: E, ret: E / o.start - 1,
      low, lowAt: Math.min(lowAt, K - 1), maxDD,
      trades, traded, costs, fees, funding, pnl,
      liq, // candle index of a liquidation, or -1
      gap: sky ? gap : null, gapAt: sky ? Math.min(gapAt, K - 1) : null, // worst (equity - floor)
      floorStart: sky || stop ? (1 - s.maxLoss) * o.start : null, floorEnd: sky || stop ? F : null,
      stopped: stop && dead && liq < 0,
      mult: m, outShare: K ? out / K : 0, avgLev: K ? levSum / K : 0,
      eq, lev, floor,
    };
  }

  // Everything the page shows for one market, window and setup.
  function simulate(path, setup, opt) {
    const dir = setup.dir < 0 ? -1 : 1;
    const sky = { kind: "sky", dir, maxLoss: setup.maxLoss, startLev: setup.startLev, cap: Math.max(setup.cap, setup.startLev), lock: !!setup.lock, band: setup.band };
    return {
      sky: run(path, Object.assign({}, sky, { react: "move" }), opt),
      hourly: run(path, Object.assign({}, sky, { react: "hour" }), opt),
      daily: run(path, Object.assign({}, sky, { react: "day" }), opt),
      plain: run(path, { kind: "plain", dir, lev: setup.startLev }, opt),
      stop: run(path, { kind: "stop", dir, lev: setup.startLev, maxLoss: setup.maxLoss }, opt),
      token: run(path, { kind: "token", dir, lev: setup.startLev }, opt),
      one: run(path, { kind: "plain", dir, lev: 1 }, opt),
    };
  }

  // The last `days` of a candle set.
  function lastDays(set, days) {
    const n = Math.round((days * 1440) / set.minutes);
    return Object.assign({}, set, { candles: set.candles.slice(-n) });
  }

  // Worst move against the position between two checks: "move" checks at every point,
  // "hour" and "day" at hour and day ends. Returns the move as a fraction and its candle.
  function worstMove(path, react, dir) {
    const p = path.price, fl = path.flags, mask = react === "hour" ? HOUR : react === "day" ? DAY : 0;
    let ref = p[0], worst = 0, at = 0, k = 0;
    for (let i = 1; i < p.length; i++) {
      const adverse = dir < 0 ? p[i] / ref - 1 : 1 - p[i] / ref;
      if (adverse > worst) { worst = adverse; at = k; }
      if (fl[i] & CLOSE) k++;
      if (mask === 0 || (fl[i] & mask)) ref = p[i];
    }
    return { worst, at: Math.min(at, path.closeIdx.length - 1) };
  }

  // The candle after which a Skyfloor run stayed out of the market to the end, or -1.
  function landedAt(r) {
    const lev = r.lev;
    if (!lev || !lev.length || lev[lev.length - 1] > 0) return -1;
    let k = lev.length - 1;
    while (k > 0 && lev[k - 1] === 0) k--;
    return k;
  }

  // A Skyfloor plan played forward step by step, for the app's live view. Same rule and costs as
  // run(..., react "move"); advance(n) processes up to n path points and returns what happened:
  // { i, k, kind: "open" | "trim" | "add" | "close" | "floor", qty, price, notional, before, after }.
  function live(path, setup, opt) {
    const o = Object.assign({}, DEFAULTS, opt);
    const dir = setup.dir < 0 ? -1 : 1;
    const plan = { maxLoss: setup.maxLoss, startLev: setup.startLev, cap: Math.max(setup.cap, setup.startLev), lock: !!setup.lock, band: setup.band == null ? o.band : setup.band };
    const p = path.price, fl = path.flags, fr = path.fund, N = p.length;
    const s = { i: 0, k: 0, E: o.start, q: 0, P: p[0], F: (1 - plan.maxLoss) * o.start, top: o.start, low: o.start, trades: 0, costs: 0, fees: 0, funding: 0, plan, dir };

    function advance(n) {
      const out = [];
      for (let c = 0; c < n && s.i < N; c++, s.i++) {
        const x = p[s.i];
        if (s.q !== 0) s.E += s.q * (x - s.P);
        s.P = x;
        if (s.q !== 0 && (fl[s.i] & HOUR)) { const f = s.q * x * fr[s.i]; s.E -= f; s.funding += f; }
        const cur = dir * s.q * x, d = decide(s.E, s.F, s.top, cur, plan, o.minOrder);
        if (d.F !== s.F) out.push({ i: s.i, k: s.k, kind: "floor", before: s.F, after: d.F, price: x });
        s.F = d.F; s.top = d.top;
        if (d.trade) {
          const qNew = (dir * d.target) / x, n2 = Math.abs(qNew - s.q) * x, c1 = n2 * o.cost, f1 = n2 * o.fee;
          const kind = s.i === 0 ? "open" : d.target === 0 ? "close" : d.target < cur ? "trim" : "add";
          out.push({ i: s.i, k: s.k, kind, qty: qNew - s.q, price: x, notional: n2, before: cur, after: d.target });
          s.E -= c1 + f1; s.costs += c1; s.fees += f1; s.trades++; s.q = qNew;
        }
        if (s.E < s.low) s.low = s.E;
        if (fl[s.i] & CLOSE) s.k++;
      }
      return out;
    }

    const triggers = () => triggersAt(s.E, s.F, s.top, s.q, s.P, plan, dir, o.minOrder);
    return { state: s, advance, triggers, done: () => s.i >= N, length: N };
  }

  // Prices at which the rule would next act, holding a position of q units (signed) worth E at price P:
  // { down, up }, null when nothing happens within 50%.
  function triggersAt(E, F, top, q, P, plan, dir, minOrder) {
    const acts = (px) => {
      const e = E + q * (px - P), d = decide(e, F, top, dir * q * px, plan, minOrder);
      return d.trade || d.F !== F;
    };
    const find = (sign) => {
      let ok = P, bad = null;
      for (let j = 1; j <= 1000; j++) { const px = P * (1 + sign * 0.0005 * j); if (acts(px)) { bad = px; break; } ok = px; }
      if (bad === null) return null;
      for (let j = 0; j < 40; j++) { const mid = (ok + bad) / 2; if (acts(mid)) bad = mid; else ok = mid; }
      return bad;
    };
    return { down: find(-1), up: find(1) };
  }

  // Block bootstrap. blocksOf cuts a path into whole blocks of `blockMinutes` (each ends on a candle
  // close whose time is a multiple of it); reshuffle draws as many blocks at random, with replacement,
  // and strings their moves, hour and day ends and funding into a new path from the same start price.
  function blocksOf(path, blockMinutes) {
    const out = [];
    let prev = 0;
    for (let k = 0; k < path.closeIdx.length; k++) {
      if (path.times[k] % blockMinutes !== 0) continue;
      const end = path.closeIdx[k];
      if (end > prev) out.push([prev + 1, end]);
      prev = end;
    }
    return out;
  }

  function reshuffle(path, blocks, rnd) {
    const picks = [];
    let n = 1;
    for (let j = 0; j < blocks.length; j++) {
      const b = blocks[Math.floor(rnd() * blocks.length)];
      picks.push(b);
      n += b[1] - b[0] + 1;
    }
    const price = new Float64Array(n), flags = new Uint8Array(n), fund = new Float64Array(n);
    price[0] = path.price[0];
    let i = 1, closes = 0;
    for (const [a, b] of picks) {
      for (let s = a; s <= b; s++, i++) {
        price[i] = price[i - 1] * (path.price[s] / path.price[s - 1]);
        flags[i] = path.flags[s];
        fund[i] = path.fund[s];
        if (flags[i] & CLOSE) closes++;
      }
    }
    const closeIdx = new Int32Array(closes);
    for (let s = 0, c = 0; s < n; s++) if (flags[s] & CLOSE) closeIdx[c++] = s;
    return { price, flags, fund, closeIdx, times: null, minutes: path.minutes };
  }

  // A small seeded random number generator, so the same market always gets the same reshuffles.
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // One reshuffled history: how each way of holding the position ends.
  function outcome(path, setup, opt) {
    const dir = setup.dir < 0 ? -1 : 1;
    const sky = run(path, { kind: "sky", dir, maxLoss: setup.maxLoss, startLev: setup.startLev, cap: Math.max(setup.cap, setup.startLev), lock: !!setup.lock, band: setup.band, react: "move" }, opt);
    const plain = run(path, { kind: "plain", dir, lev: setup.startLev }, opt);
    const stop = run(path, { kind: "stop", dir, lev: setup.startLev, maxLoss: setup.maxLoss }, opt);
    const token = run(path, { kind: "token", dir, lev: setup.startLev }, opt);
    const one = run(path, { kind: "plain", dir, lev: 1 }, opt);
    return {
      sky: sky.end, skyLanded: landedAt(sky) >= 0, skyBelow: sky.gap < 0,
      plain: plain.end, plainLiq: plain.liq >= 0,
      stop: stop.end, stopped: stop.stopped,
      token: token.end, one: one.end,
    };
  }

  // Daily volatility of log returns, from candle closes.
  function dailyVol(set) {
    const c = set.candles;
    if (c.length < 3) return 0;
    let s = 0, s2 = 0, n = 0;
    for (let i = 1; i < c.length; i++) {
      const r = Math.log(c[i][4] / c[i - 1][4]);
      s += r; s2 += r * r; n++;
    }
    const v = s2 / n - (s / n) * (s / n);
    return Math.sqrt(Math.max(0, v) * (1440 / set.minutes));
  }

  return { DEFAULTS, PRESETS, CLOSE, HOUR, DAY, LOCK_STEP, decide, buildPath, run, simulate, lastDays, worstMove, landedAt, live, triggersAt, blocksOf, reshuffle, rng, outcome, dailyVol };
});
