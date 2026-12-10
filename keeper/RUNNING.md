# Running a keeper

A plan is only protected while some keeper calls `rebalance` for it. If a keeper stops, or runs out of gas, nothing on-chain notices, so a keeper in production needs three things around it: a supervisor that restarts it, a second keeper elsewhere, and a monitor that alerts a person.

## What it needs

- A small Linux server with Docker (1 vCPU and 1 GB of memory are plenty).
- RPC endpoints for Elysium from two different providers.
- A key of its own, holding a little HYPE on Elysium for gas. Never the deployer's key and never a personal one: this key only pays for `rebalance` calls, which anyone may make.

## Set it up

1. On the server, clone the repository and go to `keeper/`.
2. `cp .env.example .env`, then `chmod 600 .env`. Fill in `RPC_URL` (both endpoints, comma-separated), `SKYFLOOR_ADDRESS` and `FROM_BLOCK` from the deployment.
3. Make a fresh key on the server and put it in `.env` as `KEEPER_KEY`, for example `echo "KEEPER_KEY=0x$(openssl rand -hex 32)" >> .env`. It never leaves the server.
4. `docker compose up -d --build`. The keeper prints its address at start (`docker compose logs keeper`); send it about 1 HYPE on Elysium.
5. `curl localhost:8080/health` should answer `"ok": true`.

## Watch it

Point an uptime monitor (UptimeRobot, Better Stack or any other) at `http://<server>:8080/health`, checking every minute and alerting on anything but HTTP 200, by Telegram or e-mail. That one check covers the server going down, the keeper stopping, rounds failing and gas running low. The answer explains itself:

| `problems` says | What to do |
| --- | --- |
| no round finished for N s, or N rounds failed in a row | The RPC endpoints or the chain are down. The keeper moves between endpoints on its own and restarts itself after five minutes without a round; if it keeps failing, check the providers. |
| gas balance … below … | Send HYPE on Elysium to the `keeper` address in the answer. The threshold is `MIN_BALANCE_HYPE`. |

`holdingBack` and `withoutApproval` count accounts whose orders keep coming back refused. That is not the keeper's problem: their owners need to renew the approval, approve Skyfloor's fee again or fix a setting on Hyperliquid, which the app tells them.

## Alerts for plan owners

The app warns about an approval that is about to end, a missing fee approval, a link that came unbound or orders being refused, but only to someone who opens it. The alerts service sends the same warnings to Telegram: whoever runs a plan opens the bot from the app's link (or sends it `/watch 0x…`) and hears when the plan needs them, and when it lands on its floor or stops.

1. Make a bot with @BotFather and put its token in `.env` as `TELEGRAM_BOT_TOKEN`. Keep `HYPERLIQUID_API` set, so it can warn 21, 7 and 1 days before an approval ends.
2. `docker compose --profile alerts up -d --build`. Watched accounts live in the `alerts-data` volume and survive restarts and updates.
3. Put the bot's username in the app's `deployments.json` as `alertsBot`, which shows the "Alerts on Telegram" link on a running plan.

It only sends public information: the contract's events and Hyperliquid's list of approvals. One server runs it; two would send every message twice.

## Run two

Run a second keeper on a different server and provider, with its own key. When both send a rebalance for the same account at once, one lands and the other reverts with `OrderPending`, costing only that transaction's gas.

## In an emergency

If plans trade wrongly (a fault in the contracts, the lane or the market data), stop the keepers on every server: `docker compose stop keeper`. No plan trades unless someone calls `rebalance`, so while Skyfloor's keepers are the only ones, that stops it. Anyone may still call it, so then tell the owners: from the chat set as `ALERTS_ADMIN_CHAT`, `/broadcast <message>` reaches every chat that watches an account. Owners can always stop a plan in the app, or close the position on Hyperliquid directly, and the beta limit bounds what any one account holds meanwhile.

## Update it

`git pull && docker compose up -d --build`. Plans don't need a keeper running at every moment, only often enough: a restart takes seconds.

## If its key leaks

The key can only pay gas for calls anyone can make. Move the HYPE out, make a new key, restart.
