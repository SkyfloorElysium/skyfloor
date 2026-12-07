# The demo: Skyfloor on test money, before the lane

Until Kinetiq's lane goes live, Skyfloor can run on Elysium in full except for the last step: the real contract and rule, the app, keepers and Telegram alerts, trading test money at Hyperliquid's live prices instead of a real account. `DemoVenue` stands in for Hyperliquid. Anyone gives their own account up to $1,000 of test dollars per claim (no more than $10,000 in one market), a feeder posts Hyperliquid's mark prices, and orders fill at the mark when their limit allows, paying 0.07% of the trade: Hyperliquid's 0.045% taker fee and Skyfloor's own 0.025%, as the real thing will. Only the feeder can post prices; only an account's owner can fund it or let Skyfloor trade it.

It is also the launch, rehearsed: the keepers, the alerts bot and the monitoring run on the real chain, with real RPC endpoints and real gas, weeks before real money depends on them.

## Run it

On a fresh Ubuntu or Debian server (one CPU and 1 GB of memory are enough), as root:

```sh
git clone --recurse-submodules https://github.com/SkyfloorElysium/skyfloor /opt/skyfloor
bash /opt/skyfloor/ops/setup.sh
```

`ops/setup.sh` installs Docker if it's missing and asks three things: the network (Elysium testnet by default, with Kinetiq's public RPC), the RPC endpoints, and a Telegram bot token for the alerts, which can be skipped. It makes three keys on the server itself, for the keeper, the price feeder and the deployer, and keeps them in `keeper/.env`, readable by root only: they are never printed and never leave the server. Then it shows their addresses and waits for HYPE on Elysium (testnet HYPE comes from Kinetiq's faucet):

| Address | Needs | Pays for |
|---|---|---|
| keeper | 0.05 HYPE or more | rebalances |
| feeder | 0.05 HYPE or more | prices: a post at most every 3 seconds when they move, at least every 20 seconds, about 60,000 gas each |
| deployer | 0.02 HYPE or more | deploying the demo, once |

Once the HYPE lands it deploys `DemoVenue` and a Skyfloor on it (`contracts/script/DeployDemo.s.sol`, with the same rule and limits as the real one), starts the keeper, the feeder and the alerts, and checks that the keeper's `/health` answers and the first price is posted. CI runs this same script on every push, against a local chain, then opens a plan on what it set up and checks that the keeper trades it.

At the end the script prints the demo's Skyfloor address and the block it was deployed in. To put the demo in the app, run the **Publish the demo** workflow (GitHub, Actions, Publish the demo, Run workflow) with those two: it writes the demo's entry in `site/deployments.json` from the chain itself, commits it and publishes the site. The home page then shows **Try the demo**, which opens the app at `live.html#elysium-testnet-demo`. There anyone connects a wallet, allows Skyfloor, adds test dollars and opens a plan.

`/health` is published on port 8080 for an outside monitor, which `keeper/RUNNING.md` describes; it answers 503 when the keeper stops or runs low on gas. The services' logs: `docker compose -f keeper/docker-compose.yml --profile demo logs -f`.

To update, pull and run the script again: it keeps the keys and the deployment, rebuilds and restarts what changed.

```sh
git -C /opt/skyfloor pull && bash /opt/skyfloor/ops/setup.sh
```

The demo trades at Hyperliquid mainnet's prices on either network. On Elysium mainnet the gas is real HYPE, and the workflow then asks for the public RPC to publish.

## Retiring it

When the real deployment is published, the demo can keep running beside it: its containers go by their own name (`skyfloor-demo`), so a real keeper on the same server, from its own checkout, stays apart. Move the demo's `/health` off the real keeper's port once, with `PUBLISH_PORT=8081 bash ops/setup.sh`. Or it can stop: remove its entry from `site/deployments.json` and run `docker compose -f keeper/docker-compose.yml --profile demo --profile alerts down` in the demo's checkout.
