// Runs the demo's price feeder. Settings come from the environment or keeper/.env:
//   RPC_URL           Elysium RPC endpoints, comma-separated
//   FEEDER_KEY        the feeder's own key: the address the demo venue was deployed with (DEMO_FEEDER)
//   DEMO_VENUE        the demo venue
//   CHAIN_ID          default 99901 (Elysium)
//   MARKETS           Hyperliquid's names and ids to post, default "BTC:0,ETH:1,SOL:5,HYPE:159"
//   HYPERLIQUID_API   where prices come from (default https://api.hyperliquid.xyz)
//   FEED_EVERY_MS     how often to look at prices (default 3000)
//   FEED_MIN_MOVE     post when a price moved this much (default 0.0005, that is 0.05%)
//   FEED_MAX_QUIET_S  post at least this often anyway (default 20)
//   RESTART_AFTER_S   exit after this long without a successful round, for the supervisor (default 300)
import { createPublicClient, createWalletClient, defineChain, fallback, getAddress, http } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { MARKETS } from "./alerts.js";
import { createFeeder, demoAbi } from "./feeder.js";
import { rpcUrls } from "./health.js";

try {
  process.loadEnvFile(new URL("../.env", import.meta.url));
} catch {
  // no .env file: use the environment as it is
}
const need = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Set ${name} in the environment or in keeper/.env`);
  return v;
};
const stamp = () => new Date().toISOString();

const urls = rpcUrls(need("RPC_URL"));
const chain = defineChain({
  id: Number(process.env.CHAIN_ID || 99901),
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: urls } },
});
const transport = urls.length > 1 ? fallback(urls.map((u) => http(u))) : http(urls[0]);
const account = privateKeyToAccount(need("FEEDER_KEY"), { nonceManager });
const publicClient = createPublicClient({ chain, transport });
const venue = getAddress(need("DEMO_VENUE"));
const markets = process.env.MARKETS
  ? Object.fromEntries(process.env.MARKETS.split(",").map((pair) => pair.split(":")).map(([name, id]) => [name.trim(), Number(id)]))
  : Object.fromEntries(Object.entries(MARKETS).map(([id, name]) => [name, Number(id)]));

const allowed = await publicClient.readContract({ address: venue, abi: demoAbi, functionName: "feeder" });
if (getAddress(allowed) !== account.address) throw new Error(`The demo venue takes prices from ${allowed}, and FEEDER_KEY is ${account.address}`);

const feeder = createFeeder({
  publicClient,
  walletClient: createWalletClient({ chain, transport, account }),
  venue,
  markets,
  api: process.env.HYPERLIQUID_API || undefined,
  minMove: Number(process.env.FEED_MIN_MOVE || 0.0005),
  maxQuietMs: Number(process.env.FEED_MAX_QUIET_S || 20) * 1000,
  log: (msg, data) => console.log(stamp(), msg, JSON.stringify(data)),
});

let running = true;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { running = false; });
console.log(`Demo price feeder ${account.address} posting ${Object.keys(markets).join(", ")} to ${venue} on chain ${chain.id}`);
const every = Number(process.env.FEED_EVERY_MS || 3000);
const restartAfterMs = Number(process.env.RESTART_AFTER_S || 300) * 1000;
let lastOk = Date.now(), failing = 0;
while (running) {
  try {
    await feeder.tick();
    if (failing) console.log(stamp(), "posting works again after", failing, "failures");
    failing = 0;
    lastOk = Date.now();
  } catch (e) {
    if (failing++ === 0) console.error(stamp(), "round failed:", e.shortMessage || e.message);
    if (Date.now() - lastOk > restartAfterMs) {
      console.error(stamp(), `no successful round for ${restartAfterMs / 1000} s: exiting so the supervisor starts the feeder again`);
      process.exit(1);
    }
  }
  await new Promise((r) => setTimeout(r, every));
}
process.exit(0);
