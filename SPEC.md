# Skyfloor on Elysium

Skyfloor gives a Hyperliquid position leverage with a floor. The account owner picks a market, a direction, the most they may lose and the leverage to start at. A contract on Elysium keeps the position at a fixed multiple of the cushion above the floor, trimming it as the account falls and growing it as it climbs. The contract only places orders on the owner's own Hyperliquid account through an agent that cannot withdraw. No funds pass through it, and it has no owner, admin or upgrade path.

This document describes version 0 in `contracts/`. Everything that touches Hyperliquid goes through `IVenue`. `ElysiumVenue` implements it on Hyperliquid's published formats; Kinetiq has not yet published the interfaces for Elysium's HyperCore upgrade, so what it assumes about them sits in one file, `contracts/src/elysium/IElysiumLane.sol`.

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
3. The contract reads the account value, the position and the mark price through the venue. It refuses readings older than `maxAge`, and any reading that is not newer than the last order's result: market data reaches Elysium 150 to 350 ms after HyperCore, so a reading taken right after a fill can still show the position from before it, and acting on it would trade twice.
4. It applies the rule, stores the floor and the recorded high, and sends one immediate-or-cancel limit order. Orders that shrink the position are reduce-only and may fill further from the mark than orders that grow it.
5. The venue reports the result through `onOrderResult`. Until then, or until `orderTimeout` passes, no second order goes out for that account. Results are idempotent: a repeated or unknown one is ignored, as Kinetiq recommends for the lane's callbacks.

`open` sends the first order. `reset(plan)` starts a running plan again from today's account value, with the same settings or new ones: it re-arms a plan that landed on its floor, changes the settings, or follows a deposit or withdrawal, which the contract can't tell apart from gains and losses. The new floor can be lower than the old one; the app says so before the owner confirms. `close(flatten)` stops the plan and, with `flatten`, sends a reduce-only order for the whole position. The owner can also close or withdraw on Hyperliquid directly at any time, and revoke the agent there.

## Safety checks in v0

- Readings older than `maxAge` revert; a missing price reverts.
- A reading must come from Hyperliquid state newer than the last order's result (or, if no result arrives, newer than the order plus `orderTimeout`).
- One order in flight per account, with a timeout so a lost result cannot freeze the plan.
- Every order carries a limit price: within `slippage` (1%) of the mark for orders that add risk, and within `protectSlippage` (5%) for orders that cut it. The data is a few hundred milliseconds old by the time an order lands, and in a crash a tight limit on a trim would leave the position unprotected, while an add that misses is harmless.
- Plans must stay inside these bounds: max loss 1% to 90%, start leverage at least 0.1×, cap from the start leverage up to 15×, multiplier at most 50, band 1% to 50%.
- A plan can only open on an account that holds no position in that market.
- A beta limit, `maxExposure`, fixed at deployment: no account's position grows past it (the deploy script's default is $10,000; 0 removes it). It sits inside the rule (`decide` in the contract and the simulator alike), so a plan at the limit isn't due and no keeper is called for nothing, while trims work as before. It bounds what a mistake in the contracts or the lane could cost any one account in the first weeks on mainnet. The app says so in the plan's note.
- If someone trades the account by hand, the next rebalance trades back toward the rule's target, turning a wrong-way position around if needed.

## The Elysium adapter

`contracts/src/elysium/ElysiumVenue.sol` connects Skyfloor to the owner's Hyperliquid account. It serves one Skyfloor contract, fixed when both are deployed (the deploy script gives the adapter the address Skyfloor is about to get), and has no owner.

- **Links.** Kinetiq's docs say a dapp's contract binds its HyperCore trading account on the ElysiumCoreWriter predeploy, and don't say whether one contract can bind more than one. So each user gets a contract of their own, an `ElysiumLink`, deployed by the venue when the user calls `link()` (CREATE2, so `linkAddress(account)` knows where it will be). The link binds only that account, with the venue's default registrar; it sends the venue's orders for it, receives their results from the lane (results go back to the contract that sent the intent) and passes them to the venue, which accepts a result for an account only from that account's link. HYPE sent with `link()` goes to the link's escrow for results, and anyone can top it up with `fundResults()`. The owner can switch registrar with `rebind`, which Kinetiq describes as how you change provider; nothing else about a link can change. If the lane allows many accounts per contract, links still work; they just weren't needed.
- **Reads.** The account value, the position and the mark price come from HyperCore's read precompiles, with the addresses and layouts HyperEVM uses (base `0x...0800`; position at `+0x13`, mark price at `+0x06`, asset info at `+0x0a`, account summary at `+0x0f`), checked against hyperliquid-dev's `hyper-evm-lib`. HyperCore units become 18 decimals: account value is USD x 1e6, sizes are size x 10^szDecimals, mark prices are price x 10^(6 - szDecimals). A bad argument makes a precompile burn all the gas it gets, so each read is capped at 100,000 gas. The reading's time is the HyperCore block stamp on Elysium's data, in whole seconds, rounded down, so a reading from the same second as a fill counts as older than it.
- **Orders.** Each order goes to the lane as a CoreWriter limit order (version 1, action 1): immediate-or-cancel, with the size rounded down to the asset's lot and the limit rounded to a valid tick (5 significant figures, at most 6 - szDecimals decimals) on the side that never reaches past it, both in units of 1e8. The client order id HyperCore sees is derived from the adapter's address and Skyfloor's id, so it can't clash with another app's ids on the same account.
- **Results.** The lane answers each link by intent nonce. The venue passes each result to Skyfloor once and ignores repeated or unknown ones. Nothing can take HYPE back out of a link's escrow. Without results, Skyfloor falls back on `orderTimeout`.
- **Refusals.** Main-dex perps only, and only the markets listed when the venue is deployed (`markets()`, fixed, no owner). An account that holds the market on isolated margin is refused: the floor counts the whole account behind the position, which only holds under cross margin.

What `IElysiumLane.sol` assumes, to be replaced by Kinetiq's real calls: `bind(account, registrar)` from the contract being bound, `boundAccount(app)`, `sendIntent(action)` for the caller's bound account returning a nonce, `depositEscrow(app)`, a result callback `onIntentResult(nonce, ok, filledSz)` to the sending contract with the filled size in HyperCore units, and `coreBlock()` returning the height and time of the HyperCore block that reads see. `test/mocks/MockHyperCore.sol` plays HyperCore behind those calls and rejects any order whose size isn't a whole number of lots or whose price isn't a valid tick, so a unit or rounding mistake fails the tests.

Before a plan starts, the owner's account needs funds on Hyperliquid, a link on Elysium (`link()`), the registrar approved as its agent on Hyperliquid, cross margin in the market, a leverage setting there above the plan's cap (Hyperliquid caps a position at that setting times the account value, and an order at the cap needs margin to spare), and no position in that market yet. The deploy script's default `minOrder` is $11 rather than Hyperliquid's $10, so an order rounded down to the lot still clears the exchange's minimum.

### Hyperliquid's side

The app (`site/live.html`, with `site/live.js` and `site/hyperliquid.js`) takes the owner through all of that and checks each part before it lets a plan open:

- **Funds first.** Hyperliquid only takes an agent approval from an account that has deposited, so funding is step 1.
- **The approval** is Hyperliquid's `approveAgent` user-signed action: an EIP-712 signature from the owner's wallet, no gas, on whichever chain the wallet is connected to (Hyperliquid reads `signatureChainId`). It is named "Skyfloor", so it can only replace an earlier Skyfloor approval and never another app's agent, and it asks for 170 days (Hyperliquid allows up to 180; if it refused the longer term, the app would ask for its 90-day default). The app reads the approval back from `extraAgents`.
- **Market settings** come from `activeAssetData`: cross margin, and a leverage setting of at least the next whole number above the plan's cap. A cap that leaves no such number under the market's maximum (`meta`) can't be opened. A position already open in the market blocks opening; positions in other markets get a warning, since they move the account value the floor is measured on.
- **On a running plan**, the app warns 21 days before the approval ends and offers to renew it, and says plainly when it has ended or when the lane no longer has the link bound (with a button to bind it again): in both cases Skyfloor can't trade and the floor isn't being held.

#### One agent per account

On Hyperliquid an agent belongs to one account: when an agent signs, HyperCore maps the signature back to the single account that approved it (`userRole` answers an agent address with that one user). The app as built asks every owner to approve the same address, the venue's `registrar`, which only works for the first owner: the next approval would fail or take the agent away from the first. Until the lane's answer is known, the app asks Hyperliquid who the agent belongs to before every approval and refuses, with nothing signed, when it already trades for another account (the Chrome test plays that case). The fix is one agent per account. With Kinetiq's signing service it is theirs to provide; with a registrar of Skyfloor's own, it would derive one key per account from a single secret and publish each account's agent address for the app to ask for. Mainnet waits for this, with Shared signers.

#### A registrar of Skyfloor's own

Kinetiq's design lets a dapp name its own registrar instead of Kinetiq's signing service. Running one would settle Shared signers (it signs only intents from Skyfloor's links) and One agent per account (it holds a key per account). Its Hyperliquid half is built: `keeper/src/hlsign.js` turns an order intent into a HyperCore order signed by the account's agent, the way Hyperliquid's SDK signs L1 actions, and derives each account's agent key from one secret. It reproduces the SDK's signing vectors, including a stop-market order, and the weekly live check has Hyperliquid recover the agent from an order signed on testnet and on mainnet. What waits for the lane's interface: how intents reach a registrar and results go back, and where each account's agent address is published for the app. The registrar would sign only limit orders (and stops, if the lane takes them) from Skyfloor's own links, in the venue's markets, within the beta limit; anything else stays unsigned.

Hyperliquid's API answers browsers from any site (CORS `*`), so the app calls it directly. The signing reproduces the Python SDK's test vectors (`test/hyperliquid.test.mjs`). A weekly workflow (`tools/hl-check.mjs`) checks the real API: CORS, the shapes of the answers the app reads, and an approval signed the app's way, sent to the testnet from a throwaway key with no funds, which Hyperliquid refuses with a message naming the signer it recovered; it must be that key. The Chrome test plays Hyperliquid's API with a stand-in that accepts an approval only if it recovers to the user under Hyperliquid's definition, rebuilt separately from the app's code.

## Invariant tests

`contracts/test/Invariants.t.sol` drives a plan through random sequences: the market moving 0.2% a step, sell-offs of up to 40 steps, order results arriving late, twice or never, the owner restarting the plan, and keepers calling at any moment. After every step it checks that the floor never falls, the account stays above the floor (give or take trading costs), leverage stays near the cap, and no order waits for a result that already came. `ElysiumInvariants.t.sol` runs the same sequences through `ElysiumVenue`, its lots and ticks, and the lane. The direction of each move comes from a hash: the fuzzer favours round numbers, and taking it from the seed's parity had left the market only rising, so the plan never traded.

## What can still go wrong

- **Gaps.** A move larger than about `1 / multiplier` between two reactions skips past the floor before the position can shrink. On Elysium a reaction takes the data's age (150 to 350 ms) plus the lane (about 100 ms); a crash faster than that still gets through. The simulator shows how often this happened in real history at hourly and daily speeds. A stop resting on HyperCore would narrow this further, if the lane takes trigger orders (see What Kinetiq has published).
- **Keepers.** If nobody calls `rebalance`, nothing protects the position. Skyfloor will run keepers, and anyone else can. A keeper reads every plan each block through `checkMany`, a hundred accounts per call, so its reads don't grow with every new plan and a modest RPC plan can carry many; an account whose reading fails is skipped without failing the rest. When an account's orders come back refused in a row, the keeper backs off, so a missing approval or a leverage setting that is too low costs a few tries rather than one on every reading: orders that add risk wait after two refusals (30 s, doubling to 30 minutes), orders that cut risk only after five (5 s, doubling), because a trim can miss its limit in a fast market and the next one must not wait. A fill clears the streak. With Hyperliquid's API set, a keeper also asks whether an account with refused orders still has its approval, and leaves it alone until the owner renews it; it never asks about an account whose orders fill, and if Hyperliquid can't be reached it sends anyway. Another keeper that doesn't back off spends its own gas and the account's escrow for results.
- **Price pushing.** A keeper cannot pick sizes, but a trader could push the mark to set off a rebalance and trade against it. The slippage bound limits the damage, and the venue only trades the markets it was deployed with (`SKYFLOOR_MARKETS`; for v0 BTC, ETH, SOL and HYPE), where pushing the mark costs more than it could win.
- **Shared signers.** An approval on Hyperliquid authorizes a signer, not a contract. If any contract can bind any account and route intents to a signer that account approved, then approving a signer shared between apps (Kinetiq's managed service) lets every contract that names it trade the account: it can't withdraw, but trades alone can lose money, for instance against a thin book. Skyfloor needs either a lane that binds an account only with that account's own consent, or a signer of its own that signs only intents from Skyfloor's links. Kinetiq hasn't said which applies; until it does, the app's "Skyfloor can place and cancel orders and nothing else" rests on one of them, and mainnet waits for the answer.
- **Shared accounts.** Other positions in the same account change its value and therefore the floor's meaning. Plans belong on an account of their own; the app warns when the account holds anything else.
- **Account settings.** The app checks them before a plan opens, but the owner can change them on Hyperliquid afterwards. With a leverage setting below the plan's cap, Hyperliquid rejects the orders that would take the position past it, and the position sits below its target; Skyfloor's keepers back off such an account (see Keepers).
- **The approval ends.** Hyperliquid approvals expire, at most 180 days after they are given, and only the owner's signature renews one. Once it ends, orders fail and the floor isn't held. The app warns three weeks ahead, and the Telegram alerts send the same warning 21, 7 and 1 days ahead to whoever watches the account; someone who watches neither won't know.
- **Chop.** In a market that goes nowhere the rule sells after dips and buys after bounces. That slowly spends the cushion and, if it lasts, walks the account down to the floor, where the plan stops. This is the price of the floor; the simulator puts a number on it.

## Fees

Skyfloor's fee is a Hyperliquid builder code: 0.025% of every fill, on top of Hyperliquid's own fees, collected by Hyperliquid for Skyfloor's builder address. The address and the rate are fixed in the venue at deployment (`SKYFLOOR_BUILDER`, `SKYFLOOR_BUILDER_FEE` in tenths of a basis point, at most Hyperliquid's 0.1% cap on perps), and every order the venue sends carries them. The account approves the fee once on Hyperliquid (`ApproveBuilderFee`, signed by the owner's wallet, no gas), in the same step as Skyfloor's agent; the app reads the rate from the venue and asks for exactly that. Hyperliquid refuses an order whose fee is above what the account approved, and never charges more. If the owner withdraws the approval, orders come back refused: the app says so on the running plan, and keepers back off the account until it is approved again. The builder address needs 100 USDC in its Hyperliquid perps account to collect, and claims through Hyperliquid's referral rewards.

The rate sits where the large apps on Hyperliquid sit. On CoinGecko's top ten builders by revenue (data from May 25, 2026): Phantom and Infinex 0.05%, Based 0.025%, PVP 0.038%, MetaMask 0.1%, Mass 0.055%, Tread.fi 0.02%, Insilico and Axiom 0.01%, Dreamcash 0%. Trading bots charge 0.035% to 0.1% a fill. Skyfloor trades more often than a person would, since every rebalance is a fill, so it takes the rate of the busiest of them, Based: on a $1,000 Balanced plan, the opening $2,000 order pays $0.50 to Skyfloor beside Hyperliquid's $0.90 taker fee. The simulator, the demo venue and the app count it; the live paper test keeps the 0.02% it was started with.

Whether the lane carries builder codes is open: HyperEVM's CoreWriter limit order has no such field, and `IElysiumLane.sendIntentWithBuilder` is a guess. Without it, the venue deploys without a builder and Skyfloor charges nothing until there is a way.

## What Kinetiq has published, and what it hasn't

From the [trading](https://elysium.kinetiq.xyz/docs/trading-on-hypercore-from-elysium) and [market data](https://elysium.kinetiq.xyz/docs/hypercore-market-data) pages:

- A dapp's contract binds the user's HyperCore account on the ElysiumCoreWriter predeploy and names a registrar: Kinetiq's managed signing service or its own agent. The HyperCore account approves that agent, which HyperCore lets place and cancel orders but never withdraw or transfer. The user can revoke it with one HyperCore action.
- Contracts emit order intents; the keeper signs each as the agent, about 100 ms from intent to resting order. Results come back to the contract only if it opts in and prefunds a small HYPE escrow for callback gas, and callbacks should deduplicate by intent nonce.
- Market data covers order books, oracle, mark and spot prices, balances and positions, at HyperCore block granularity (about 70 ms) and 150 to 350 ms fresh. Every response carries the HyperCore block height and timestamp it came from, and stale reads fail visibly. The sequencer attests to the data; HyperCore doesn't prove it.

Still missing, and assumed in `IElysiumLane.sol` until it is out:

- the predeploy and precompile addresses, function signatures and units, including whether Elysium's market-data precompile keeps HyperEVM's addresses and layouts
- whether lane intents take CoreWriter's action encoding, with immediate-or-cancel, reduce-only and client order ids
- the callback's format, and whether it carries the HyperCore block of the fill (that would let `validAfter` use block heights instead of seconds)
- how a contract reads the block stamp on market data
- whether builder codes ride along with lane orders (`sendIntentWithBuilder`; see Fees)
- who may bind an account: whether the lane needs the account's own consent to bind it to a contract, or only the signer's approval on Hyperliquid (see Shared signers)
- which address each account approves on HyperCore. An agent maps back to a single account there (`userRole` answers an agent with one user), so one registrar address can't be every account's agent: the lane has to give each bound account an agent of its own, and say where a dapp reads it (see One agent per account)
- whether an intent expires: whether a contract can give it a deadline, as Hyperliquid's own `expiresAfter` does, after which it never executes. Skyfloor stops waiting for an order after `orderTimeout` and may send the next one; an intent that executes later than that lands on top of it (SECURITY.md, Known limits). Skyfloor's own signer sets `expiresAfter` for this reason
- whether the lane can call a contract back within `sendIntent` itself; the venue records an order once `sendIntent` returns its nonce, so a result delivered before then would be dropped and Skyfloor would wait out `orderTimeout`
- whether an intent can be a trigger order (HyperCore's stop-market) and a cancel by client order id. With both, each plan could keep a reduce-only stop resting on HyperCore at the price where its cushion runs out (for a long, the mark less the cushion divided by the position's size), moved with every rebalance. It would fire inside HyperCore's own engine, without waiting on Elysium, the lane or a keeper, and still fire while any of them is down. In a true gap it fills at the next price, like any stop, so it narrows the gap risk rather than removing it.

## Live paper test

Before money is at stake, the strategy runs forward on live prices. `site/data/paper/config.json` fixes the plans (Careful, Balanced and Bold longs and a Balanced short, on HYPE, BTC, ETH and SOL) and the start, Dec 2, 2026 at 21:00 UTC; nothing in it changes afterwards. Every six hours a workflow appends Hyperliquid's latest 5-minute candles and hourly funding, recomputes every plan from the start through the simulator's engine, with plain leverage, a stop at the floor and 1x beside each, and republishes the site. Unlike the backtest, nothing about these plans was chosen after seeing the prices they run on.

## Next

1. Fit `IElysiumLane.sol` to Kinetiq's interfaces once they are out, and deploy to Elysium testnet.
2. Before any money goes in: Kinetiq's answer on who may bind an account (Shared signers), and an outside review of the contracts, the venue and the app, starting from SECURITY.md.
3. Mainnet with conservative limits.
