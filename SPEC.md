# Skyfloor on Elysium

Skyfloor gives a Hyperliquid position leverage with a floor. The account owner picks a market, a direction, the most they may lose and the leverage to start at. A contract on Elysium keeps the position at a fixed multiple of the cushion above the floor, trimming it as the account falls and growing it as it climbs. The contract only places orders on the owner's own Hyperliquid account through an agent that cannot withdraw. No funds pass through it, and it has no owner, admin or upgrade path.

This document describes version 0 in `contracts/`. Everything that touches Hyperliquid goes through `IVenue`, because Kinetiq has not yet published the interfaces for Elysium's HyperCore upgrade.

## The rule

For an account worth `E`, with floor `F`:

```
cushion    = E - F
multiplier = startLev / maxLoss
target     = min(multiplier x cushion, cap x E)      (0 if the cushion is gone or the target is under $10)
```

- At opening, `F = (1 - maxLoss) x E`, so the position opens at `startLev` and the plan is built never to lose more than `maxLoss`.
- The position trades to `target` once it is more than `band` (20% by default) away from it and the difference is at least the $10 minimum order. Once the target is zero, any position left is closed.
- With Lock in gains, each time the account sets a high at least 1% above the last recorded one, the floor rises to `(1 - maxLoss)` of that high. The 1% step keeps the rule identical whether it runs every block or only when a keeper acts.

`SkyfloorMath.decide` in Solidity and `decide` in `site/sim.js` are the same function. `tools/vectors.mjs` generates cases from the simulator and the Foundry tests check that the contract reproduces them: 400 random decisions, and four 1,500-step price paths replayed through the contract to the same trades, the same floor and the same final balance.

## The loop

1. A keeper calls `check(account)` off-chain every Elysium block (about 100 ms). It answers whether `rebalance` would act: trade, or lift the floor.
2. When it would, the keeper calls `rebalance(account)`. Anyone may call it; it can only do what the rule says.
3. The contract reads the account value, the position and the mark price through the venue, and refuses readings older than `maxAge`.
4. It applies the rule, stores the floor and the recorded high, and sends one immediate-or-cancel limit order within `slippage` of the mark. Orders that shrink the position are reduce-only.
5. The venue reports the result through `onOrderResult`. Until then, or until `orderTimeout` passes, no second order goes out for that account.

`open` sends the first order. `close(flatten)` stops the plan and, with `flatten`, sends a reduce-only order for the whole position. The owner can also close or withdraw on Hyperliquid directly at any time, and revoke the agent there.

## Safety checks in v0

- Readings older than `maxAge` revert; a missing price reverts.
- One order in flight per account, with a timeout so a lost result cannot freeze the plan.
- Every order carries a limit price within `slippage` of the mark.
- Plans must stay inside these bounds: max loss 1% to 90%, start leverage at least 0.1×, cap from the start leverage up to 15×, multiplier at most 50, band 1% to 50%.
- A plan can only open on an account that holds no position in that market.
- If someone trades the account by hand, the next rebalance trades back toward the rule's target, turning a wrong-way position around if needed.

## What can still go wrong

- **Gaps.** A move larger than about `1 / multiplier` between two reactions skips past the floor before the position can shrink. On Elysium a reaction takes the data's age (150 to 350 ms) plus the lane (about 100 ms); a crash faster than that still gets through. The simulator shows how often this happened in real history at hourly and daily speeds.
- **Keepers.** If nobody calls `rebalance`, nothing protects the position. Skyfloor will run keepers, and anyone else can.
- **Price pushing.** A keeper cannot pick sizes, but a trader could push the mark to set off a rebalance and trade against it. The slippage bound limits the damage; v0 should only list deep markets.
- **Shared accounts.** Other positions in the same account change its value and therefore the floor's meaning. Plans belong on a dedicated sub-account.
- **Chop.** In a market that goes nowhere the rule sells after dips and buys after bounces. That slowly spends the cushion and, if it lasts, walks the account down to the floor, where the plan stops. This is the price of the floor; the simulator puts a number on it.

## Fees

Open. If Elysium's lane passes Hyperliquid builder codes, Skyfloor charges a small builder fee per order (the simulator assumes 0.02%). Otherwise the fee is charged on Elysium per plan.

## Waiting on Kinetiq

The adapter behind `IVenue` needs:

- the data precompile calls and units for account value, position and mark price, and the timestamp of the state they come from
- how an account approves a contract as a trading-only agent for the lane
- the order call and the shape of the result callback
- whether builder codes ride along with lane orders

## Next

1. Publish the simulator with real Hyperliquid data.
2. Write the adapter once the interfaces are out, and deploy to Elysium testnet.
3. Keeper bot.
4. App: open a plan, and watch the floor, cushion and leverage live.
5. Mainnet with conservative limits.
