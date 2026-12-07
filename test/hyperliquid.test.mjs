import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import * as HL from "../site/hyperliquid.js";

// The key and vectors from Hyperliquid's Python SDK tests (tests/signing_test.py).
const SDK_KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const sdk = privateKeyToAccount(SDK_KEY);
const TRANSFER = [
  { name: "hyperliquidChain", type: "string" },
  { name: "destination", type: "string" },
  { name: "amount", type: "string" },
  { name: "time", type: "uint64" },
];
const sign = (account) => (td) => account.signTypedData(td);

test("user-signed actions match the Python SDK's test vectors", async () => {
  const msg = { destination: "0x5e9ee1089755c3435139848e47e6635505d5a13a", amount: "1", time: 1687816341423, signatureChainId: "0x66eee", hyperliquidChain: "Testnet" };
  const usdSend = HL.splitSignature(await sdk.signTypedData(HL.typedData({ primaryType: "HyperliquidTransaction:UsdSend", fields: TRANSFER }, msg)));
  assert.deepEqual(usdSend, {
    r: "0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073",
    s: "0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7",
    v: 27,
  });
  const withdraw = HL.splitSignature(await sdk.signTypedData(HL.typedData({ primaryType: "HyperliquidTransaction:Withdraw", fields: TRANSFER }, msg)));
  assert.deepEqual(withdraw, {
    r: "0x8363524c799e90ce9bc41022f7c39b4e9bdba786e5f9c72b20e43e1462c37cf9",
    s: "0x58b1411a775938b83e29182e8ef74975f9054c8e97ebf5ec2dc8d51bfc893881",
    v: 28,
  });
});

test("the approval is the SDK's ApproveAgent action, signed on the wallet's own chain", async () => {
  const action = HL.approveAgentAction({ agent: "0xAbCdEf0000000000000000000000000000005161", chain: "Mainnet", chainId: 42161, nonce: 1764720000000, validUntil: 1779408000000 });
  assert.deepEqual(action, {
    type: "approveAgent",
    signatureChainId: "0xa4b1",
    hyperliquidChain: "Mainnet",
    agentAddress: "0xabcdef0000000000000000000000000000005161",
    agentName: "Skyfloor valid_until 1779408000000",
    nonce: 1764720000000,
  });
  const td = HL.typedData(HL.APPROVE_AGENT, action);
  assert.deepEqual(td.domain, { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: "0x0000000000000000000000000000000000000000" });
  assert.deepEqual(td.types["HyperliquidTransaction:ApproveAgent"].map((f) => `${f.type} ${f.name}`), ["string hyperliquidChain", "address agentAddress", "string agentName", "uint64 nonce"]);
  assert.deepEqual(Object.keys(td.message), ["hyperliquidChain", "agentAddress", "agentName", "nonce"]);
  const signature = await sdk.signTypedData(td);
  assert.equal(await recoverTypedDataAddress({ ...td, signature }), sdk.address);
  assert.equal(HL.AGENT_NAME.length <= 16, true, "Hyperliquid caps agent names at 16 characters");
});

// A stand-in for fetch that answers from a function and records what was sent.
function fakeFetch(answer) {
  const calls = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const out = await answer(url, body, calls.length);
    return { ok: out.status === undefined || out.status < 400, status: out.status ?? 200, text: async () => JSON.stringify(out.json) };
  };
  f.calls = calls;
  return f;
}

test("approveAgent posts the signed action, asking for 170 days", async () => {
  const user = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const f = fakeFetch(() => ({ json: { status: "ok", response: { type: "default" } } }));
  const now = 1764720000000;
  const action = await HL.approveAgent({ api: "https://hl", chain: "Testnet", chainId: 31337, agent: "0x0000000000000000000000000000000000005161", sign: sign(user), now: () => now, fetch: f });
  assert.equal(f.calls.length, 1);
  const { url, body } = f.calls[0];
  assert.equal(url, "https://hl/exchange");
  assert.deepEqual(Object.keys(body), ["action", "nonce", "signature", "vaultAddress"]);
  assert.equal(body.nonce, now);
  assert.equal(body.vaultAddress, null);
  assert.deepEqual(body.action, action);
  assert.equal(action.agentName, `Skyfloor valid_until ${now + 170 * HL.DAY}`);
  assert.equal(action.signatureChainId, "0x7a69");
  const { r, s, v } = body.signature;
  const hex = r + s.slice(2) + v.toString(16);
  assert.equal(await recoverTypedDataAddress({ ...HL.typedData(HL.APPROVE_AGENT, body.action), signature: hex }), user.address);
});

test("approveAgent asks for the default term if Hyperliquid refuses the longer one", async () => {
  const user = privateKeyToAccount(SDK_KEY);
  const f = fakeFetch((url, body, n) => (n === 1 ? { json: { status: "err", response: "Invalid valid_until" } } : { json: { status: "ok", response: { type: "default" } } }));
  let retried = 0, t = 1764720000000;
  const action = await HL.approveAgent({ api: "https://hl", chain: "Mainnet", chainId: 1, agent: "0x0000000000000000000000000000000000005161", sign: sign(user), now: () => t++, fetch: f, onRetry: () => retried++ });
  assert.equal(retried, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(action.agentName, "Skyfloor");
  assert.ok(f.calls[1].body.nonce > f.calls[0].body.nonce, "a fresh nonce for the second try");
});

test("approveAgent passes other refusals on, and fails cleanly when Hyperliquid can't be reached", async () => {
  const user = privateKeyToAccount(SDK_KEY);
  const args = { api: "https://hl", chain: "Mainnet", chainId: 1, agent: "0x0000000000000000000000000000000000005161", sign: sign(user) };
  const refusing = fakeFetch(() => ({ json: { status: "err", response: "Must deposit before performing actions." } }));
  await assert.rejects(HL.approveAgent({ ...args, fetch: refusing }), (e) => e instanceof HL.HyperliquidError && e.refused && /deposit/.test(e.message));
  assert.equal(refusing.calls.length, 1);
  const down = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(HL.approveAgent({ ...args, fetch: down }), /Couldn't reach Hyperliquid/);
  const broken = fakeFetch(() => ({ status: 422, json: "Failed to deserialize" }));
  await assert.rejects(HL.approveAgent({ ...args, fetch: broken }), /answered 422/);
});

test("Skyfloor's fee approval is the SDK's ApproveBuilderFee action: a percentage, signed on the wallet's own chain", async () => {
  const action = HL.approveBuilderFeeAction({ builder: "0xB1D0000000000000000000000000000000000B1D", fee: 25, chain: "Mainnet", chainId: 42161, nonce: 1764720000000 });
  assert.deepEqual(action, {
    type: "approveBuilderFee",
    signatureChainId: "0xa4b1",
    hyperliquidChain: "Mainnet",
    maxFeeRate: "0.025%",
    builder: "0xb1d0000000000000000000000000000000000b1d",
    nonce: 1764720000000,
  });
  const td = HL.typedData(HL.APPROVE_BUILDER_FEE, action);
  assert.equal(td.primaryType, "HyperliquidTransaction:ApproveBuilderFee");
  assert.deepEqual(td.types[td.primaryType].map((f) => `${f.type} ${f.name}`), ["string hyperliquidChain", "string maxFeeRate", "address builder", "uint64 nonce"]);
  const signature = await sdk.signTypedData(td);
  assert.equal(await recoverTypedDataAddress({ ...td, signature }), sdk.address);
  assert.deepEqual([0, 1, 10, 25, 100].map(HL.feeRate), ["0%", "0.001%", "0.01%", "0.025%", "0.1%"]);
  for (const bad of [101, 2.5, -1, "x"]) assert.throws(() => HL.feeRate(bad), HL.HyperliquidError);
});

test("approveBuilderFee posts the signed action, and builderFeeOf reads what the account approved", async () => {
  const user = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const f = fakeFetch(() => ({ json: { status: "ok", response: { type: "default" } } }));
  const args = { api: "https://hl", chain: "Testnet", chainId: 31337, builder: "0x0000000000000000000000000000000000000B1D", fee: 25, sign: sign(user), now: () => 1764720000000 };
  const action = await HL.approveBuilderFee({ ...args, fetch: f });
  const { url, body } = f.calls[0];
  assert.equal(url, "https://hl/exchange");
  assert.deepEqual(Object.keys(body), ["action", "nonce", "signature", "vaultAddress"]);
  assert.equal(body.nonce, 1764720000000);
  assert.equal(body.vaultAddress, null);
  assert.deepEqual(body.action, action);
  assert.equal(action.maxFeeRate, "0.025%");
  const { r, s, v } = body.signature;
  assert.equal(await recoverTypedDataAddress({ ...HL.typedData(HL.APPROVE_BUILDER_FEE, body.action), signature: r + s.slice(2) + v.toString(16) }), user.address);

  const refusing = fakeFetch(() => ({ json: { status: "err", response: "Must deposit before performing actions." } }));
  await assert.rejects(HL.approveBuilderFee({ ...args, fetch: refusing }), (e) => e instanceof HL.HyperliquidError && e.refused && /deposit/.test(e.message));

  const q = fakeFetch(() => ({ json: 25 }));
  assert.equal(await HL.builderFeeOf("https://hl", "0xAbC0000000000000000000000000000000000001", "0x0000000000000000000000000000000000000B1D", q), 25);
  assert.deepEqual(q.calls[0].body, { type: "maxBuilderFee", user: "0xabc0000000000000000000000000000000000001", builder: "0x0000000000000000000000000000000000000b1d" });
  assert.equal(await HL.builderFeeOf("https://hl", "0x1", "0x2", fakeFetch(() => ({ json: null }))), 0, "no answer counts as nothing approved");
});

test("splitSignature takes v as 0/1 or 27/28 and rejects anything else", () => {
  const body = "11".repeat(32) + "22".repeat(32);
  assert.equal(HL.splitSignature("0x" + body + "00").v, 27);
  assert.equal(HL.splitSignature("0x" + body + "1c").v, 28);
  assert.equal(HL.splitSignature("0x" + body + "1b").r, "0x" + "11".repeat(32));
  assert.throws(() => HL.splitSignature("0x" + body), /can't use/);
});

test("agentOf finds Skyfloor's agent in the account's list, whatever the letter case", async () => {
  const f = fakeFetch((url, body) => {
    assert.deepEqual(body, { type: "extraAgents", user: "0xuser" });
    return { json: [{ name: "bot", address: "0x1111111111111111111111111111111111111111", validUntil: 1 }, { name: "Skyfloor", address: "0xABCDEF0000000000000000000000000000005161", validUntil: 1779408000000 }] };
  });
  assert.deepEqual(await HL.agentOf("https://hl", "0xuser", "0xabcdef0000000000000000000000000000005161", f), { name: "Skyfloor", validUntil: 1779408000000 });
  assert.equal(await HL.agentOf("https://hl", "0xuser", "0x2222222222222222222222222222222222222222", f), null);
});

test("market settings, positions and max leverage are read from Hyperliquid's answers", async () => {
  const f = fakeFetch((url, body) => {
    if (body.type === "activeAssetData") return { json: { user: body.user, coin: body.coin, leverage: { type: "isolated", value: 3, rawUsd: "-12.0" }, maxTradeSzs: ["0", "0"], availableToTrade: ["0", "0"] } };
    if (body.type === "clearinghouseState") return { json: { marginSummary: { accountValue: "1000.5" }, assetPositions: [{ type: "oneWay", position: { coin: "BTC", szi: "0.01" } }, { type: "oneWay", position: { coin: "ETH", szi: "0.0" } }] } };
    if (body.type === "meta") return { json: { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "HYPE", szDecimals: 2, maxLeverage: 10 }] } };
  });
  assert.deepEqual(await HL.marketSetting("https://hl", "0xuser", "HYPE", f), { cross: false, leverage: 3 });
  assert.deepEqual(await HL.positions("https://hl", "0xuser", f), [{ coin: "BTC", size: 0.01 }]);
  assert.deepEqual(await HL.maxLeverage("https://hl", f), { BTC: 40, HYPE: 10 });
});

test("checkMarket: cross margin and a leverage setting above the plan's top", () => {
  const base = { coin: "HYPE", cap: 3, maxLev: 10 };
  assert.equal(HL.leverageNeeded(2), 3);
  assert.equal(HL.leverageNeeded(2.5), 3);
  assert.equal(HL.leverageNeeded(3), 4);
  assert.deepEqual(HL.checkMarket({ ...base, setting: { cross: true, leverage: 4 } }), { ok: true, problem: "", fix: "", note: "" });
  const low = HL.checkMarket({ ...base, setting: { cross: true, leverage: 3 } });
  assert.equal(low.ok, false);
  assert.match(low.problem, /Set HYPE leverage to 4× or more on Hyperliquid \(it's at 3×\)/);
  assert.equal(low.fix, "trade");
  const iso = HL.checkMarket({ ...base, setting: { cross: false, leverage: 10 } });
  assert.equal(iso.ok, false);
  assert.match(iso.problem, /isolated margin/);
  assert.match(HL.checkMarket({ ...base, setting: null }).problem, /Couldn't read/);
  const top = HL.checkMarket({ coin: "HYPE", cap: 10, maxLev: 10, setting: { cross: true, leverage: 10 } });
  assert.equal(top.ok, false);
  assert.match(top.problem, /at most 10×/);
  assert.equal(HL.checkMarket({ coin: "HYPE", cap: 9.5, maxLev: 10, setting: { cross: true, leverage: 10 } }).ok, true);
  const held = [{ coin: "BTC", size: 1 }, { coin: "ETH", size: -2 }, { coin: "HYPE", size: 0.5 }];
  const restart = HL.checkMarket({ ...base, setting: { cross: true, leverage: 5 }, held, opening: false });
  assert.equal(restart.ok, true, "a running plan's own position is expected");
  assert.match(restart.note, /also holds BTC and ETH\./);
  const opening = HL.checkMarket({ ...base, setting: { cross: true, leverage: 5 }, held });
  assert.equal(opening.ok, false);
  assert.match(opening.problem, /already holds a HYPE position/);
  assert.match(opening.note, /also holds BTC and ETH\./);
});

test("an agent belongs to one account: who it trades for decides whether this account may approve it", async () => {
  const me = "0xAbC0000000000000000000000000000000000001";
  const f = fakeFetch((url, body) => {
    assert.deepEqual(Object.keys(body), ["type", "user"]);
    assert.equal(body.type, "userRole");
    return { json: { "0xagentofme": { role: "agent", data: { user: me } }, "0xagentofsomeone": { role: "agent", data: { user: "0x9999999999999999999999999999999999999999" } }, "0xavault": { role: "vault" }, "0xsub": { role: "subAccount", data: { master: me } } }[body.user] ?? { role: "missing" } };
  });
  const role = (a) => HL.roleOf("https://hl", a, f);
  assert.deepEqual(await role("0xAgentOfMe"), { role: "agent", owner: me.toLowerCase() });
  assert.deepEqual(await role("0xfresh"), { role: "missing", owner: null });
  assert.equal(HL.agentConflict(await role("0xfresh"), me), "", "a fresh address may become the agent");
  assert.equal(HL.agentConflict(await role("0xagentofme"), me), "", "already ours: renewing is fine");
  assert.match(HL.agentConflict(await role("0xagentofsomeone"), me), /already trades for another Hyperliquid account/);
  assert.match(HL.agentConflict(await role("0xavault"), me), /a Hyperliquid account of its own/);
  assert.match(HL.agentConflict(await role("0xsub"), me), /a Hyperliquid account of its own/);
});
