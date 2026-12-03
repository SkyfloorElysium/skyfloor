// Runs a Skyfloor keeper. Settings come from the environment or a .env file next to package.json
// (never commit it; .env.example lists them):
//   RPC_URL           Elysium RPC endpoints, comma-separated; when one fails the keeper moves to the next
//   KEEPER_KEY        private key of the account that pays gas for rebalance calls
//   SKYFLOOR_ADDRESS  the Skyfloor contract
//   FROM_BLOCK        the block the contract was deployed in (default 0)
//   CHAIN_ID          default 99901 (Elysium)
//   INTERVAL_MS       time between rounds, default 200
//   HEALTH_PORT       serve GET /health on this port (off when unset)
//   MIN_BALANCE_HYPE  /health turns 503 when the keeper's gas balance falls below this (default 0.05)
//   TIP_GWEI          priority fee for rebalances (default: let the node suggest one)
//   PROTECT_TIP_GWEI  priority fee for rebalances that cut risk, so they land first in a busy block
//   HYPERLIQUID_API   Hyperliquid's API, e.g. https://api.hyperliquid.xyz. When set, an account whose
//                     orders fail and whose approval on Hyperliquid has ended is left alone until its
//                     owner renews it, instead of costing gas on every reading
//   RESTART_AFTER_S   after this long without a successful round the keeper exits (default 300), so its
//                     supervisor (Docker's restart policy, systemd) starts it again with fresh
//                     connections and nonces. See RUNNING.md.
import { createServer } from "node:http";
import { createPublicClient, createWalletClient, defineChain, fallback, formatEther, getAddress, http, parseEther, parseGwei } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { createKeeper } from "./keeper.js";
import { health, rpcUrls } from "./health.js";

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
const account = privateKeyToAccount(need("KEEPER_KEY"), { nonceManager });
const publicClient = createPublicClient({ chain, transport });
const keeper = createKeeper({
  publicClient,
  walletClient: createWalletClient({ chain, transport, account }),
  address: getAddress(need("SKYFLOOR_ADDRESS")),
  fromBlock: BigInt(process.env.FROM_BLOCK || 0),
  tip: process.env.TIP_GWEI ? parseGwei(process.env.TIP_GWEI) : undefined,
  protectTip: process.env.PROTECT_TIP_GWEI ? parseGwei(process.env.PROTECT_TIP_GWEI) : undefined,
  hyperliquid: process.env.HYPERLIQUID_API ? { api: process.env.HYPERLIQUID_API } : undefined,
  log: (msg, data) => console.log(stamp(), msg, JSON.stringify(data)),
});

const interval = Number(process.env.INTERVAL_MS || 200);
const minBalance = parseEther(process.env.MIN_BALANCE_HYPE || "0.05");
const restartAfterMs = Number(process.env.RESTART_AFTER_S || 300) * 1000;
const state = { startedAt: stamp(), lastRound: null, lastError: null, errorStreak: 0, rebalances: 0, balance: null };

// The gas balance, every 30 seconds: without gas no rebalance goes out, for anyone.
async function readBalance() {
  try {
    const balance = await publicClient.getBalance({ address: account.address });
    if (balance < minBalance && (state.balance === null || state.balance >= minBalance))
      console.error(stamp(), "gas balance low", formatEther(balance), "HYPE: top up", account.address);
    state.balance = balance;
  } catch (e) {
    console.error(stamp(), "balance read failed", e.shortMessage || e.message);
  }
}
await readBalance();
setInterval(readBalance, 30_000).unref();

let server;
if (process.env.HEALTH_PORT) {
  server = createServer((req, res) => {
    if (req.url !== "/health") { res.writeHead(404).end(); return; }
    const h = health(state, { minBalance });
    const s = keeper.status();
    res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: h.ok,
      problems: h.problems,
      keeper: account.address,
      balance: state.balance === null ? null : formatEther(state.balance),
      plans: s.plans,
      inFlight: s.inFlight,
      holdingBack: s.waiting.length,
      withoutApproval: s.unapproved.length,
      startedAt: state.startedAt,
      lastRound: state.lastRound,
      errorStreak: state.errorStreak,
      lastError: state.lastError,
      rebalances: state.rebalances,
    }));
  }).listen(Number(process.env.HEALTH_PORT));
}

let running = true;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { running = false; });
console.log(`Skyfloor keeper ${account.address} watching ${process.env.SKYFLOOR_ADDRESS} on chain ${chain.id} through ${urls.length} RPC endpoint(s)`);
let lastOk = Date.now(), lastLogged = 0;
while (running) {
  try {
    state.rebalances += (await keeper.tick()).length;
    state.lastRound = stamp();
    if (state.errorStreak) console.log(stamp(), "rounds work again after", state.errorStreak, "failures");
    state.errorStreak = 0;
    lastOk = Date.now();
  } catch (e) {
    state.lastError = e.shortMessage || e.message;
    state.errorStreak++;
    if (state.errorStreak === 1 || Date.now() - lastLogged > 60_000) {
      console.error(stamp(), "round failed", `(${state.errorStreak} in a row)`, state.lastError);
      lastLogged = Date.now();
    }
    if (Date.now() - lastOk > restartAfterMs) {
      console.error(stamp(), `no successful round for ${restartAfterMs / 1000} s: exiting so the supervisor starts the keeper again`);
      process.exit(1);
    }
  }
  await new Promise((r) => setTimeout(r, interval));
}
server?.close();
process.exit(0);
