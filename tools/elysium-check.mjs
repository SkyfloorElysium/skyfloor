#!/usr/bin/env node
// Watches Elysium testnet for HyperCore's read precompiles. Once they answer, checks them the way
// Skyfloor's venue reads them (contracts/src/elysium/CoreRead.sol) against Hyperliquid's own API:
//   - which Hyperliquid network they read, from market names and decimals, and that network's market
//     ids (what SKYFLOOR_MARKETS takes on Elysium testnet),
//   - mark prices, within 1% of Hyperliquid's,
//   - a recent trader's position and account value,
//   - the venue's own reading code: CoreRead, run in an eth_call through a probe contract that the call
//     itself puts on the chain (a state override), so nothing is deployed and no gas is spent.
// Until the precompiles answer it says so and exits 0, so a scheduled run stays green; once they do, a
// mismatch fails it. .github/workflows/elysium.yml runs it every three hours and opens an issue the
// first time they answer. Run `forge build` in contracts/ first, for the probe contract.
//
//   node tools/elysium-check.mjs [--rpc URL] [--chain-id N] [--core 0x…0800]
//                                [--hl-test URL] [--hl-main URL] [--status FILE]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, http, parseAbiParameters } from "viem";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const RPC = arg("rpc", "https://testnet-rpc.elysium.kinetiq.xyz");
const CHAIN_ID = Number(arg("chain-id", 99801));
const CORE = BigInt(arg("core", "0x0000000000000000000000000000000000000800"));
const HL = { Testnet: arg("hl-test", "https://api.hyperliquid-testnet.xyz"), Mainnet: arg("hl-main", "https://api.hyperliquid.xyz") };
const STATUS = arg("status", null);
const COINS = ["BTC", "ETH", "SOL", "HYPE"];
const PROBE = "0x00000000000000000000000000000000c0de0800"; // where the eth_call puts the probe's code
const WRITER = "0x3333333333333333333333333333333333333333"; // HyperEVM's CoreWriter

const lines = [];
let failed = 0;
function check(name, ok, detail = "") {
  if (ok === false) failed++;
  const line = `${(ok === null ? "??" : ok ? "ok" : "FAIL").padEnd(4)} ${name}${detail ? ": " + detail : ""}`;
  lines.push(line);
  console.log(line);
}
function finish(live) {
  console.log(failed ? `${failed} check(s) failed` : live ? "all checks passed" : "not live yet");
  if (STATUS) writeFileSync(STATUS, JSON.stringify({ live, failed, rpc: RPC, lines }, null, 2) + "\n");
  process.exit(failed ? 1 : 0);
}

const pub = createPublicClient({ transport: http(RPC, { retryCount: 2, timeout: 20_000 }) });
const at = (offset) => "0x" + (CORE + BigInt(offset)).toString(16).padStart(40, "0");

// Layouts and offsets as CoreRead.sol has them. The precompiles take raw ABI-encoded arguments, no
// selector, and a bad argument burns the gas given, so each call gets CoreRead's 100,000.
const T = {
  position: "(int64 szi, uint64 entryNtl, int64 isolatedRawUsd, uint32 leverage, bool isIsolated)",
  summary: "(int64 accountValue, uint64 marginUsed, uint64 ntlPos, int64 rawUsd)",
  info: "(string coin, uint32 marginTableId, uint8 szDecimals, uint8 maxLeverage, bool onlyIsolated)",
};
async function raw(offset, types, values, out) {
  try {
    const { data } = await pub.call({ to: at(offset), data: encodeAbiParameters(parseAbiParameters(types), values), gas: 100_000n });
    return data && data !== "0x" ? decodeAbiParameters(parseAbiParameters(out), data)[0] : null;
  } catch {
    return null; // no answer: not there yet, or not a market
  }
}
const read = {
  markPx: (i) => raw(0x06, "uint32", [i], "uint64"),
  info: (i) => raw(0x0a, "uint32", [i], T.info),
  summary: (user) => raw(0x0f, "uint32, address", [0, user], T.summary),
  position: (user, i) => raw(0x13, "address, uint32", [user, i], T.position),
};

async function info(net, body) {
  const res = await fetch(HL[net].replace(/\/$/, "") + "/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid ${net} answered ${res.status}`);
  return res.json();
}
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

// 1. The chain, and whether the precompiles answer yet.
const chainId = await pub.getChainId().catch(() => null);
if (chainId === null) {
  check(`Elysium RPC ${RPC}`, null, "no answer");
  finish(false);
}
check(`Elysium RPC ${RPC} is chain ${CHAIN_ID}`, chainId === CHAIN_ID, `chain ${chainId}`);
if (chainId !== CHAIN_ID) finish(false);
const block = await pub.getBlockNumber();
const writer = await pub.getCode({ address: WRITER }).catch(() => undefined);
check("a contract at CoreWriter's HyperEVM address (0x3333…3333)", null, writer && writer !== "0x" ? `${(writer.length - 2) / 2} bytes of code` : "none");
if ((await read.markPx(0)) === null) {
  check("HyperCore's read precompiles", null, `no answer yet at ${at(0x06)} (block ${block})`);
  finish(false);
}
check("HyperCore's read precompiles answer", true, `block ${block}`);

// 2. Which Hyperliquid they read: the network whose market names and decimals the precompiles give back.
const metas = {};
for (const net of Object.keys(HL)) {
  try {
    const [meta, ctxs] = await info(net, { type: "metaAndAssetCtxs" });
    metas[net] = { universe: meta.universe, ctxs };
  } catch (e) {
    check(`Hyperliquid ${net}'s markets`, null, e.message);
  }
}
const idsOn = (net) => Object.fromEntries(COINS.map((c) => [c, metas[net].universe.findIndex((u) => u.name === c)]).filter(([, i]) => i >= 0));
let network = null;
for (const net of Object.keys(metas)) {
  const ids = Object.entries(idsOn(net));
  const answers = await Promise.all(ids.map(async ([c, i]) => [c, i, await read.info(i)]));
  if (ids.length && answers.every(([c, i, a]) => a?.coin === c && a.szDecimals === metas[net].universe[i].szDecimals)) {
    network = net;
    break;
  }
}
check("they read Hyperliquid", !!network, network ?? "neither network's market names and decimals match");
if (!network) finish(true);
const { universe, ctxs } = metas[network];
const ids = idsOn(network);
check(`market ids on Hyperliquid ${network}, for SKYFLOOR_MARKETS`, true, Object.entries(ids).map(([c, i]) => `${c} ${i}`).join(", "));

// 3. Mark prices.
for (const [c, i] of Object.entries(ids)) {
  const px = await read.markPx(i);
  const ours = px === null ? null : Number(px) / 10 ** (6 - universe[i].szDecimals);
  const theirs = Number(ctxs[i].markPx);
  check(`${c} mark price`, ours !== null && near(ours / theirs, 1, 0.01), `${ours} on Elysium, ${theirs} on Hyperliquid`);
}

// 4. A recent trader's position and account value, read twice if the first look disagrees (they trade).
const coin = ids.HYPE !== undefined ? "HYPE" : Object.keys(ids)[0];
const i = ids[coin], dec = universe[i].szDecimals;
const trades = await info(network, { type: "recentTrades", coin }).catch(() => []);
const users = [...new Set(trades.flatMap((t) => t.users ?? []))].slice(0, 8);
let picked = null;
for (const user of users) {
  const state = await info(network, { type: "clearinghouseState", user }).catch(() => null);
  if (state?.assetPositions?.some((a) => a.position?.coin === coin && Number(a.position.szi) !== 0)) {
    picked = user;
    break;
  }
}
async function compare(user) {
  const [state, pos, sum] = await Promise.all([info(network, { type: "clearinghouseState", user }), read.position(user, i), read.summary(user)]);
  const theirs = state.assetPositions.find((a) => a.position?.coin === coin)?.position;
  const size = pos === null ? null : Number(pos.szi) / 10 ** dec;
  const value = sum === null ? null : Number(sum.accountValue) / 1e6;
  const theirValue = Number(state.marginSummary.accountValue);
  return {
    pos, sum,
    sizeOk: size !== null && near(size, Number(theirs?.szi ?? 0), 10 ** -dec / 2),
    valueOk: value !== null && near(value, theirValue, Math.max(1, Math.abs(theirValue) * 0.02)),
    detail: `${coin} ${size} and $${value} on Elysium, ${theirs?.szi ?? 0} and $${theirValue} on Hyperliquid`,
  };
}
let pos = null, sum = null;
if (!picked) check("a recent trader's position and account value", null, `no ${coin} position among ${users.length} recent traders`);
else {
  let c = await compare(picked);
  if (!c.sizeOk || !c.valueOk) c = await compare(picked);
  check(`${picked}'s ${coin} position`, c.sizeOk, c.detail);
  check(`${picked}'s account value`, c.valueOk, c.detail);
  ({ pos, sum } = c);
}

// 5. The venue's own reading code, CoreRead, on the real precompiles.
const artifact = new URL("../contracts/out/CoreReadProbe.sol/CoreReadProbe.json", import.meta.url);
if (!existsSync(artifact)) check("the venue's reading code (CoreRead)", null, "build the contracts first (forge build)");
else {
  const { abi, deployedBytecode } = JSON.parse(readFileSync(artifact, "utf8"));
  const user = picked ?? "0x0000000000000000000000000000000000000001";
  try {
    const { data } = await pub.call({
      to: PROBE,
      data: encodeFunctionData({ abi, functionName: "read", args: [at(0), user, i] }),
      stateOverride: [{ address: PROBE, code: deployedBytecode.object }],
    });
    const [position, summary, markPx, assetInfo] = decodeFunctionResult({ abi, functionName: "read", data });
    const ok = assetInfo.coin === coin && assetInfo.szDecimals === dec && markPx > 0n
      && (!pos || position.szi === pos.szi) && (!sum || near(Number(summary.accountValue), Number(sum.accountValue), Math.max(1e6, Math.abs(Number(sum.accountValue)) * 0.02)));
    check("the venue's reading code (CoreRead) on Elysium's precompiles", ok, `${assetInfo.coin} at ${Number(markPx) / 10 ** (6 - assetInfo.szDecimals)}, size ${Number(position.szi) / 10 ** dec}, account $${Number(summary.accountValue) / 1e6}`);
  } catch (e) {
    check("the venue's reading code (CoreRead) on Elysium's precompiles", false, e.shortMessage ?? e.message);
  }
}
finish(true);
