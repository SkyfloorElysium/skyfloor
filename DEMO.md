# The demo: Skyfloor on test money, before the lane

Until Kinetiq's lane goes live, Skyfloor can run on Elysium in full except for the last step: the real contract and rule, the app, keepers and Telegram alerts, trading test money at Hyperliquid's live prices instead of a real account. `DemoVenue` stands in for Hyperliquid. Anyone gives their own account up to $1,000 of test dollars per claim (no more than $10,000 in one market), a feeder posts Hyperliquid's mark prices, and orders fill at the mark when their limit allows, paying Hyperliquid's 0.045% taker fee. Only the feeder can post prices; only an account's owner can fund it or let Skyfloor trade it.

It is also the launch, rehearsed: the keepers, the alerts bot and the monitoring run on the real chain, with real RPC endpoints and real gas, weeks before real money depends on them.

## Run it

1. On the server, make two keys, one for the feeder and one for the keeper, as in `keeper/RUNNING.md`. Send each about 1 HYPE on Elysium. The feeder posts at most every 3 seconds when prices move and at least every 20 seconds, about 60,000 gas a post.
2. Deploy, from `contracts/`, with the feeder's address:
   ```sh
   DEMO_FEEDER=0x… forge script script/DeployDemo.s.sol --rpc-url $ELYSIUM_RPC_URL --account deployer --broadcast
   ```
3. Publish it to the app, then commit `site/deployments.json`:
   ```sh
   node tools/deployment.mjs --demo --rpc $ELYSIUM_RPC_URL --skyfloor 0x… --public-rpc https://… \
     --id elysium-demo --name "Elysium · test money" --names BTC:0,ETH:1,SOL:5,HYPE:159 --alerts-bot <bot username>
   ```
4. In `keeper/.env` on the server: `RPC_URL`, `KEEPER_KEY`, `SKYFLOOR_ADDRESS` (the demo's Skyfloor), `FROM_BLOCK`, `FEEDER_KEY`, `DEMO_VENUE`, and for the alerts `TELEGRAM_BOT_TOKEN` and `ALERTS_ADMIN_CHAT`. Then:
   ```sh
   docker compose --profile demo --profile alerts up -d --build
   ```
5. Open the app at `live.html#elysium-demo`, connect, allow Skyfloor, add test dollars and open a plan. The feeder's log shows each post; the keeper's `/health` shows the plan.

## Retiring it

When the real deployment is published, the demo can keep running beside it (`ENV_FILE=.env.demo PUBLISH_PORT=8081 docker compose -p skyfloor-demo --profile demo up -d`), or stop: remove its entry from `site/deployments.json` and `docker compose -p skyfloor-demo down`.
