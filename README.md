# Skyfloor

Leverage with a floor for your Hyperliquid position. You choose the most you can lose; Skyfloor keeps the position at a multiple of the cushion above that floor, trimming it as the account falls and growing it as it climbs. It is built for Elysium, where a contract sees Hyperliquid data 150 to 350 ms old and trades on your own Hyperliquid account in about 100 ms, through an agent that can't withdraw.

Skyfloor is not live yet. This repository holds the simulator, the contracts, a keeper and the app.

## The rule

```
floor      = (1 - max loss) x starting balance   (Lock in gains: x each new high, in steps of 1%)
cushion    = balance - floor
multiplier = starting leverage / max loss
position   = min(multiplier x cushion, cap x balance)
```

The position is rebalanced when it drifts more than 20% from that target, and closed once the target falls below Hyperliquid's $10 minimum order. A drop of about 1 / multiplier between two checks would reach the floor, which is why it has to react to every move.

## Contracts

`contracts/` holds the Solidity version of the same rule (Foundry, `forge test`):

- `SkyfloorMath.sol` is the rule itself, line for line the `decide` function in `site/sim.js`.
- `Skyfloor.sol` runs one plan per account. Anyone can call `rebalance`; it reads the account from Hyperliquid, and when the position is out of its band it sends one order. It only trades: no funds pass through it, and it has no owner or admin.
- `IVenue.sol` is everything Skyfloor needs from Hyperliquid: read the account, place an order, hear back.
- `elysium/ElysiumVenue.sol` implements it through Elysium: HyperCore's read precompiles for the account, and Elysium's trading lane for orders, encoded as CoreWriter limit orders in Hyperliquid's lots and ticks. Each user's orders go through a small contract of their own, `elysium/ElysiumLink.sol`, which binds only their HyperCore account. Kinetiq hasn't published the lane's calls yet, so the adapter's guesses about them live in one file, `elysium/IElysiumLane.sol`. Skyfloor's fee, 0.025% of each fill, rides on every order as a Hyperliquid builder code fixed at deployment, which each account approves once on Hyperliquid (SPEC.md, Fees).
- `script/Deploy.s.sol` deploys the adapter and Skyfloor together.
- `SECURITY.md` is for reviewers: who can do what, what holds, the known limits, and what has been checked so far, static analysis included.
- `tools/elysium-check.mjs` watches Elysium testnet for HyperCore's read precompiles every three hours (`.github/workflows/elysium.yml`). Once they answer, it finds which Hyperliquid network they read and its market ids, checks marks, a trader's position and account value against Hyperliquid's API, and runs the venue's own reading code on them, `CoreRead` through `script/CoreReadProbe.sol` put on the chain inside an `eth_call`, so nothing is deployed. The first time they answer, it opens an issue with the report.

`keeper/` is a small Node service that finds open plans from the contract's events, asks `check` about each one every block and calls `rebalance` when one is due. When an account's orders keep coming back refused, it backs off: orders that add risk wait after two refusals in a row, orders that cut risk only after five, and with `HYPERLIQUID_API` set an account whose approval on Hyperliquid has ended, or whose approval of Skyfloor's fee is missing, waits for its owner. Its tests run it against the real contract on a local chain (anvil). It takes several RPC endpoints and moves between them, restarts itself when rounds stop working, and its `/health` answer turns 503 when it falls behind or its gas runs low. `DEMO.md` runs all of it on Elysium now, on test money at Hyperliquid's live prices (`DemoVenue`, and a feeder that posts the prices), until Kinetiq's lane goes live: `ops/setup.sh` sets up a fresh server with one command (CI runs it on every push against a local chain and checks that the keeper it starts trades a plan), and the Publish the demo workflow puts the demo in the app. `LAUNCH.md` lists the launch day in order, and `tools/deployment.mjs` writes the app's `site/deployments.json` from the chain itself (CI checks it against the chain on every push), so no address in it is typed by hand. `keeper/RUNNING.md` covers running it in production with Docker, a second keeper and an outside monitor. Beside it runs a Telegram bot (`keeper/src/alerts.js`): whoever runs a plan opens it from the app and hears when the plan needs them (the approval on Hyperliquid about to end, Skyfloor's fee approval missing, orders refused, the link unbound) and when it lands on its floor or stops. Settings go in `keeper/.env` (see `.env.example`), which is never committed.

`node tools/vectors.mjs` writes test vectors from the simulator, and the Foundry tests check that the contract reproduces them: 400 random decisions and four 1,500-step price paths, to the same trades and the same final balance. See [SPEC.md](SPEC.md) for the design.

## Simulator

`site/index.html` opens with what Skyfloor is and how it works: three steps in the numbers of the chosen setup, and a chart where you move the price and watch a plain leveraged position and Skyfloor along a straight-line move, both run through the engine. Below that, it replays real Hyperliquid prices for HYPE, BTC, ETH and SOL over 7 to 180 days, and compares Skyfloor with a plain leveraged position, a stop-loss, a constant-leverage token and holding at 1×.

- `site/sim.js` is the engine. It walks each candle open, low, high, close (or open, high, low, close) in steps of at most 0.2%, and charges taker fees, slippage and Hyperliquid's real hourly funding.
- `site/data/` holds candles and funding rates fetched by `tools/fetch-hl.mjs` (the Price data workflow).
- `test/` runs with `npm test` on Node 22, after `npm install` (the Hyperliquid signing tests use viem).
- `tools/paper.mjs` runs the live paper test: the plans in `site/data/paper/config.json` started with $1,000 on Dec 2, 2026 at 21:00 UTC and run on Hyperliquid's live 5-minute prices from then on, with fees and real funding, no money at stake. The Paper test workflow appends the latest prices every six hours, recomputes `results.json` and republishes the site, which shows it under "Running live".
- `tools/backtest.mjs` runs every window of the last 180 days through the engine, for all four markets, and compares Skyfloor with plain leverage, the same position with a stop at the floor, and 1×: `node tools/backtest.mjs 30 balanced long`.

`site/live.html` (code in `site/live.js`) is the app itself: connect a wallet, fund the Hyperliquid account, let Skyfloor trade it (a link on Elysium, and approvals of Skyfloor's agent and fee signed on Hyperliquid, no gas), open a plan and watch it, with every trade read back from the contract's events. Before a plan opens it checks the account's settings on Hyperliquid (cross margin, a leverage setting above the plan's cap, no position already open there); while one runs it warns before the approval ends, and if the fee approval is withdrawn. Hyperliquid has no page for fee approvals, so the app withdraws one too, when no plan runs. `site/hyperliquid.js` talks to Hyperliquid's API, and `tools/hl-check.mjs` checks that API weekly from CI. Since the app asks a wallet for signatures, its page carries a Content Security Policy that forbids inline and foreign scripts (the Chrome test checks that an injected script doesn't run), and it refuses to run inside another page's frame. The app lists no network until Skyfloor is deployed (`site/deployments.json`). `e2e/live.py` runs it in Chrome against a local chain twice. With the mock venue: connect, allow, fund, open, a keeper trim after a drop, a restart, then stop and sell. With the real `ElysiumVenue`, behind a mock lane and mock HyperCore precompiles set on the chain, and a stand-in for Hyperliquid's API that checks every signed approval: connect, link the account, approve Skyfloor and its fee on Hyperliquid, fix the settings the app flags, open, the order filling with the fee taken, a keeper trim, rebinding a lapsed link, renewing an expired approval, approving the fee again after it was withdrawn, then stop and sell.

`site/app.html` is a demo of the app on replayed prices: it replays the last 30 days of real prices through the same rule, step by step, with the live floor, cushion, leverage, the next trigger prices and every trade in an activity feed.

To run it locally: `npm run data`, then serve `site/` with any static server, for example `python3 -m http.server -d site`.

The Site workflow publishes `site/` on GitHub Pages with prices fetched fresh at build time, on every change and once a day. It needs Pages turned on once in the repository settings (Pages, Source: GitHub Actions).

None of this is financial advice.
