// Runs a Skyfloor keeper. Settings come from the environment or a .env file next to package.json
// (never commit it):
//   RPC_URL           Elysium RPC endpoint
//   KEEPER_KEY        private key of the account that pays gas for rebalance calls
//   SKYFLOOR_ADDRESS  the Skyfloor contract
//   FROM_BLOCK        the block the contract was deployed in (default 0)
//   CHAIN_ID          default 99901 (Elysium)
//   INTERVAL_MS       time between rounds, default 200
//   HEALTH_PORT       serve GET /health on this port (off when unset)
//   TIP_GWEI          priority fee for rebalances (default: let the node suggest one)
//   PROTECT_TIP_GWEI  priority fee for rebalances that cut risk, so they land first in a busy block
//   HYPERLIQUID_API   Hyperliquid's API, e.g. https://api.hyperliquid.xyz. When set, an account whose
//                     orders fail and whose approval on Hyperliquid has ended is left alone until its
//                     owner renews it, instead of costing gas on every reading
import { createServer } from "node:http";
import { createPublicClient, createWalletClient, defineChain, getAddress, http, parseGwei } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { createKeeper } from "./keeper.js";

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

const chain = defineChain({
  id: Number(process.env.CHAIN_ID || 99901),
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [need("RPC_URL")] } },
});
const transport = http(need("RPC_URL"));
const account = privateKeyToAccount(need("KEEPER_KEY"), { nonceManager });
const keeper = createKeeper({
  publicClient: createPublicClient({ chain, transport }),
  walletClient: createWalletClient({ chain, transport, account }),
  address: getAddress(need("SKYFLOOR_ADDRESS")),
  fromBlock: BigInt(process.env.FROM_BLOCK || 0),
  tip: process.env.TIP_GWEI ? parseGwei(process.env.TIP_GWEI) : undefined,
  protectTip: process.env.PROTECT_TIP_GWEI ? parseGwei(process.env.PROTECT_TIP_GWEI) : undefined,
  hyperliquid: process.env.HYPERLIQUID_API ? { api: process.env.HYPERLIQUID_API } : undefined,
  log: (msg, data) => console.log(new Date().toISOString(), msg, JSON.stringify(data)),
});

const interval = Number(process.env.INTERVAL_MS || 200);
const health = { startedAt: new Date().toISOString(), lastRound: null, lastError: null, errorStreak: 0, rebalances: 0 };
if (process.env.HEALTH_PORT) {
  // 200 while rounds keep succeeding, 503 once they have failed for a while or stopped.
  createServer((req, res) => {
    if (req.url !== "/health") { res.writeHead(404).end(); return; }
    const age = health.lastRound ? (Date.now() - Date.parse(health.lastRound)) / 1000 : Infinity;
    const ok = age < 30 && health.errorStreak < 25;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    const s = keeper.status();
    res.end(JSON.stringify({ ok, plans: s.plans, inFlight: s.inFlight, holdingBack: s.waiting.length, withoutApproval: s.unapproved.length, ...health }));
  }).listen(Number(process.env.HEALTH_PORT));
}
let running = true;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { running = false; });
console.log(`Skyfloor keeper ${account.address} watching ${process.env.SKYFLOOR_ADDRESS} on chain ${chain.id}`);
while (running) {
  try {
    health.rebalances += (await keeper.tick()).length;
    health.lastRound = new Date().toISOString();
    health.errorStreak = 0;
  } catch (e) {
    health.lastError = e.shortMessage || e.message;
    health.errorStreak++;
    console.error(new Date().toISOString(), "round failed", health.lastError);
  }
  await new Promise((r) => setTimeout(r, interval));
}
