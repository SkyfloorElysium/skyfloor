// Runs Skyfloor's Telegram alerts. Settings come from the environment or keeper/.env, like the keeper's:
//   TELEGRAM_BOT_TOKEN  the bot's token from @BotFather (never commit it)
//   RPC_URL             Elysium RPC endpoints, comma-separated
//   SKYFLOOR_ADDRESS    the Skyfloor contract
//   FROM_BLOCK          the block it was deployed in (default 0)
//   CHAIN_ID            default 99901 (Elysium)
//   HYPERLIQUID_API     e.g. https://api.hyperliquid.xyz, to warn before approvals end
//   APP_URL             the app, linked from alerts (default: the GitHub Pages app)
//   MARKETS             names for asset ids, default "BTC:0,ETH:1,SOL:5,HYPE:159"
//   DATA_DIR            where watched accounts are kept (default ./data)
//   ALERTS_ADMIN_CHAT   the one chat whose /broadcast reaches every watching chat (an emergency lever)
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, defineChain, fallback, getAddress, http } from "viem";
import { createAlerts, MARKETS } from "./alerts.js";
import { rpcUrls } from "./health.js";
import { fileStore, telegram } from "./telegram.js";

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
const log = (msg, data) => console.log(stamp(), msg, JSON.stringify(data));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const urls = rpcUrls(need("RPC_URL"));
const chain = defineChain({
  id: Number(process.env.CHAIN_ID || 99901),
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: urls } },
});
const publicClient = createPublicClient({ chain, transport: urls.length > 1 ? fallback(urls.map((u) => http(u))) : http(urls[0]) });
const markets = process.env.MARKETS
  ? Object.fromEntries(process.env.MARKETS.split(",").map((pair) => pair.split(":")).map(([name, id]) => [Number(id), name.trim()]))
  : MARKETS;
const dir = process.env.DATA_DIR || new URL("../data", import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
const store = fileStore(join(dir, "alerts.json"));
const tg = telegram(need("TELEGRAM_BOT_TOKEN"));
const alerts = createAlerts({
  publicClient,
  address: getAddress(need("SKYFLOOR_ADDRESS")),
  send: tg.send,
  store,
  hyperliquid: process.env.HYPERLIQUID_API ? { api: process.env.HYPERLIQUID_API } : undefined,
  admin: process.env.ALERTS_ADMIN_CHAT ? Number(process.env.ALERTS_ADMIN_CHAT) : undefined,
  markets,
  appUrl: process.env.APP_URL || undefined,
  fromBlock: BigInt(process.env.FROM_BLOCK || 0),
  log,
});

let running = true;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { running = false; });
console.log(`Skyfloor alerts for ${process.env.SKYFLOOR_ADDRESS} on chain ${chain.id}`);

// Messages to the bot, by long polling: no web server needed.
async function listen() {
  while (running) {
    try {
      for (const u of await tg.updates(store.data.offset || 0)) {
        store.data.offset = u.update_id + 1;
        const m = u.message;
        if (m?.chat?.id && typeof m.text === "string") await alerts.onMessage(m.chat.id, m.text, m.chat.type === "private");
      }
      store.save();
    } catch (e) {
      log("telegram failed", { error: e.message });
      await sleep(5000);
    }
  }
}
// The chain, every five seconds.
async function watch() {
  while (running) {
    try {
      await alerts.tick();
    } catch (e) {
      log("round failed", { error: e.shortMessage || e.message });
    }
    await sleep(5000);
  }
}
await Promise.all([listen(), watch()]);
store.save();
process.exit(0);
