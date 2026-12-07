// Writes a network's entry in site/deployments.json from the chain itself, or checks one against it.
// The app trusts that file: users approve, on Hyperliquid, whatever registrar the venue named there
// names, so an address typed by hand is a risk. This reads everything it can from the contracts and
// refuses a Skyfloor and a venue that don't belong together.
//
//   node tools/deployment.mjs --rpc <url> --skyfloor <address> --public-rpc <url> --id elysium --name Elysium
//        [--hyperliquid Mainnet|Testnet] [--names HYPE:159,BTC:0] [--escrow 0.01] [--explorer <url>]
//        [--alerts-bot <username>] [--from-block <n>] [--out site/deployments.json]
//   node tools/deployment.mjs --demo --rpc <url> --skyfloor <address> --public-rpc <url> --id elysium-demo
//        --name Elysium --names HYPE:159,BTC:0,ETH:1,SOL:5 [--from-block <n>] [--explorer <url>] [--alerts-bot <username>]
//   node tools/deployment.mjs --check [--out site/deployments.json]
//
// --demo publishes the test-money demo (DemoVenue): its markets are the ones --names lists, which the feeder
// posts prices for. --name is the chain's (wallets show it); the app adds that it is the demo.
// .github/workflows/publish-demo.yml runs it for a demo that ops/setup.sh deployed. --rpc may be a private endpoint; only --public-rpc goes into the file, for the app. Market names come
// from Hyperliquid's list of markets unless --names gives them. --check reads every entry back from
// its own public RPC and exits 1 on any difference.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, getAddress, http, parseAbi } from "viem";

const skyAbi = parseAbi([
  "function venue() view returns (address)",
  "function maxExposure() view returns (uint256)",
  "function minOrder() view returns (uint256)",
]);
const venueAbi = parseAbi([
  "function trader() view returns (address)",
  "function registrar() view returns (address)",
  "function markets() view returns (uint32[])",
  "function builder() view returns (address)",
  "function builderFee() view returns (uint16)",
]);
const demoAbi = parseAbi(["function feeder() view returns (address)"]);
const HL = {
  Mainnet: { api: "https://api.hyperliquid.xyz", app: "https://app.hyperliquid.xyz" },
  Testnet: { api: "https://api.hyperliquid-testnet.xyz", app: "https://app.hyperliquid-testnet.xyz" },
};

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected ${argv[i]}`);
    const key = argv[i].slice(2);
    out[key] = argv[i + 1] === undefined || argv[i + 1].startsWith("--") ? true : argv[++i];
  }
  return out;
}

// The first block where `address` has code, by bisection.
async function deployedAt(client, address) {
  const head = await client.getBlockNumber();
  if (!(await client.getCode({ address, blockNumber: head }))) throw new Error(`no contract at ${address}`);
  let lo = 0n, hi = head;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await client.getCode({ address, blockNumber: mid })) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

async function marketNames(ids, names, chain) {
  if (names) {
    const given = Object.fromEntries(String(names).split(",").map((p) => p.split(":")).map(([n, id]) => [n.trim(), Number(id)]));
    const listed = Object.values(given).sort((a, b) => a - b), onChain = [...ids].sort((a, b) => a - b);
    if (JSON.stringify(listed) !== JSON.stringify(onChain)) throw new Error(`--names lists ${listed}, the venue trades ${onChain}`);
    return given;
  }
  const res = await fetch(HL[chain].api + "/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "meta" }) });
  const universe = (await res.json())?.universe || [];
  return Object.fromEntries(ids.map((id) => {
    if (!universe[id]?.name) throw new Error(`Hyperliquid has no market ${id}`);
    return [universe[id].name, id];
  }));
}

// What the chain says about the deployment behind `skyfloor`.
export async function readDeployment({ rpc, skyfloor, fromBlock }) {
  const client = createPublicClient({ transport: http(rpc) });
  skyfloor = getAddress(skyfloor);
  const read = (address, abi, functionName) => client.readContract({ address, abi, functionName });
  const venue = getAddress(await read(skyfloor, skyAbi, "venue"));
  const trader = getAddress(await read(venue, venueAbi, "trader"));
  if (trader !== skyfloor) throw new Error(`the venue ${venue} serves ${trader}, not ${skyfloor}`);
  return {
    chainId: await client.getChainId(),
    skyfloor,
    venue,
    registrar: getAddress(await read(venue, venueAbi, "registrar")),
    markets: (await read(venue, venueAbi, "markets")).map(Number),
    builder: getAddress(await read(venue, venueAbi, "builder")),
    builderFee: Number(await read(venue, venueAbi, "builderFee")),
    maxExposure: await read(skyfloor, skyAbi, "maxExposure"),
    fromBlock: fromBlock !== undefined ? Number(fromBlock) : Number(await deployedAt(client, skyfloor)),
  };
}

// The same for the demo: a Skyfloor on a DemoVenue, which has a feeder instead of a registrar and markets.
export async function readDemo({ rpc, skyfloor, fromBlock }) {
  const client = createPublicClient({ transport: http(rpc) });
  skyfloor = getAddress(skyfloor);
  const venue = getAddress(await client.readContract({ address: skyfloor, abi: skyAbi, functionName: "venue" }));
  const feeder = await client.readContract({ address: venue, abi: demoAbi, functionName: "feeder" }).catch(() => null);
  if (!feeder) throw new Error(`${venue} is not a demo venue`);
  return {
    chainId: await client.getChainId(),
    skyfloor,
    venue,
    feeder: getAddress(feeder),
    fromBlock: fromBlock !== undefined ? Number(fromBlock) : Number(await deployedAt(client, skyfloor)),
  };
}

async function demoEntryFor(o) {
  const d = await readDemo({ rpc: o.rpc, skyfloor: o.skyfloor, fromBlock: o["from-block"] });
  if (!o.names) throw new Error("--names: the markets the feeder posts, e.g. HYPE:159,BTC:0");
  if (!/^https?:\/\//.test(o["public-rpc"] || "")) throw new Error("--public-rpc: the RPC URL the app may publish");
  const assets = Object.fromEntries(String(o.names).split(",").map((p) => p.split(":")).map(([n, id]) => [n.trim(), Number(id)]));
  const entry = {
    id: o.id,
    name: o.name,
    chainId: d.chainId,
    rpc: o["public-rpc"],
    ...(o.explorer ? { explorer: o.explorer } : {}),
    skyfloor: d.skyfloor,
    venue: d.venue,
    testVenue: true,
    ...(o["alerts-bot"] ? { alertsBot: o["alerts-bot"] } : {}),
    fromBlock: d.fromBlock,
    assets,
  };
  if (!entry.id || !entry.name) throw new Error("--id and --name name the network in the app");
  return { entry, d };
}

export async function entryFor(o) {
  if (o.demo) return demoEntryFor(o);
  const d = await readDeployment({ rpc: o.rpc, skyfloor: o.skyfloor, fromBlock: o["from-block"] });
  const chain = o.hyperliquid || "Mainnet";
  if (!HL[chain]) throw new Error("--hyperliquid is Mainnet or Testnet");
  if (!/^https?:\/\//.test(o["public-rpc"] || "")) throw new Error("--public-rpc: the RPC URL the app may publish");
  if (o["alerts-bot"] && !/^[A-Za-z0-9_]{5,32}$/.test(o["alerts-bot"])) throw new Error("--alerts-bot: a Telegram username");
  const entry = {
    id: o.id,
    name: o.name,
    chainId: d.chainId,
    rpc: o["public-rpc"],
    ...(o.explorer ? { explorer: o.explorer } : {}),
    skyfloor: d.skyfloor,
    venue: d.venue,
    venueKind: "elysium",
    resultsEscrow: String(o.escrow ?? "0.01"),
    hyperliquid: { ...HL[chain], chain },
    ...(o["alerts-bot"] ? { alertsBot: o["alerts-bot"] } : {}),
    fromBlock: d.fromBlock,
    assets: await marketNames(d.markets, o.names, chain),
  };
  if (!entry.id || !entry.name) throw new Error("--id and --name name the network in the app");
  return { entry, d };
}

// Every difference between a published entry and its chain, as readable lines.
export async function differences(entry) {
  const out = [];
  if (entry.testVenue) {
    const d = await readDemo({ rpc: entry.rpc, skyfloor: entry.skyfloor, fromBlock: entry.fromBlock });
    if (d.chainId !== entry.chainId) out.push(`${entry.id}: chain ${d.chainId}, the file says ${entry.chainId}`);
    if (d.venue !== getAddress(entry.venue)) out.push(`${entry.id}: venue ${d.venue}, the file says ${entry.venue}`);
    return out;
  }
  const d = await readDeployment({ rpc: entry.rpc, skyfloor: entry.skyfloor, fromBlock: entry.fromBlock });
  if (d.chainId !== entry.chainId) out.push(`${entry.id}: chain ${d.chainId}, the file says ${entry.chainId}`);
  if (d.venue !== getAddress(entry.venue)) out.push(`${entry.id}: venue ${d.venue}, the file says ${entry.venue}`);
  const listed = Object.values(entry.assets || {}).map(Number).sort((a, b) => a - b);
  const trades = [...d.markets].sort((a, b) => a - b);
  if (JSON.stringify(listed) !== JSON.stringify(trades)) out.push(`${entry.id}: the venue trades ${trades}, the file lists ${listed}`);
  return out;
}

// The networks with `entry` in place of any of the same id: real deployments first, then demos, so
// live.html opens a real one when its address names no network.
export function place(networks, entry) {
  const all = [...networks.filter((n) => n.id !== entry.id), entry];
  return [...all.filter((n) => !n.testVenue), ...all.filter((n) => n.testVenue)];
}

async function main() {
  const o = args(process.argv.slice(2));
  const file = o.out ? resolve(o.out) : fileURLToPath(new URL("../site/deployments.json", import.meta.url));
  const doc = JSON.parse(readFileSync(file, "utf8"));
  if (o.check) {
    const problems = (await Promise.all(doc.networks.map(differences))).flat();
    for (const p of problems) console.error(p);
    console.log(problems.length ? `${problems.length} difference(s)` : `${doc.networks.length} network(s) match their chains`);
    process.exit(problems.length ? 1 : 0);
  }
  const { entry, d } = await entryFor(o);
  doc.networks = place(doc.networks, entry);
  writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
  if (o.demo) {
    console.log(`${entry.name}: Skyfloor ${d.skyfloor} on the demo venue ${d.venue}; prices posted by ${d.feeder}; from block ${d.fromBlock}`);
    return;
  }
  console.log(`${entry.name}: Skyfloor ${d.skyfloor}, venue ${d.venue}, registrar ${d.registrar}`);
  console.log(`  markets ${Object.entries(entry.assets).map(([n, id]) => `${n} ${id}`).join(", ")}; from block ${d.fromBlock}; position limit ${d.maxExposure / 10n ** 18n} USD`);
  console.log(`  Users approve ${d.registrar} on Hyperliquid. Check it is the signer you run or chose.`);
  console.log(d.builderFee
    ? `  Skyfloor's fee: ${d.builderFee / 1000}% of each fill, to the builder ${d.builder}. Check it is your address, holding 100 USDC on Hyperliquid.`
    : "  No builder code: Skyfloor charges no fee.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
