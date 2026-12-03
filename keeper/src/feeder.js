// Posts Hyperliquid's mark prices to the demo venue, so plans on test money move with the real market.
// It posts when a price moved enough to matter, and every so often anyway, so readings never go stale
// (the demo's Skyfloor accepts readings up to a minute old) while quiet markets cost little gas.
import { parseAbi, parseUnits } from "viem";

export const demoAbi = parseAbi([
  "function setMarks(uint32[] assets, uint256[] prices)",
  "function feeder() view returns (address)",
  "function mark(uint32 asset) view returns (uint256)",
]);

export function createFeeder({
  publicClient,
  walletClient,
  venue, // the DemoVenue
  markets, // { HYPE: 159, ... }: Hyperliquid's market names and asset ids
  api = "https://api.hyperliquid.xyz",
  fetch: f = fetch,
  minMove = 0.0005, // post when any price moved this much since the last post
  maxQuietMs = 20_000, // and at least this often
  now = Date.now,
  log = () => {},
}) {
  let last = null;
  let postedAt = 0;

  // Mark prices as decimal strings by asset id, checked against Hyperliquid's own names for the ids.
  async function prices() {
    const res = await f(api.replace(/\/$/, "") + "/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
    const [meta, ctxs] = await res.json();
    const out = {};
    for (const [name, id] of Object.entries(markets)) {
      const listed = meta?.universe?.[id]?.name;
      if (listed !== name) throw new Error(`Hyperliquid's market ${id} is ${listed}, not ${name}`);
      const px = String(ctxs?.[id]?.markPx ?? "");
      if (!/^\d+(\.\d+)?$/.test(px) || !(Number(px) > 0)) throw new Error(`no mark price for ${name}`);
      out[id] = px;
    }
    return out;
  }

  // One round: the transaction when it posted, null when nothing needed posting.
  async function tick() {
    const px = await prices();
    const moved = !last || Object.keys(px).some((id) => Math.abs(Number(px[id]) / Number(last[id]) - 1) >= minMove);
    if (!moved && now() - postedAt < maxQuietMs) return null;
    const ids = Object.keys(px).map(Number);
    const hash = await walletClient.writeContract({ address: venue, abi: demoAbi, functionName: "setMarks", args: [ids, ids.map((id) => parseUnits(px[id], 18))] });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (receipt.status !== "success") throw new Error(`setMarks reverted in ${hash}`);
    last = px;
    postedAt = now();
    log("posted", Object.fromEntries(Object.entries(markets).map(([name, id]) => [name, px[id]])));
    return hash;
  }

  return { tick, prices };
}
