// Checks the parts of Hyperliquid's API that the app relies on, against the real thing:
//   - a browser on the Skyfloor site may call it (CORS),
//   - its answers have the shapes site/hyperliquid.js reads,
//   - an agent approval signed the app's way is recovered by Hyperliquid to the right signer, and so is an
//     approval of Skyfloor's fee (its builder code),
//   - so is an order signed by an agent the way a registrar of Skyfloor's own would sign it, with and
//     without the builder code.
// Reads go to mainnet. Everything signed comes from throwaway keys that belong to no account and hold no
// funds, so Hyperliquid can only refuse it: the approval goes to the testnet, the order to both networks,
// since the two sign differently. Run from CI (.github/workflows/hyperliquid.yml): node tools/hl-check.mjs
import { execFileSync } from "node:child_process";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as HL from "../site/hyperliquid.js";

const MAIN = "https://api.hyperliquid.xyz", TEST = "https://api.hyperliquid-testnet.xyz";
const ORIGIN = "https://skyfloorelysium.github.io";
const HLP = "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303"; // Hyperliquid's own vault: always has an account
const COINS = ["HYPE", "BTC", "ETH", "SOL"];
let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok === null ? "??  " : ok ? "ok  " : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
  if (ok === false) failed++;
};
const show = (x) => JSON.stringify(x)?.slice(0, 300);

// 1. Browsers may call it. curl, so the Origin header goes out as a browser would send it.
function headers(args) {
  const out = execFileSync("curl", ["-s", "-D", "-", "-o", "/dev/null", "--max-time", "20", ...args], { encoding: "utf8" });
  const h = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (m) h[m[1].toLowerCase()] = m[2];
  }
  h.status = Number(out.match(/^HTTP\/[\d.]+ (\d+)/m)?.[1]);
  return h;
}
for (const api of [MAIN, TEST]) {
  for (const path of ["/info", "/exchange"]) {
    const h = headers(["-X", "OPTIONS", api + path, "-H", `Origin: ${ORIGIN}`, "-H", "Access-Control-Request-Method: POST", "-H", "Access-Control-Request-Headers: content-type"]);
    const origin = h["access-control-allow-origin"], allowed = h["access-control-allow-headers"] || "";
    check(`preflight ${api}${path}`, h.status < 300 && (origin === "*" || origin === ORIGIN) && /content-type|\*/i.test(allowed), `${h.status}, allow-origin ${origin}, allow-headers ${allowed}, allow-methods ${h["access-control-allow-methods"]}`);
  }
  const h = headers(["-X", "POST", api + "/info", "-H", `Origin: ${ORIGIN}`, "-H", "Content-Type: application/json", "--data", '{"type":"meta"}']);
  check(`POST ${api}/info carries CORS headers`, h.status === 200 && ["*", ORIGIN].includes(h["access-control-allow-origin"]), `${h.status}, allow-origin ${h["access-control-allow-origin"]}`);
}

// 2. The answers the app reads.
const maxLev = await HL.maxLeverage(MAIN);
check("meta: max leverage for each market", COINS.every((c) => maxLev[c] >= 3), COINS.map((c) => `${c} ${maxLev[c]}×`).join(", "));
// The asset ids the venue is deployed with (SKYFLOOR_MARKETS) and the app's deployments.json use.
const IDS = { BTC: 0, ETH: 1, SOL: 5, HYPE: 159 };
const universe = (await HL.info(MAIN, { type: "meta" }))?.universe || [];
const ids = Object.fromEntries(COINS.map((c) => [c, universe.findIndex((u) => u.name === c)]));
check("meta: asset ids", COINS.every((c) => ids[c] === IDS[c]), COINS.map((c) => `${c} ${ids[c]}`).join(", "));
const fresh = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const none = await HL.info(MAIN, { type: "extraAgents", user: fresh });
check("extraAgents: a list", Array.isArray(none), show(none));
const setting = await HL.marketSetting(MAIN, HLP, "BTC");
check("activeAssetData: margin mode and leverage", setting !== null && setting.leverage >= 1, show(setting));
let unknown;
try { unknown = await HL.info(MAIN, { type: "activeAssetData", user: fresh, coin: "HYPE" }); } catch (e) { unknown = e.message; }
check("activeAssetData for an account that doesn't exist (for reference)", null, show(unknown));
// userRole: who an address is. The app refuses to approve an agent that already trades for someone else.
const roles = { fresh: await HL.roleOf(MAIN, fresh), vault: await HL.roleOf(MAIN, HLP) };
check("userRole: an unknown address is missing, HLP is a vault", roles.fresh.role === "missing" && roles.vault.role === "vault", show(roles));
// HLP trades through child vaults; one of them holds positions, which makes this check mean something.
const vault = await HL.info(MAIN, { type: "vaultDetails", vaultAddress: HLP });
let held = [], holder = "";
for (const child of vault?.relationship?.data?.childAddresses || []) {
  held = await HL.positions(MAIN, child);
  if (held.length) { holder = child; break; }
}
// maxBuilderFee: what an account approved for a builder, in tenths of a basis point; 0 for none.
const noFee = await HL.info(MAIN, { type: "maxBuilderFee", user: fresh, builder: privateKeyToAccount(generatePrivateKey()).address.toLowerCase() });
check("maxBuilderFee: a whole number, 0 when nothing is approved", noFee === 0, show(noFee));
check("clearinghouseState: positions", held.length > 0 && held.every((p) => typeof p.coin === "string" && Number.isFinite(p.size) && p.size !== 0), holder ? `${held.length} positions at ${holder}, e.g. ${show(held.slice(0, 2))}` : "no HLP vault with positions found");

// 3. An approval signed the app's way. The throwaway account has no funds, so Hyperliquid refuses it, and
// a refusal that names the signer shows the signature was read as ours. Two signing chains: the SDK's
// default and one Hyperliquid has never heard of, as the app signs on whichever chain the wallet is on.
const agent = privateKeyToAccount(generatePrivateKey()).address;
for (const chainId of [421614, 31337]) {
  const signer = privateKeyToAccount(generatePrivateKey());
  const me = signer.address.toLowerCase();
  let answer;
  try {
    await HL.approveAgent({ api: TEST, chain: "Testnet", chainId, agent, sign: (td) => signer.signTypedData(td) });
    const listed = await HL.agentOf(TEST, me, agent);
    answer = "accepted";
    check(`approval signed on chain ${chainId}: accepted and listed`, !!listed, show(listed));
  } catch (e) {
    answer = e.message;
    const named = (answer.match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase());
    check(`approval signed on chain ${chainId}: Hyperliquid read the signer`, named.length ? named.includes(me) : null, `${answer} (signer ${me})`);
  }
}

// 3b. Skyfloor's fee approved the app's way, refused for the same reason, naming the signer.
const builder = privateKeyToAccount(generatePrivateKey()).address;
for (const chainId of [421614, 31337]) {
  const signer = privateKeyToAccount(generatePrivateKey());
  const me = signer.address.toLowerCase();
  try {
    await HL.approveBuilderFee({ api: TEST, chain: "Testnet", chainId, builder, fee: 25, sign: (td) => signer.signTypedData(td) });
    check(`fee approval signed on chain ${chainId}: accepted`, (await HL.builderFeeOf(TEST, me, builder)) === 25);
  } catch (e) {
    const named = (e.message.match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase());
    check(`fee approval signed on chain ${chainId}: Hyperliquid read the signer`, named.length ? named.includes(me) : null, `${e.message} (signer ${me})`);
  }
}

// 4. An order signed by an agent, the way a registrar of Skyfloor's own would sign it (keeper/src/hlsign.js).
// The throwaway agent trades for nobody, so Hyperliquid refuses the order, naming the signer it recovered.
const { agentKey, orderResult, orderWire, placeOrders } = await import("../keeper/src/hlsign.js");
for (const mainnet of [false, true]) {
  for (const [code, expires] of [[null, false], [{ b: builder, f: 25 }, false], [{ b: builder, f: 25 }, true]]) {
    const agent = privateKeyToAccount(agentKey(generatePrivateKey(), fresh));
    const me = agent.address.toLowerCase();
    const nonce = Date.now();
    const res = await placeOrders({
      api: mainnet ? MAIN : TEST,
      agent,
      wires: [orderWire({ asset: 0, isBuy: true, limitPx: 10_000n * 10n ** 8n, sz: 100_000n, reduceOnly: false, tif: "Ioc", cloid: 1n })],
      builder: code,
      nonce,
      expiresAfter: expires ? nonce + 60_000 : null,
      mainnet,
    });
    const r = orderResult(res);
    const named = (String(r.error).match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase());
    const what = [code && "Skyfloor's builder code", expires && "an expiry"].filter(Boolean).join(" and ");
    check(`an order${what ? ` with ${what}` : ""} signed by an agent on ${mainnet ? "mainnet" : "testnet"}: Hyperliquid read the agent`, !r.ok && (named.length ? named.includes(me) : null), `${r.error} (agent ${me})`);
  }
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
