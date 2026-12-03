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

`holdingBack` and `withoutApproval` count accounts whose orders keep coming back refused. That is not the keeper's problem: their owners need to renew the approval or fix a setting on Hyperliquid, which the app tells them.

## Run two

Run a second keeper on a different server and provider, with its own key. When both send a rebalance for the same account at once, one lands and the other reverts with `OrderPending`, costing only that transaction's gas.

## Update it

`git pull && docker compose up -d --build`. Plans don't need a keeper running at every moment, only often enough: a restart takes seconds.

## If its key leaks

The key can only pay gas for calls anyone can make. Move the HYPE out, make a new key, restart.
