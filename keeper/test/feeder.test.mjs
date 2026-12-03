// The demo's price feeder against the real DemoVenue on a local chain (anvil), with Hyperliquid played
// by the test. Needs Foundry on the PATH and a build in contracts/out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createFeeder, demoAbi } from "../src/feeder.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
const built = existsSync(new URL("DemoVenue.sol/DemoVenue.json", OUT));
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const skip = !built ? "build the contracts first (forge build)" : !hasAnvil ? "anvil is not installed" : false;
// anvil's public development mnemonic; these accounts only exist on the local test chain
const MNEMONIC = "test test test test test test test test test test test junk";
const [deployer, feederAccount, stranger] = [0, 2, 3].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const port = 21545 + Math.floor(Math.random() * 1000);
let anvil, publicClient, wallet, venue;

// Hyperliquid's metaAndAssetCtxs, for the markets the test names; the rest of the universe is padding
let marks = { BTC: "98765.4", HYPE: "40.512" };
let universeAt159 = "HYPE";
const fetch = async (url, init) => {
  assert.equal(url, "https://hl.test/info");
  assert.deepEqual(JSON.parse(init.body), { type: "metaAndAssetCtxs" });
  const universe = Array.from({ length: 160 }, (_, i) => ({ name: `X${i}` }));
  universe[0] = { name: "BTC" };
  universe[159] = { name: universeAt159 };
  const ctxs = universe.map((u) => ({ markPx: marks[u.name] ?? "1.0" }));
  return { ok: true, status: 200, json: async () => [{ universe }, ctxs] };
};

before(async () => {
  if (skip) return;
  anvil = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  const transport = http(`http://127.0.0.1:${port}`);
  publicClient = createPublicClient({ chain: foundry, transport, pollingInterval: 50 });
  wallet = (account) => createWalletClient({ chain: foundry, transport, account });
  for (let i = 0; i < 100; i++) {
    try { await publicClient.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const a = JSON.parse(readFileSync(new URL("DemoVenue.sol/DemoVenue.json", OUT)));
  const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args: [feederAccount.address, parseUnits("0.00045", 18)] });
  venue = (await publicClient.waitForTransactionReceipt({ hash })).contractAddress;
});
after(() => anvil?.kill());

const markOf = (asset) => publicClient.readContract({ address: venue, abi: demoAbi, functionName: "mark", args: [asset] });

test("posts Hyperliquid's marks on a move, and at least every so often, nothing in between", { skip }, async () => {
  let clock = 1_000_000;
  const feeder = createFeeder({ publicClient, walletClient: wallet(feederAccount), venue, markets: { HYPE: 159, BTC: 0 }, api: "https://hl.test/", fetch, now: () => clock });
  assert.ok(await feeder.tick(), "the first round posts");
  assert.equal(await markOf(159), parseUnits("40.512", 18));
  assert.equal(await markOf(0), parseUnits("98765.4", 18));

  marks = { BTC: "98770", HYPE: "40.52" }; // under 0.05%
  clock += 5_000;
  assert.equal(await feeder.tick(), null, "a small move within 20 s: nothing posted");
  clock += 16_000;
  assert.ok(await feeder.tick(), "20 s without a post: post anyway, so readings stay fresh");
  assert.equal(await markOf(159), parseUnits("40.52", 18));

  marks = { BTC: "98770", HYPE: "40.6" }; // +0.2%
  clock += 1_000;
  assert.ok(await feeder.tick(), "a real move posts at once");
  assert.equal(await markOf(159), parseUnits("40.6", 18));
});

test("refuses to post a price under the wrong name, and nobody but the feeder can post", { skip }, async () => {
  universeAt159 = "NOTHYPE";
  const feeder = createFeeder({ publicClient, walletClient: wallet(feederAccount), venue, markets: { HYPE: 159 }, api: "https://hl.test", fetch });
  await assert.rejects(feeder.tick(), /Hyperliquid's market 159 is NOTHYPE, not HYPE/);
  universeAt159 = "HYPE";
  const impostor = createFeeder({ publicClient, walletClient: wallet(stranger), venue, markets: { HYPE: 159 }, api: "https://hl.test", fetch });
  await assert.rejects(impostor.tick(), /NotFeeder|reverted/);
  assert.equal(await markOf(159), parseUnits("40.6", 18), "the price stayed");
});
