#!/usr/bin/env bash
# Sets up a server to run the Skyfloor demo: test money on Elysium at Hyperliquid's live prices, with
# the keeper, the price feeder and, given a Telegram bot token, the alerts. On a fresh Ubuntu or Debian
# server, as root:
#
#   git clone --recurse-submodules https://github.com/SkyfloorElysium/skyfloor /opt/skyfloor
#   bash /opt/skyfloor/ops/setup.sh
#
# It asks which network and RPC to use, makes the keys on the server itself (they stay in keeper/.env,
# readable by root only, and are never printed), shows the addresses to send HYPE to and waits for it,
# deploys the demo, starts everything and checks that it runs. Running it again keeps what is done, and
# is how to update: git pull, then run it again.
# Without questions, as CI runs it: SKYFLOOR_YES=1 with SKYFLOOR_NETWORK and RPC_URL in the environment.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV="$here/keeper/.env"
COMPOSE=(docker compose -f "$here/keeper/docker-compose.yml")

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
setting() { grep -E "^$1=" "$ENV" 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }
put() { # put NAME VALUE into keeper/.env, replacing an earlier value
  touch "$ENV" && chmod 600 "$ENV"
  { grep -vE "^$1=" "$ENV" || true; printf '%s=%s\n' "$1" "$2"; } > "$ENV.new"
  mv "$ENV.new" "$ENV" && chmod 600 "$ENV"
}
keep() { # keep NAME DEFAULT: the environment, then keeper/.env, then the default
  local value="${!1:-}"
  [ -n "$value" ] || value="$(setting "$1")"
  put "$1" "${value:-$2}"
}
ask() { # ask NAME "question" "default": the environment, then keeper/.env, then the question
  local name="$1" question="$2" default="${3:-}" answer
  [ -n "${!name:-}" ] && return
  answer="$(setting "$name")"
  if [ -z "$answer" ]; then
    if [ "${SKYFLOOR_YES:-}" = 1 ]; then answer="$default"; else read -r -p "$question${default:+ [$default]}: " answer; answer="${answer:-$default}"; fi
  fi
  printf -v "$name" '%s' "$answer"
}
enough() { awk -v b="$1" -v m="$2" 'BEGIN { exit !(b + 0 >= m + 0) }'; }
# Node with viem, in the keeper's own image, with keeper/.env loaded
node_in() { "${COMPOSE[@]}" run --rm --no-deps -T "${@:2}" keeper node --input-type=module -e "$1"; }

say "1/6 Docker"
if ! docker compose version >/dev/null 2>&1; then
  [ "$(id -u)" = 0 ] || die "Docker isn't installed. Run this as root (sudo bash ops/setup.sh) to install it."
  curl -fsSL https://get.docker.com | sh
fi
[ -d "$here/.git" ] && git -C "$here" submodule update --init --recursive >/dev/null

say "2/6 Network and settings"
ask SKYFLOOR_NETWORK "Network: testnet (free HYPE from Kinetiq's faucet) or mainnet" "testnet"
case "$SKYFLOOR_NETWORK" in
  testnet) chain=99801 public="https://testnet-rpc.elysium.kinetiq.xyz" app_id=elysium-testnet-demo ;;
  mainnet) chain=99901 public="" app_id=elysium-demo ;;
  local) chain=31337 public="" app_id=local-demo ;; # CI: a local chain
  *) die "SKYFLOOR_NETWORK is testnet or mainnet." ;;
esac
before="$(setting SKYFLOOR_NETWORK)"
[ -z "$before" ] || [ "$before" = "$SKYFLOOR_NETWORK" ] || die "keeper/.env is set up for $before. To start over on $SKYFLOOR_NETWORK, stop everything (docker compose -f keeper/docker-compose.yml --profile demo --profile alerts down), move keeper/.env somewhere safe (its keys may still hold HYPE) and run this again."
ask RPC_URL "Elysium RPC endpoints, comma-separated, a private one first if you have one" "$public"
[ -n "$RPC_URL" ] || die "Give an RPC endpoint for Elysium $SKYFLOOR_NETWORK."
ask TELEGRAM_BOT_TOKEN "Telegram bot token from @BotFather, for the alerts (Enter to skip)" ""
put SKYFLOOR_NETWORK "$SKYFLOOR_NETWORK"
put COMPOSE_PROJECT_NAME skyfloor-demo # docker compose's name for these containers, apart from a real keeper's
put RPC_URL "$RPC_URL"
put CHAIN_ID "$chain"
put HEALTH_PORT 8080 # inside the container; PUBLISH_PORT picks the server's port
keep PUBLISH_PORT 8080
PORT="$(setting PUBLISH_PORT)"
put APP_URL "https://skyfloorelysium.github.io/skyfloor/live.html#$app_id"
keep HYPERLIQUID_API "https://api.hyperliquid.xyz" # the demo trades at mainnet prices
keep MIN_BALANCE_HYPE 0.02
keep INTERVAL_MS 1000 # a round a second is plenty for test money, and kinder to a public RPC
[ -n "$TELEGRAM_BOT_TOKEN" ] && put TELEGRAM_BOT_TOKEN "$TELEGRAM_BOT_TOKEN"
[ -n "${ALERTS_ADMIN_CHAT:-}" ] && put ALERTS_ADMIN_CHAT "$ALERTS_ADMIN_CHAT"
for key in KEEPER_KEY FEEDER_KEY DEPLOYER_KEY; do keep "$key" "0x$(openssl rand -hex 32)"; done
"${COMPOSE[@]}" --profile demo --profile alerts build -q

say "3/6 Gas"
addresses="$(node_in 'import { privateKeyToAccount as a } from "viem/accounts";
const e = process.env; console.log([e.KEEPER_KEY, e.FEEDER_KEY, e.DEPLOYER_KEY].map((k) => a(k).address).join(" "));')" ||
  die "Couldn't read the keys in keeper/.env: KEEPER_KEY, FEEDER_KEY and DEPLOYER_KEY are 0x and 64 hex digits."
read -r keeper feeder deployer <<< "$addresses"
balances() { node_in "import { createPublicClient, formatEther, http } from 'viem';
const c = createPublicClient({ transport: http(process.env.RPC_URL.split(',')[0].trim()) });
const out = [];
for (const a of ['$keeper', '$feeder', '$deployer']) out.push(formatEther(await c.getBalance({ address: a })));
console.log(out.join(' '));"; }
deployed="$(setting SKYFLOOR_ADDRESS)"
unread=0
while true; do
  if ! got="$(balances 2>/dev/null)" || [ -z "$got" ]; then
    unread=$((unread + 1))
    [ "$unread" -lt 4 ] || die "Can't read balances from $(echo "$RPC_URL" | cut -d, -f1): check RPC_URL in keeper/.env."
    sleep 5 && continue
  fi
  unread=0
  read -r bk bf bd <<< "$got"
  if enough "$bk" 0.05 && enough "$bf" 0.05 && { [ -n "$deployed" ] || enough "$bd" 0.02; }; then break; fi
  echo "Send HYPE on Elysium $SKYFLOOR_NETWORK to these addresses (checking again every 15 s, Ctrl+C to stop and rerun later):"
  echo "  keeper   $keeper   has $bk, needs 0.05 or more (it pays for rebalances)"
  echo "  feeder   $feeder   has $bf, needs 0.05 or more (it posts prices)"
  [ -n "$deployed" ] || echo "  deployer $deployer   has $bd, needs 0.02 or more (deploys the demo once)"
  sleep 15
done
echo "keeper $bk HYPE, feeder $bf HYPE"

say "4/6 The demo's contracts"
if [ -z "$deployed" ]; then
  secrets="$(mktemp)" && chmod 600 "$secrets"
  printf 'DEPLOYER_KEY=%s\nDEMO_FEEDER=%s\n' "$(setting DEPLOYER_KEY)" "$feeder" > "$secrets"
  rpc="$(echo "$RPC_URL" | cut -d, -f1 | tr -d ' ')"
  docker run --rm -u 0 --add-host host.docker.internal:host-gateway --env-file "$secrets" \
    -v "$here/contracts:/contracts" -w /contracts ghcr.io/foundry-rs/foundry:latest \
    "forge script script/DeployDemo.s.sol --rpc-url '$rpc' --broadcast --slow" > "$here/ops/deploy.log" 2>&1 || true
  rm -f "$secrets"
  grep -E "deployed at" "$here/ops/deploy.log" || { tail -n 30 "$here/ops/deploy.log"; die "The deployment didn't go through: forge's output is above and in ops/deploy.log."; }
  made="$(node_in 'import { readFileSync } from "node:fs";
import { getAddress } from "viem";
const r = JSON.parse(readFileSync(`/b/DeployDemo.s.sol/${process.env.CHAIN_ID}/run-latest.json`, "utf8"));
const made = (name) => getAddress(r.transactions.find((t) => t.contractName === name && t.transactionType === "CREATE").contractAddress);
console.log(made("DemoVenue"), made("Skyfloor"), Math.min(...r.receipts.map((x) => Number(x.blockNumber))));' -v "$here/contracts/broadcast:/b:ro")" ||
    die "Couldn't read the deployment's record in contracts/broadcast."
  read -r venue sky from <<< "$made"
  [[ "$sky" =~ ^0x[0-9a-fA-F]{40}$ && "$venue" =~ ^0x[0-9a-fA-F]{40}$ && "$from" =~ ^[0-9]+$ ]] || die "The deployment's record doesn't name both contracts: see ops/deploy.log."
  put DEMO_VENUE "$venue"
  put SKYFLOOR_ADDRESS "$sky"
  put FROM_BLOCK "$from"
  deployed="$sky"
fi
echo "Skyfloor (demo) $deployed on the venue $(setting DEMO_VENUE), from block $(setting FROM_BLOCK)"

say "5/6 Keeper, price feeder$( [ -n "$(setting TELEGRAM_BOT_TOKEN)" ] && echo ' and alerts')"
profiles=(--profile demo)
[ -n "$(setting TELEGRAM_BOT_TOKEN)" ] && profiles+=(--profile alerts)
"${COMPOSE[@]}" "${profiles[@]}" up -d
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; fi

say "6/6 Checking it runs"
health="" posted=""
for _ in $(seq 60); do
  health="$(curl -fs "http://127.0.0.1:$PORT/health" || true)"
  posted="$(node_in "import { createPublicClient, http, parseAbi } from 'viem';
const c = createPublicClient({ transport: http(process.env.RPC_URL.split(',')[0].trim()) });
console.log(await c.readContract({ address: process.env.DEMO_VENUE, abi: parseAbi(['function mark(uint32) view returns (uint256)']), functionName: 'mark', args: [159] }) > 0n);" 2>/dev/null || true)"
  if [ -n "$health" ] && [ "$posted" = true ]; then break; fi
  sleep 3
done
[ -n "$health" ] || die "The keeper's /health doesn't answer: docker compose -f keeper/docker-compose.yml logs keeper"
[ "$posted" = true ] || die "The feeder hasn't posted a price: docker compose -f keeper/docker-compose.yml --profile demo logs feeder"
echo "$health"

say "Running."
echo "To put the demo in the app, run the \"Publish the demo\" workflow on GitHub (Actions tab), or send Claude this line:"
echo "  demo on Elysium $SKYFLOOR_NETWORK: skyfloor $(setting SKYFLOOR_ADDRESS) from block $(setting FROM_BLOCK)"
echo "Watch the services: docker compose -f $here/keeper/docker-compose.yml --profile demo logs -f"
echo "Outside monitor: http://<this server>:$PORT/health answers 503 when the keeper stops or runs low on gas."
