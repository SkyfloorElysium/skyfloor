# Launching Skyfloor on a network

The order of things on the day Skyfloor goes live, so nothing is done from memory. All of it waits for Kinetiq's lane: `IElysiumLane.sol` gets fitted to their published interface first (SPEC.md, What Kinetiq has published), and their answer on who may bind an account decides whose signer users approve (SPEC.md, Shared signers).

## 1. Before deploying

- `IElysiumLane.sol` matches Kinetiq's interface, and every test passes: `forge test`, `npm test`, the keeper's tests, `python3 e2e/live.py`.
- The registrar is decided: Kinetiq's managed signer, if binding needs the account's own consent, or a signer of Skyfloor's own that signs only its links' intents.
- Each account approves an agent of its own (SPEC.md, One agent per account): two test accounts asked to approve must be shown two different addresses.
- The weekly Hyperliquid API check is green (or run `node tools/hl-check.mjs` from a machine that reaches Hyperliquid).
- The Elysium precompiles check is green with the precompiles answering (`tools/elysium-check.mjs`, pointed at the network with `--rpc` and `--chain-id`): it gives the market ids `SKYFLOOR_MARKETS` takes there.
- Skyfloor's fee: the lane carries builder codes (SPEC.md, Fees), and the builder address is one the team holds the key to offline, with 100 USDC in its Hyperliquid perps account so it can collect. Without builder codes in the lane, leave `SKYFLOOR_BUILDER` unset and Skyfloor charges nothing.

## 2. Deploy

From `contracts/`, with the deployer's key in Foundry's keystore (never in a file in the repository):

```sh
ELYSIUM_LANE=0x… ELYSIUM_DATA=0x… ELYSIUM_REGISTRAR=0x… \
SKYFLOOR_MARKETS=0,1,5,159 SKYFLOOR_BUILDER=0x… \
forge script script/Deploy.s.sol --rpc-url $ELYSIUM_RPC_URL --account deployer --broadcast
```

`SKYFLOOR_MARKETS` are BTC, ETH, SOL and HYPE on mainnet (the weekly check confirms the ids). The fee defaults to 0.025% (`SKYFLOOR_BUILDER_FEE=25`, in tenths of a basis point), and the position limit to $10,000 (`SKYFLOOR_MAX_EXPOSURE`). Verify both contracts' source on the explorer.

## 3. Publish the deployment to the app

```sh
node tools/deployment.mjs --rpc $ELYSIUM_RPC_URL --skyfloor 0x… --public-rpc https://… \
  --id elysium --name Elysium --explorer https://… --alerts-bot <bot username>
```

It reads the venue, the markets and the deployment block from the chain, refuses a Skyfloor and venue that don't belong together, and prints the registrar users will approve on Hyperliquid and the builder and fee they will approve beside it: check both against step 1. Only `--public-rpc` goes into the file; `ELYSIUM_RPC_URL` may carry a key and stays out. Commit `site/deployments.json`: from then on CI checks the entry against the chain on every push. The home page still says Skyfloor isn't live and points to the demo (`site/index.html`, its `.soon` line and `#demoLink`): change both in the same commit, and keep or retire the demo as `DEMO.md` says. The tool lists real entries before the demo, so `live.html` without a `#id` opens the real one.

## 4. Keepers and alerts

- Two keepers on two servers from different providers (`keeper/RUNNING.md`), `FROM_BLOCK` from the entry, each with its own key and about 1 HYPE for gas.
- An uptime monitor on each keeper's `/health`, alerting a person.
- The Telegram alerts beside one keeper (`docker compose --profile alerts up -d`), with `ALERTS_ADMIN_CHAT` set.

## 5. A first plan with our own money

$50 to $100 on a fresh account: approve on Hyperliquid, link, open; see the order fill on Hyperliquid, the alerts arrive, a trim after a move, then stop and sell. Only then announce it.

## 6. During the beta

Watch the keepers' `/health`, the alerts' admin chat and the live paper test. In an emergency, `keeper/RUNNING.md` says what to do. The position limit is fixed in the contract: raising it means a new deployment, published with step 3, and owners moving their plans over.
