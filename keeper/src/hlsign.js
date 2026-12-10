// Hyperliquid's side of a registrar: turning an order intent into an order on HyperCore, signed by the
// account's agent. L1 actions are signed the way Hyperliquid's Python SDK does it: the action is hashed
// from its MessagePack bytes with the nonce, and the agent signs a "phantom agent" holding that hash
// (EIP-712, chain id 1337). Prices and sizes travel as decimal strings, built here from integers so no
// float ever rounds them. test/hlsign.test.mjs reproduces the SDK's signing vectors.
import { encode } from "@msgpack/msgpack";
import { bytesToHex, concat, keccak256, numberToHex, stringToHex } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000";
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n; // secp256k1's order
export const TIFS = { 1: "Alo", 2: "Gtc", 3: "Ioc" }; // CoreWriter's tif codes

// An integer amount in units of 10^-decimals as Hyperliquid writes numbers: no trailing zeros, no dot.
export function wireDecimal(units, decimals = 8) {
  const v = BigInt(units);
  if (v < 0n) throw new Error("negative amount");
  const s = v.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals), frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

// One order in Hyperliquid's wire format. limitPx, sz and triggerPx are integers in 1e8 units, as in
// CoreWriter's limit order; cloid is a 128-bit integer, 0 for none.
export function orderWire({ asset, isBuy, limitPx, sz, reduceOnly, tif = "Ioc", trigger, cloid = 0n }) {
  const wire = {
    a: Number(asset),
    b: Boolean(isBuy),
    p: wireDecimal(limitPx),
    s: wireDecimal(sz),
    r: Boolean(reduceOnly),
    t: trigger
      ? { trigger: { isMarket: Boolean(trigger.isMarket), triggerPx: wireDecimal(trigger.triggerPx), tpsl: trigger.tpsl } }
      : { limit: { tif } },
  };
  if (BigInt(cloid) !== 0n) wire.c = numberToHex(BigInt(cloid), { size: 16 });
  return wire;
}

// The order action. A builder code, { b: address, f: tenths of a basis point }, comes last with its address
// in lower case, as Hyperliquid's SDK writes it: what is signed depends on the order of the keys.
export function orderAction(wires, grouping = "na", builder = null) {
  const action = { type: "order", orders: wires, grouping };
  if (builder) action.builder = { b: String(builder.b).toLowerCase(), f: Number(builder.f) };
  return action;
}

// The hash an L1 action is signed over.
export function actionHash(action, { nonce, vault = null, expiresAfter = null }) {
  const parts = [bytesToHex(encode(action)), numberToHex(BigInt(nonce), { size: 8 })];
  parts.push(vault ? concat(["0x01", vault.toLowerCase()]) : "0x00");
  if (expiresAfter !== null) parts.push("0x00", numberToHex(BigInt(expiresAfter), { size: 8 }));
  return keccak256(concat(parts));
}

export function phantomAgent(hash, mainnet) {
  return {
    domain: { chainId: 1337, name: "Exchange", verifyingContract: ZERO, version: "1" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: mainnet ? "a" : "b", connectionId: hash },
  };
}

// Signs an L1 action with a viem account (the agent): { r, s, v } as /exchange takes it.
export async function signL1(agent, action, { nonce, vault = null, expiresAfter = null, mainnet }) {
  const sig = await agent.signTypedData(phantomAgent(actionHash(action, { nonce, vault, expiresAfter }), mainnet));
  const h = sig.slice(2);
  return { r: "0x" + h.slice(0, 64), s: "0x" + h.slice(64, 128), v: parseInt(h.slice(128), 16) < 27 ? parseInt(h.slice(128), 16) + 27 : parseInt(h.slice(128), 16) };
}

// One agent key per account, from one secret, so no address is ever every account's agent (Hyperliquid
// maps an agent back to a single account). Keys never leave the registrar; the addresses are published.
export function agentKey(secret, account) {
  for (let i = 0; ; i++) {
    const k = BigInt(keccak256(concat([secret, stringToHex("skyfloor agent"), String(account).toLowerCase(), numberToHex(i, { size: 4 })])));
    if (k > 0n && k < N) return numberToHex(k, { size: 32 });
  }
}

// What Hyperliquid answered to one order: ok with the filled size (a decimal string), or not with why.
export function orderResult(res) {
  if (res?.status !== "ok") return { ok: false, filled: "0", error: typeof res?.response === "string" ? res.response : "refused" };
  const st = res?.response?.data?.statuses?.[0];
  if (st?.filled) return { ok: true, filled: String(st.filled.totalSz), price: String(st.filled.avgPx), oid: st.filled.oid };
  if (st?.resting) return { ok: true, filled: "0", resting: st.resting.oid };
  return { ok: false, filled: "0", error: typeof st?.error === "string" ? st.error : "no status" };
}

// Places orders signed by `agent`. Nonces are per signer and must rise, so the caller passes its own.
// With `expiresAfter` (unix milliseconds) Hyperliquid drops the action if it arrives later: an order the
// contract has stopped waiting for (its orderTimeout) can then never land on top of the next one.
export async function placeOrders({ api, agent, wires, builder = null, nonce, expiresAfter = null, mainnet, fetch: f = fetch }) {
  const action = orderAction(wires, "na", builder);
  const signature = await signL1(agent, action, { nonce, expiresAfter, mainnet });
  const res = await f(api.replace(/\/$/, "") + "/exchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, nonce, signature, vaultAddress: null, ...(expiresAfter !== null && { expiresAfter }) }),
  });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
