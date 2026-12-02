// Runs the keeper against a local chain (anvil) with the real Skyfloor contract and the mock venue.
// Needs Foundry on the PATH and a build in contracts/out (`forge build` in contracts/).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits, toFunctionSignature, toEventSignature } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createKeeper } from "../src/keeper.js";
import { skyfloorAbi } from "../src/abi.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
const built = existsSync(new URL("Skyfloor.sol/Skyfloor.json", OUT));
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const skip = !built ? "build the contracts first (forge build)" : !hasAnvil ? "anvil is not installed" : false;
const artifact = (name) => JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, OUT)));
// anvil's public development mnemonic; these accounts only exist on the local test chain
const MNEMONIC = "test test test test test test test test test test test junk";
const [deployer, user, keeperAccount] = [0, 1, 2].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const wad = (x) => parseUnits(String(x), 18);
const ASSET = 1;

let anvil, publicClient, wallet, venue, sky;
const port = 18545 + Math.floor(Math.random() * 1000);

// Moves the local chain's clock forward, so the next block carries a later Hyperliquid reading.
const later = (seconds) => publicClient.request({ method: "evm_increaseTime", params: [seconds] });

async function send(account, address, abi, functionName, args) {
  const hash = await wallet(account).writeContract({ address, abi, functionName, args });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} failed`);
  return receipt;
}

before(async () => {
  if (skip) return;
  anvil = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  const transport = http(`http://127.0.0.1:${port}`);
  publicClient = createPublicClient({ chain: foundry, transport, pollingInterval: 50 });
  wallet = (account) => createWalletClient({ chain: foundry, transport, account });
  for (let i = 0; i < 100; i++) {
    try { await publicClient.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const deploy = async (name, args) => {
    const a = artifact(name);
    const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
    return (await publicClient.waitForTransactionReceipt({ hash })).contractAddress;
  };
  venue = { address: await deploy("MockVenue", []), abi: artifact("MockVenue").abi };
  sky = { address: await deploy("Skyfloor", [venue.address, wad(10), wad(0.01), wad(0.05), 5n, 3n]), abi: artifact("Skyfloor").abi };
  await send(deployer, venue.address, venue.abi, "fund", [user.address, ASSET, wad(1000)]);
  await send(deployer, venue.address, venue.abi, "setAgent", [user.address, sky.address, true]);
  await send(deployer, venue.address, venue.abi, "setMark", [ASSET, wad(40)]);
});

after(() => anvil?.kill());

test("the keeper's ABI matches the built contract", { skip }, () => {
  const built = new Set(artifact("Skyfloor").abi.filter((x) => x.type !== "constructor").map((x) => (x.type === "event" ? toEventSignature(x) : toFunctionSignature(x))));
  for (const item of skyfloorAbi) {
    const sig = item.type === "event" ? toEventSignature(item) : toFunctionSignature(item);
    assert.ok(built.has(sig), `the contract has no ${sig}`);
  }
});

test("the keeper finds open plans and rebalances only when one is due", { skip }, async () => {
  const plan = { maxLoss: wad(0.25), startLev: wad(2), cap: wad(3), band: wad(0.2), lock: false };
  await send(user, sky.address, sky.abi, "open", [ASSET, 1, plan]);
  const size = async () => (await publicClient.readContract({ ...venue, functionName: "accountView", args: [user.address, ASSET] })).size;
  assert.equal(await size(), wad(50));

  const messages = [];
  const keeper = createKeeper({ publicClient, walletClient: wallet(keeperAccount), address: sky.address, protectTip: 2_000_000_000n, log: (m) => messages.push(m) });
  assert.deepEqual(await keeper.tick(), [], "nothing to do right after opening");
  assert.ok(keeper.accounts.has(user.address));

  await later(2); // Skyfloor ignores readings from the same second as its last fill
  await send(deployer, venue.address, venue.abi, "setMark", [ASSET, wad(38)]); // -5%
  const sent = await keeper.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cutsRisk, true, "a drop calls for a trim");
  const tx = await publicClient.getTransaction({ hash: sent[0].hash });
  assert.equal(tx.maxPriorityFeePerGas, 2_000_000_000n, "trims pay the protective tip");
  await publicClient.waitForTransactionReceipt({ hash: sent[0].hash });
  const exposure = Number(await size()) / 1e18 * 38;
  assert.ok(Math.abs(exposure - 1200) < 1e-6, `exposure ${exposure}`);

  assert.deepEqual(await keeper.tick(), [], "back inside the band");
  assert.equal(keeper.inFlight.size, 0);

  await send(user, sky.address, sky.abi, "close", [true]);
  await keeper.tick();
  assert.ok(!keeper.accounts.has(user.address), "a closed plan is dropped");
  assert.equal(await size(), 0n);
  assert.ok(messages.includes("rebalance sent"));
});
