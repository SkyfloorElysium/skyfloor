// Hyperliquid's own API, for the parts of setting up Skyfloor that happen on Hyperliquid rather than on
// Elysium: approving Skyfloor's agent and its fee (a wallet signature each, no gas), and reading the
// account's agents, fee approvals, positions and market settings. The signer and fetch are passed in, so the app and the Node tests run
// the same code. Signing follows Hyperliquid's Python SDK (user-signed actions, EIP-712).

export const AGENT_NAME = "Skyfloor";
// Hyperliquid lets an approval run up to 180 days (90 if the name doesn't say). Skyfloor asks for 170,
// and asks for the default instead if Hyperliquid refuses the longer one.
export const VALID_DAYS = 170;
export const DAY = 86_400_000;
const ZERO = "0x0000000000000000000000000000000000000000";

export const APPROVE_AGENT = {
  primaryType: "HyperliquidTransaction:ApproveAgent",
  fields: [
    { name: "hyperliquidChain", type: "string" },
    { name: "agentAddress", type: "address" },
    { name: "agentName", type: "string" },
    { name: "nonce", type: "uint64" },
  ],
};

// Skyfloor's fee is a Hyperliquid builder code: the account approves the most a builder may charge, in
// tenths of a basis point of each fill, and Hyperliquid refuses orders whose builder fee exceeds it.
export const APPROVE_BUILDER_FEE = {
  primaryType: "HyperliquidTransaction:ApproveBuilderFee",
  fields: [
    { name: "hyperliquidChain", type: "string" },
    { name: "maxFeeRate", type: "string" },
    { name: "builder", type: "address" },
    { name: "nonce", type: "uint64" },
  ],
};
export const MAX_BUILDER_FEE = 100; // Hyperliquid's cap on perps: 0.1%

export class HyperliquidError extends Error {}

/** The EIP-712 request Hyperliquid verifies for a user-signed action, in viem's signTypedData shape. The
 *  wallet signs on the chain it is connected to (`signatureChainId`); `hyperliquidChain` picks Mainnet or
 *  Testnet. Only the signed fields go into the message. */
export function typedData({ primaryType, fields }, action) {
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: parseInt(action.signatureChainId, 16), verifyingContract: ZERO },
    types: { [primaryType]: fields },
    primaryType,
    message: Object.fromEntries(fields.map((f) => [f.name, action[f.name]])),
  };
}

/** A 65-byte signature as Hyperliquid takes it: { r, s, v } with v 27 or 28. */
export function splitSignature(sig) {
  const h = String(sig).replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{130}$/.test(h)) throw new HyperliquidError("The wallet returned a signature Hyperliquid can't use.");
  let v = parseInt(h.slice(128), 16);
  if (v < 27) v += 27;
  return { r: "0x" + h.slice(0, 64).toLowerCase(), s: "0x" + h.slice(64, 128).toLowerCase(), v };
}

export function approveAgentAction({ agent, chain, chainId, nonce, validUntil }) {
  return {
    type: "approveAgent",
    signatureChainId: "0x" + Number(chainId).toString(16),
    hyperliquidChain: chain,
    agentAddress: String(agent).toLowerCase(),
    agentName: validUntil ? `${AGENT_NAME} valid_until ${validUntil}` : AGENT_NAME,
    nonce,
  };
}

/** A builder fee in tenths of a basis point as Hyperliquid's approval writes it: a percentage, 25 is
 *  "0.025%". */
export function feeRate(tenths) {
  const n = Number(tenths);
  if (!Number.isInteger(n) || n < 0 || n > MAX_BUILDER_FEE) throw new HyperliquidError("A builder fee is a whole number of tenths of a basis point, 0 to 100.");
  return (n / 1000).toFixed(3).replace(/\.?0+$/, "") + "%";
}

export function approveBuilderFeeAction({ builder, fee, chain, chainId, nonce }) {
  return {
    type: "approveBuilderFee",
    signatureChainId: "0x" + Number(chainId).toString(16),
    hyperliquidChain: chain,
    maxFeeRate: feeRate(fee),
    builder: String(builder).toLowerCase(),
    nonce,
  };
}

async function post(api, path, body, f) {
  let res;
  try {
    res = await f(api + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new HyperliquidError("Couldn't reach Hyperliquid. Check your connection and try again.");
  }
  const text = await res.text();
  if (!res.ok) throw new HyperliquidError(`Hyperliquid answered ${res.status}${text ? ": " + text.slice(0, 200) : ""}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new HyperliquidError("Hyperliquid sent an answer Skyfloor couldn't read.");
  }
}

export const info = (api, body, f = globalThis.fetch) => post(api, "/info", body, f);

/** Approves Skyfloor's agent on the signer's Hyperliquid account. `sign` takes viem's signTypedData
 *  parameters and returns the signature. Named "Skyfloor", so it replaces only an earlier Skyfloor approval
 *  and never another app's agent. */
export async function approveAgent({ api, chain, chainId, agent, sign, now = Date.now, fetch: f = globalThis.fetch, onRetry }) {
  const attempt = async (validUntil) => {
    const nonce = now();
    const action = approveAgentAction({ agent, chain, chainId, nonce, validUntil });
    const signature = splitSignature(await sign(typedData(APPROVE_AGENT, action)));
    const res = await post(api, "/exchange", { action, nonce, signature, vaultAddress: null }, f);
    if (res?.status !== "ok") throw Object.assign(new HyperliquidError(typeof res?.response === "string" ? res.response : "no reason given"), { refused: true });
    return action;
  };
  try {
    return await attempt(now() + VALID_DAYS * DAY);
  } catch (e) {
    if (!(e instanceof HyperliquidError) || !/valid.?until|expir/i.test(e.message)) throw e;
    onRetry?.();
    return attempt(0);
  }
}

/** Approves Skyfloor's fee on the signer's Hyperliquid account: up to `fee` tenths of a basis point of each
 *  fill, for orders that carry `builder`'s code. Hyperliquid never charges more than the account approved,
 *  and a new approval replaces the old one (0 withdraws it). */
export async function approveBuilderFee({ api, chain, chainId, builder, fee, sign, now = Date.now, fetch: f = globalThis.fetch }) {
  const nonce = now();
  const action = approveBuilderFeeAction({ builder, fee, chain, chainId, nonce });
  const signature = splitSignature(await sign(typedData(APPROVE_BUILDER_FEE, action)));
  const res = await post(api, "/exchange", { action, nonce, signature, vaultAddress: null }, f);
  if (res?.status !== "ok") throw Object.assign(new HyperliquidError(typeof res?.response === "string" ? res.response : "no reason given"), { refused: true });
  return action;
}

/** The most `builder` may charge the account, in tenths of a basis point: 0 when nothing is approved. */
export async function builderFeeOf(api, user, builder, f = globalThis.fetch) {
  const n = Number(await info(api, { type: "maxBuilderFee", user: String(user).toLowerCase(), builder: String(builder).toLowerCase() }, f));
  return Number.isFinite(n) ? n : 0;
}

/** What an address is on Hyperliquid: { role, owner }, role one of missing, user, agent, vault or
 *  subAccount, and owner the account an agent trades for (or a sub-account's master). */
export async function roleOf(api, address, f = globalThis.fetch) {
  const r = await info(api, { type: "userRole", user: String(address).toLowerCase() }, f);
  const owner = r?.data?.user ?? r?.data?.master;
  return { role: typeof r?.role === "string" ? r.role : "missing", owner: owner ? String(owner).toLowerCase() : null };
}

/** Why `account` can't approve this agent, or "" when it can. Hyperliquid ties each agent to one account,
 *  so an agent that already trades for someone else can't become this account's too. */
export function agentConflict({ role, owner }, account) {
  if (role === "missing" || (role === "agent" && owner === String(account).toLowerCase())) return "";
  if (role === "agent")
    return "Skyfloor's agent already trades for another Hyperliquid account, and Hyperliquid ties each agent to one account, so it can't be approved for yours. Nothing was signed.";
  return "Skyfloor's agent address is a Hyperliquid account of its own, so it can't be approved as an agent. Nothing was signed.";
}

/** Skyfloor's agent on the account, or null: { name, validUntil } with validUntil in ms. */
export async function agentOf(api, user, agent, f = globalThis.fetch) {
  const list = await info(api, { type: "extraAgents", user }, f);
  const a = Array.isArray(list) ? list.find((x) => String(x?.address).toLowerCase() === String(agent).toLowerCase()) : null;
  return a ? { name: String(a.name ?? ""), validUntil: Number(a.validUntil) || 0 } : null;
}

/** The account's margin mode and leverage setting for one market, or null if Hyperliquid has none. */
export async function marketSetting(api, user, coin, f = globalThis.fetch) {
  const d = await info(api, { type: "activeAssetData", user, coin }, f);
  const l = d?.leverage;
  return l && typeof l.type === "string" ? { cross: l.type === "cross", leverage: Number(l.value) || 0 } : null;
}

/** The markets the account holds a position in. */
export async function positions(api, user, f = globalThis.fetch) {
  const s = await info(api, { type: "clearinghouseState", user }, f);
  return (s?.assetPositions || []).map((p) => ({ coin: p?.position?.coin, size: Number(p?.position?.szi) || 0 })).filter((p) => p.coin && p.size !== 0);
}

/** The most leverage Hyperliquid allows in each market. */
export async function maxLeverage(api, f = globalThis.fetch) {
  const m = await info(api, { type: "meta" }, f);
  return Object.fromEntries((m?.universe || []).map((u) => [u.name, Number(u.maxLeverage) || 0]));
}

/** The leverage setting a plan needs: above its top leverage, so an order at the top still has margin to
 *  spare for fees. The setting only caps how big a position can get; Skyfloor still sets the size. */
export const leverageNeeded = (cap) => Math.floor(cap + 1e-9) + 1;

/** Whether the account's Hyperliquid settings fit the plan. Returns { ok, problem, fix, note }: `problem` is
 *  what blocks opening and `fix` where to change it; `note` is a warning that doesn't block. `opening` is
 *  false when restarting a running plan, whose own position is expected. */
export function checkMarket({ coin, cap, setting, maxLev, held = [], opening = true }) {
  const others = held.filter((p) => p.coin !== coin).map((p) => p.coin);
  const note = others.length
    ? `This account also holds ${list(others)}. Skyfloor counts the whole account's value, so gains and losses there move the plan toward or away from its floor.`
    : "";
  const need = leverageNeeded(cap);
  if (maxLev && need > maxLev)
    return { ok: false, problem: `${coin} allows at most ${maxLev}× on Hyperliquid, and the plan needs room above its top leverage. Keep "Most leverage after gains" below ${maxLev}×.`, fix: "", note };
  if (opening && held.some((p) => p.coin === coin))
    return { ok: false, problem: `This account already holds a ${coin} position. Close it on Hyperliquid first: a plan opens on an empty position.`, fix: "trade", note };
  if (!setting) return { ok: false, problem: `Couldn't read your ${coin} settings on Hyperliquid. Try again in a moment.`, fix: "", note };
  if (!setting.cross)
    return { ok: false, problem: `${coin} is on isolated margin in your Hyperliquid account. Switch it to cross: Skyfloor counts the whole account behind the position.`, fix: "trade", note };
  if (setting.leverage < need)
    return { ok: false, problem: `Set ${coin} leverage to ${need}× or more on Hyperliquid (it's at ${setting.leverage}×). This plan can reach ${+cap.toFixed(1)}×, and its orders need margin to spare. The setting only caps the position; Skyfloor still sets the size.`, fix: "trade", note };
  return { ok: true, problem: "", fix: "", note };
}

const list = (xs) => (xs.length < 2 ? xs.join("") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1]);
