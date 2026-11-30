# Skyfloor

Leverage with a floor for your Hyperliquid position. You choose the most you can lose; Skyfloor keeps the position at a multiple of the cushion above that floor, trimming it as the account falls and growing it as it climbs. It is built for Elysium, where a contract can trade on your own Hyperliquid account in about 100 ms through an agent that can't withdraw.

Skyfloor is not live yet. This repository holds the simulator.

## The rule

```
floor      = (1 - max loss) x starting balance   (with Lock in gains: x the best balance so far)
cushion    = balance - floor
multiplier = starting leverage / max loss
position   = min(multiplier x cushion, cap x balance)
```

The position is rebalanced when it drifts more than 20% from that target, and closed once the target falls below Hyperliquid's $10 minimum order. A drop of about 1 / multiplier between two checks would reach the floor, which is why it has to react to every move.

## Simulator

`site/` is a static page that replays real Hyperliquid prices for HYPE, BTC, ETH and SOL over 7 to 180 days, and compares Skyfloor with a plain leveraged position, a constant-leverage token and holding at 1×.

- `site/sim.js` is the engine. It walks each candle open, low, high, close (or open, high, low, close) in steps of at most 0.2%, and charges taker fees, slippage and Hyperliquid's real hourly funding.
- `site/data/` holds candles and funding rates fetched by `tools/fetch-hl.mjs` (the Price data workflow).
- `test/` runs with `npm test` on Node 22, with no dependencies.

To run it locally: `npm run data`, then serve `site/` with any static server, for example `python3 -m http.server -d site`.

None of this is financial advice.
