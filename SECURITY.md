# Security

Skyfloor trades people's own Hyperliquid accounts. This file is for whoever reviews it: what each part is trusted with, what holds it together, what can still go wrong, and what has been checked so far. Nothing here has had an outside audit yet; one comes before any real money goes in (SPEC.md, Next).

## Reporting a vulnerability

Please report it privately, through this repository's Security tab (Report a vulnerability), not in a public issue. Include what an attacker can do, to whom, and the steps to reproduce it.

## Scope

- The contracts in `contracts/src`: `Skyfloor.sol`, `SkyfloorMath.sol` (the rule), `HLFormat.sol`, `IVenue.sol`, and the Elysium adapter in `elysium/` (`ElysiumVenue.sol`, `ElysiumLink.sol`, `CoreRead.sol`, `CoreActions.sol`). `IElysiumLane.sol` is a guess at Kinetiq's lane until they publish it (SPEC.md, What Kinetiq has published).
- The app, `site/live.html` with `site/live.js` and `site/hyperliquid.js`, which asks wallets for signatures.
- The keeper, the alerts bot and the order signer in `keeper/src`.

`demo/DemoVenue.sol` and the feeder only ever handle test money. The simulator, the backtest and the paper test hold no funds. Kinetiq's lane and precompiles, and Hyperliquid itself, are outside the scope: they are trusted, as below.

## Who can do what

| Who | Can | Can't |
|---|---|---|
| The account's owner | Open, reset and stop its own plan; approve Skyfloor's agent and fee on Hyperliquid and withdraw them; trade or close the position on Hyperliquid directly at any time | Touch another account's plan |
| Anyone, keepers included | Call `rebalance(account)`, which acts only when the rule says so | Pick an order's size, direction or price; trade an account without an open plan |
| `Skyfloor` | Send orders, through its venue, for accounts with an open plan | Hold, move or withdraw funds. It has no owner, admin, pause or upgrade |
| `ElysiumVenue` | Turn Skyfloor's orders into lane intents, in its fixed list of markets, rounded to Hyperliquid's lots and ticks | Serve any trader but the Skyfloor fixed at its deployment. No owner |
| An account's `ElysiumLink` | Carry the venue's orders for that one account | Be used by anyone but the venue; be rebound by anyone but the account |
| The registrar (Kinetiq's managed signer, or one of Skyfloor's own) | Place and cancel orders on the account, as its agent on Hyperliquid | Withdraw or transfer funds: Hyperliquid's agents can't |
| The builder address | Collect Skyfloor's fee, up to what each account approved | Anything else |

The registrar is the largest trust assumption: a compromised one could trade an account into a loss, though it could not take the funds out. That is why who may bind an account, and whether each account gets an agent of its own, are open questions to Kinetiq (SPEC.md, Shared signers and One agent per account). A registrar of Skyfloor's own derives each account's agent key from one secret (`keeper/src/hlsign.js`), so that secret is as sensitive as every agent together.

## What holds

The tests hold these:

- No function moves funds. Skyfloor only sends orders.
- A plan has at most one order in flight. The next waits for its result or for `orderTimeout`, and then for a reading of Hyperliquid newer than the result, so no order is sized from a reading that doesn't include the last fill.
- Orders follow the rule, which matches the simulator line for line (`contracts/test/vectors`, regenerated from `site/sim.js` in CI). The rule never aims a position above the deployment's `maxExposure`, and plans outside sane bounds are refused at `open` and `reset`.
- An order result reaches Skyfloor once; a result for an unknown or settled order is ignored. Only an account's own link may report it, and only the lane may call the link.
- Readings older than `maxAge`, or without a price, are refused. An account on isolated margin in the plan's market is refused, since the rule counts the whole account behind the position.
- Skyfloor's fee can't pass 0.1%, Hyperliquid's cap, and Hyperliquid never charges more than the account approved.

The invariant tests add four more, over random sequences of prices and calls run through `ElysiumVenue` with a lane that answers late, twice or never (`contracts/test/ElysiumInvariants.t.sol`): the floor never falls, the account stays above the floor when prices move in steps the plan can trade, leverage stays near the cap, and an order in flight always belongs to its account.

## Known limits

- **Gaps.** The floor holds only as well as the market lets the plan trade. A price that jumps through the floor lands the plan below it.
- **The whole account.** The cushion is measured on the whole Hyperliquid account. Other positions there move it too; the app warns about them before a plan opens.
- **Late orders.** Skyfloor stops waiting for an order after `orderTimeout` (seconds). An intent that still executes after that can land on top of the next order, overshooting the target by one order until the following rebalance. Keepers back off a lane that stops answering. Skyfloor's own signer gives every order Hyperliquid's `expiresAfter`, so it can't execute late; whether Kinetiq's lane can do the same is an open question (SPEC.md).
- **A public order, briefly.** A rebalance is visible on Elysium a few hundred milliseconds before its order reaches HyperCore. Someone fast could trade ahead of it; the order's limit bounds the cost, at 1% for orders that add risk and 5% for orders that cut it with the deployment's defaults (`SKYFLOOR_SLIPPAGE`, `SKYFLOOR_PROTECT_SLIPPAGE`).
- **Stopping and selling.** `close(true)` sends one reduce-only order at the last reading. If it misses its limit, the plan is stopped and the position stays open: the app says so in its activity and asks the owner to close it on Hyperliquid.
- **Liquidation.** Plans run on cross margin, and the app requires a leverage setting on Hyperliquid above the plan's cap, so liquidation sits far beyond the floor; a large enough gap can still reach it.
- **Immutable.** Nobody can pause the contracts or fix them in place. A bug means a new deployment, and owners stopping their plans and opening them on it.
- **The data path.** Readings come through Kinetiq's sequencer, which attests to them; HyperCore doesn't prove them. A wrong reading would make Skyfloor trade on it, within the bounds above.
- **The demo.** Its prices come from a single feeder key. It holds test money only.

## What has been checked

- **Tests.** The contracts' Foundry tests and invariants; the keeper and the alerts against the real contracts on a local chain; the app in Chrome against a local chain, once on the demo venue and once on the real `ElysiumVenue` behind a mock lane and mock precompiles; the demo server's setup run in Docker, with a plan traded by the keeper it starts. All of them run in CI on every push.
- **Against the real services.** Every week, Hyperliquid's own API confirms the signatures the app and the signer make: agent approvals, fee approvals, and orders with and without the builder code and the expiry, on mainnet and testnet (`tools/hl-check.mjs`). Every three hours, `tools/elysium-check.mjs` watches Elysium testnet for HyperCore's precompiles, and once they answer it runs the venue's own reading code on them.
- **The app.** Its page forbids inline and foreign scripts (the Chrome test checks that an injected script doesn't run) and refuses to load inside another page's frame. It never asks Hyperliquid to approve an agent that already trades for another account.
- **Static analysis.** Slither 0.11.6 on `contracts/src`: 20 findings, none of them a vulnerability. Each is below with the reason.
- **A review by hand** (December 2026) of who can trade whose account, callbacks and reentrancy, casts and rounding, griefing through `rebalance`, stale readings and lane outages. It found two things, both fixed: the app said a stopped plan's position was sold before the sell had filled, and now reports how it went; and orders could execute after Skyfloor stopped waiting for them, which led to the expiry in the signer and the question to Kinetiq.

### Slither's findings

| Finding | Where | Why it stays |
|---|---|---|
| divide-before-multiply | `Skyfloor._exposure` | The multiplication is by the direction, 1 or -1: nothing is lost |
| divide-before-multiply | `HLFormat.size`, `HLFormat.price` | Rounding down to a lot or a tick is the point |
| divide-before-multiply | `DemoVenue.placeOrder` | The notional comes first so the fee can't overflow; it is off by a wei at most, on test money |
| reentrancy-no-eth | `ElysiumVenue.link` | The call is the new link's constructor binding through the lane. A reentrant `link()` comes from another sender and links that sender; the caller's own entry is checked first |
| reentrancy-benign, reentrancy-events | `ElysiumVenue.placeOrder`, `link`, `ElysiumLink.rebind` | The intent's nonce is only known once the lane returns it. A result the lane delivered before then would be ignored, and Skyfloor would fall back on its timeout and read the account again. Results come in a later transaction in Kinetiq's design, and the question is open (SPEC.md) |
| uninitialized-local | `DemoVenue.placeOrder` | `filled` is 0 for an order that doesn't fill, as meant |
| unused-return | `ElysiumVenue.accountView` | Only the time of the data stamp is needed, not the block height |
| missing-zero-check | `ElysiumLink` constructor | The account is whoever called `link()` on the venue, never zero |
| calls-loop, var-read-using-this | `Skyfloor.checkMany` | Each account is checked in its own external call, so one failing reading doesn't fail the rest |
| timestamp | `Skyfloor.check`, `_read`, `_blocked` | Staleness and timeouts are meant in seconds; a sequencer off by a second moves when a reading counts as stale by that much |
| low-level-calls | `CoreRead._call` | Precompiles take raw arguments. Each call is capped at 100,000 gas and its success checked |
| too-many-digits, unindexed-event-address | `ElysiumVenue.linkAddress`, `ElysiumLink.Rebound` | Style |

To run it again: `pip install slither-analyzer`, then `slither . --filter-paths "lib/|test/|script/"` in `contracts/`. It rebuilds `contracts/out` its own way, so run `forge build` afterwards for the other tests.
