// The registrar's signing against Hyperliquid's own Python SDK test vectors (tests/signing_test.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { actionHash, agentKey, orderAction, orderResult, orderWire, phantomAgent, placeOrders, signL1, wireDecimal } from "../src/hlsign.js";

const SDK_KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const sdk = privateKeyToAccount(SDK_KEY);
const units = (x) => BigInt(Math.round(x * 1e8)); // test numbers only; the registrar gets integers already
// The SDK writes r and s without leading zeros, so compare them as numbers.
const same = (sig, want) => {
  assert.equal(BigInt(sig.r), BigInt(want.r), "r");
  assert.equal(BigInt(sig.s), BigInt(want.s), "s");
  assert.equal(sig.v, want.v, "v");
};

test("numbers are written as Hyperliquid writes them", () => {
  assert.equal(wireDecimal(units(100)), "100");
  assert.equal(wireDecimal(units(1670.1)), "1670.1");
  assert.equal(wireDecimal(units(0.0147)), "0.0147");
  assert.equal(wireDecimal(1n), "0.00000001");
  assert.equal(wireDecimal(0n), "0");
  assert.throws(() => wireDecimal(-1n));
});

test("the action hash matches production: a phantom agent the SDK checked against Hyperliquid", () => {
  const action = orderAction([orderWire({ asset: 4, isBuy: true, limitPx: units(1670.1), sz: units(0.0147), reduceOnly: false, tif: "Ioc" })]);
  assert.equal(actionHash(action, { nonce: 1677777606040 }), "0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908");
});

test("L1 signatures match the SDK's: a plain action, with a vault, orders with and without a cloid, a stop", async () => {
  const dummy = { type: "dummy", num: 100000000000 };
  same(await signL1(sdk, dummy, { nonce: 0, mainnet: true }), { r: "0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298", s: "0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8", v: 27 });
  same(await signL1(sdk, dummy, { nonce: 0, mainnet: false }), { r: "0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510", s: "0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613", v: 28 });
  const vault = "0x1719884eb866cb12b2287399b15f7db5e7d775ea";
  same(await signL1(sdk, dummy, { nonce: 0, vault, mainnet: true }), { r: "0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239", s: "0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c", v: 28 });
  same(await signL1(sdk, dummy, { nonce: 0, vault, mainnet: false }), { r: "0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b", s: "0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60", v: 27 });

  const base = { asset: 1, isBuy: true, limitPx: units(100), sz: units(100), reduceOnly: false, tif: "Gtc" };
  const order = orderAction([orderWire(base)]);
  same(await signL1(sdk, order, { nonce: 0, mainnet: true }), { r: "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e", s: "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e", v: 28 });
  same(await signL1(sdk, order, { nonce: 0, mainnet: false }), { r: "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54", s: "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5", v: 27 });

  const withCloid = orderAction([orderWire({ ...base, cloid: 1n })]);
  assert.equal(withCloid.orders[0].c, "0x00000000000000000000000000000001");
  same(await signL1(sdk, withCloid, { nonce: 0, mainnet: true }), { r: "0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3", s: "0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da", v: 27 });
  same(await signL1(sdk, withCloid, { nonce: 0, mainnet: false }), { r: "0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d", s: "0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988", v: 28 });

  // a stop-market: the order a resting floor would be, if the lane takes trigger orders
  const stop = orderAction([orderWire({ ...base, trigger: { isMarket: true, triggerPx: units(103), tpsl: "sl" } })]);
  same(await signL1(sdk, stop, { nonce: 0, mainnet: true }), { r: "0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9", s: "0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405", v: 27 });
  same(await signL1(sdk, stop, { nonce: 0, mainnet: false }), { r: "0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4", s: "0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac", v: 28 });
});

test("a builder code rides last in the order action, its address in lower case, as the SDK writes it", async () => {
  const wires = [orderWire({ asset: 1, isBuy: true, limitPx: units(100), sz: units(100), reduceOnly: false, tif: "Ioc" })];
  const plain = orderAction(wires);
  assert.deepEqual(Object.keys(plain), ["type", "orders", "grouping"], "no builder, no key");
  const coded = orderAction(wires, "na", { b: "0x0000000000000000000000000000000000000B1D", f: 25 });
  assert.deepEqual(Object.keys(coded), ["type", "orders", "grouping", "builder"]);
  assert.deepEqual(coded.builder, { b: "0x0000000000000000000000000000000000000b1d", f: 25 });
  assert.deepEqual(Object.keys(coded.builder), ["b", "f"]);
  assert.notEqual(actionHash(coded, { nonce: 0 }), actionHash(plain, { nonce: 0 }), "the fee is part of what the agent signs");
  // tools/hl-check.mjs has Hyperliquid itself recover the agent from an order signed this way
});

test("one agent key per account, from one secret: different for every account, the same every time", async () => {
  const secret = "0x" + "42".repeat(32);
  const a = agentKey(secret, "0x00000000000000000000000000000000000000A1");
  assert.equal(a, agentKey(secret, "0x00000000000000000000000000000000000000a1"), "letter case doesn't matter");
  assert.notEqual(a, agentKey(secret, "0x00000000000000000000000000000000000000a2"));
  assert.notEqual(a, agentKey("0x" + "43".repeat(32), "0x00000000000000000000000000000000000000a1"));
  assert.match(privateKeyToAccount(a).address, /^0x[0-9a-fA-F]{40}$/);
});

test("placeOrders posts the signed action, and the answer is read as a fill, a refusal or a resting order", async () => {
  const agent = privateKeyToAccount(agentKey("0x" + "11".repeat(32), "0x00000000000000000000000000000000000000a1"));
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: "1.23", avgPx: "40.01", oid: 7 } }] } } }) };
  };
  const wires = [orderWire({ asset: 159, isBuy: false, limitPx: units(38), sz: units(1.23), reduceOnly: true, cloid: 7n })];
  const res = await placeOrders({ api: "https://hl.test/", agent, wires, nonce: 1764720000000, mainnet: true, fetch });
  assert.deepEqual(orderResult(res), { ok: true, filled: "1.23", price: "40.01", oid: 7 });
  const { url, body } = sent[0];
  assert.equal(url, "https://hl.test/exchange");
  assert.deepEqual(Object.keys(body), ["action", "nonce", "signature", "vaultAddress"]);
  assert.deepEqual(body.action.orders[0], { a: 159, b: false, p: "38", s: "1.23", r: true, t: { limit: { tif: "Ioc" } }, c: "0x00000000000000000000000000000007" });
  const td = phantomAgent(actionHash(body.action, { nonce: body.nonce }), true);
  const sig = body.signature.r + body.signature.s.slice(2) + body.signature.v.toString(16);
  assert.equal(await recoverTypedDataAddress({ ...td, signature: sig }), agent.address);

  // With an expiry: sent beside the action, and part of what the agent signs
  await placeOrders({ api: "https://hl.test/", agent, wires, nonce: 1764720000000, expiresAfter: 1764720003000, mainnet: true, fetch });
  const late = sent[1].body;
  assert.deepEqual(Object.keys(late), ["action", "nonce", "signature", "vaultAddress", "expiresAfter"]);
  assert.equal(late.expiresAfter, 1764720003000);
  const td2 = phantomAgent(actionHash(late.action, { nonce: late.nonce, expiresAfter: late.expiresAfter }), true);
  assert.equal(await recoverTypedDataAddress({ ...td2, signature: late.signature.r + late.signature.s.slice(2) + late.signature.v.toString(16) }), agent.address);
  assert.notEqual(late.signature.r, body.signature.r, "the expiry changes the signature");

  assert.deepEqual(orderResult({ status: "ok", response: { type: "order", data: { statuses: [{ error: "Order could not immediately match against any resting orders." }] } } }), { ok: false, filled: "0", error: "Order could not immediately match against any resting orders." });
  assert.deepEqual(orderResult({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 9 } }] } } }), { ok: true, filled: "0", resting: 9 });
  assert.deepEqual(orderResult({ status: "err", response: "User or API Wallet 0xabc does not exist." }), { ok: false, filled: "0", error: "User or API Wallet 0xabc does not exist." });
});
