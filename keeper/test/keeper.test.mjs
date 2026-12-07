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
import { skyfloorAbi, venueAbi, watchAbi, watchVenueAbi } from "../src/abi.js";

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
  sky = { address: await deploy("Skyfloor", [venue.address, wad(10), wad(0.01), wad(0.05), 5n, 3n, 0n]), abi: artifact("Skyfloor").abi };
  await send(deployer, venue.address, venue.abi, "fund", [user.address, ASSET, wad(1000)]);
  await send(deployer, venue.address, venue.abi, "setAgent", [user.address, sky.address, true]);
  await send(deployer, venue.address, venue.abi, "setMark", [ASSET, wad(40)]);
});

after(() => anvil?.kill());

test("the keeper's ABI matches the built contracts", { skip }, () => {
  const sigs = (name) => new Set(artifact(name).abi.filter((x) => x.type !== "constructor").map((x) => (x.type === "event" ? toEventSignature(x) : toFunctionSignature(x))));
  for (const [abi, name] of [[skyfloorAbi, "Skyfloor"], [venueAbi, "ElysiumVenue"], [watchAbi, "Skyfloor"], [watchVenueAbi, "ElysiumVenue"]]) {
    const built = sigs(name);
    for (const item of abi) {
      const sig = item.type === "event" ? toEventSignature(item) : toFunctionSignature(item);
      assert.ok(built.has(sig), `${name} has no ${sig}`);
    }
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

// A plan for a fresh account, and helpers for a keeper on a clock the test moves.
async function planFor(index) {
  const owner = mnemonicToAccount(MNEMONIC, { addressIndex: index });
  await send(deployer, venue.address, venue.abi, "fund", [owner.address, ASSET, wad(1000)]);
  await send(deployer, venue.address, venue.abi, "setAgent", [owner.address, sky.address, true]);
  await mark(40);
  await send(owner, sky.address, sky.abi, "open", [ASSET, 1, { maxLoss: wad(0.25), startLev: wad(2), cap: wad(3), band: wad(0.2), lock: false }]);
  return owner;
}
async function mark(px) {
  await later(2); // a reading from a later second than the last order's result
  await send(deployer, venue.address, venue.abi, "setMark", [ASSET, wad(px)]);
}
const rejecting = (on) => send(deployer, venue.address, venue.abi, "setRejecting", [on]);
async function round(keeper) {
  const sent = await keeper.tick();
  for (const s of sent) await publicClient.waitForTransactionReceipt({ hash: s.hash });
  return sent;
}

test("orders refused in a row: adds wait after two, trims only after five, and one fill clears it", { skip }, async () => {
  const owner = await planFor(3);
  let clock = 1_000_000;
  const keeper = createKeeper({ publicClient, walletClient: wallet(keeperAccount), address: sky.address, now: () => clock });
  assert.deepEqual(await round(keeper), []);
  await rejecting(true); // as Hyperliquid does without an approval, or without margin for the order

  // A rise calls for adding. Two refusals are retried at once; then adds wait 30 s, then 60 s.
  await mark(44);
  assert.equal((await round(keeper)).length, 1);
  await mark(44.5);
  assert.equal((await round(keeper)).length, 1);
  await mark(45);
  assert.deepEqual(await round(keeper), [], "two refusals in a row: adds wait");
  assert.deepEqual(keeper.status().waiting, [owner.address]);
  clock += 29_000;
  assert.deepEqual(await round(keeper), [], "still inside the first 30 s");
  clock += 2_000;
  assert.equal((await round(keeper)).length, 1, "one more try after 30 s");
  await mark(45.5);
  assert.deepEqual(await round(keeper), [], "then a 60 s wait");

  // A fall calls for trimming: trims keep going until five refusals in a row, then wait 5 s, then 10 s.
  await mark(38);
  const trim = await round(keeper);
  assert.equal(trim.length, 1, "three refusals don't hold back a trim");
  assert.equal(trim[0].cutsRisk, true);
  await mark(37);
  assert.equal((await round(keeper)).length, 1, "nor four");
  await mark(36);
  assert.deepEqual(await round(keeper), [], "five refusals in a row: trims wait 5 s");
  clock += 5_001;
  assert.equal((await round(keeper)).length, 1);
  await mark(35.5);
  assert.deepEqual(await round(keeper), [], "then 10 s");

  // The refusals stop: the next trim fills, and adds go out again at once.
  await rejecting(false);
  clock += 10_001;
  assert.equal((await round(keeper)).length, 1);
  await mark(38);
  const add = await round(keeper);
  assert.equal(add.length, 1, "a fill clears the streak");
  assert.equal(add[0].cutsRisk, false);
  assert.deepEqual(keeper.status().waiting, []);
  await send(owner, sky.address, sky.abi, "close", [true]);
});

test("with Hyperliquid's API set, an account whose orders fail and whose approval ended waits for its owner", { skip }, async () => {
  const owner = await planFor(4);
  const registrar = "0x0000000000000000000000000000000000005161";
  let listed = [], down = false;
  const asked = [];
  const fetch = async (url, init) => {
    asked.push(JSON.parse(init.body));
    if (down) throw new TypeError("fetch failed");
    return { ok: true, status: 200, json: async () => listed };
  };
  let clock = 2_000_000;
  const messages = [];
  const keeper = createKeeper({ publicClient, walletClient: wallet(keeperAccount), address: sky.address, now: () => clock, hyperliquid: { api: "https://hl.test/", registrar, fetch }, log: (m) => messages.push(m) });
  assert.deepEqual(await round(keeper), []);
  await rejecting(true);

  await mark(44);
  assert.equal((await round(keeper)).length, 1, "an account with no failures is never held back");
  assert.equal(asked.length, 0, "and Hyperliquid isn't asked about it");
  await mark(44.5);
  assert.deepEqual(await round(keeper), [], "a failure and no approval listed: hold back");
  assert.deepEqual(asked, [{ type: "extraAgents", user: owner.address }]);
  assert.deepEqual(keeper.status().unapproved, [owner.address]);
  assert.ok(messages.includes("no approval on Hyperliquid, waiting for the owner"));
  await mark(38);
  assert.deepEqual(await round(keeper), [], "trims too: they can't fill without an approval");
  assert.equal(asked.length, 1, "the answer is kept for a minute");

  listed = [{ name: "Skyfloor", address: registrar.toUpperCase().replace("0X", "0x"), validUntil: clock + 170 * 86_400_000 }];
  await rejecting(false);
  clock += 60_001;
  await mark(38);
  const trim = await round(keeper);
  assert.equal(trim.length, 1, "renewed: trading again");
  assert.equal(asked.length, 2);
  assert.deepEqual(keeper.status().unapproved, []);

  // If Hyperliquid can't be asked, the keeper trades: it never holds back on a guess.
  await rejecting(true);
  await mark(44);
  assert.equal((await round(keeper)).length, 1);
  down = true;
  clock += 5 * 60_001;
  await mark(44.5);
  assert.equal((await round(keeper)).length, 1, "Hyperliquid down: send anyway");
  assert.ok(messages.includes("approval check failed"));
  await rejecting(false);
  await send(owner, sky.address, sky.abi, "close", [true]);
});

test("an account whose orders fail and whose approval of Skyfloor's fee is missing waits for its owner too", { skip }, async () => {
  const owner = await planFor(9);
  const registrar = "0x0000000000000000000000000000000000005161", builder = "0x0000000000000000000000000000000000000B1D";
  let approvedFee = 0;
  const asked = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    asked.push(body);
    const answer = body.type === "extraAgents" ? [{ name: "Skyfloor", address: registrar, validUntil: clock + 170 * 86_400_000 }] : approvedFee;
    return { ok: true, status: 200, json: async () => answer };
  };
  let clock = 4_000_000;
  const messages = [];
  const keeper = createKeeper({ publicClient, walletClient: wallet(keeperAccount), address: sky.address, now: () => clock, hyperliquid: { api: "https://hl.test", registrar, builder: { address: builder, fee: 25 }, fetch }, log: (m, d) => messages.push([m, d]) });
  assert.deepEqual(await round(keeper), []);
  await rejecting(true);
  await mark(44);
  assert.equal((await round(keeper)).length, 1);
  await mark(44.5);
  assert.deepEqual(await round(keeper), [], "the agent is approved but the fee isn't: hold back");
  assert.deepEqual(asked.find((b) => b.type === "maxBuilderFee"), { type: "maxBuilderFee", user: owner.address.toLowerCase(), builder: builder.toLowerCase() });
  assert.deepEqual(keeper.status().unapproved, [owner.address]);
  const held = messages.find(([m]) => m === "no approval on Hyperliquid, waiting for the owner");
  assert.deepEqual([held[1].feeApproved, held[1].feeNeeded], [0, 25]);

  approvedFee = 25;
  await rejecting(false);
  clock += 60_001;
  await mark(38);
  assert.equal((await round(keeper)).length, 1, "the fee approved: trading again");
  assert.deepEqual(keeper.status().unapproved, []);
  await send(owner, sky.address, sky.abi, "close", [true]);
});

test("orders that get no answer count as failures too: a lane that stopped answering is backed off", { skip }, async () => {
  const owner = await planFor(5);
  let clock = 3_000_000;
  const keeper = createKeeper({ publicClient, walletClient: wallet(keeperAccount), address: sky.address, now: () => clock });
  assert.deepEqual(await round(keeper), []);
  await send(deployer, venue.address, venue.abi, "setAsync", [true]); // orders wait for a result that doesn't come
  const unanswered = async (px) => {
    await later(4); // past the contract's 3 s order timeout
    await mark(px);
  };
  await mark(44);
  assert.equal((await round(keeper)).length, 1);
  await unanswered(44.2);
  assert.equal((await round(keeper)).length, 1, "the first order timed out: try again");
  await unanswered(44.4);
  assert.equal((await round(keeper)).length, 1, "one unanswered so far");
  await unanswered(44.6);
  assert.deepEqual(await round(keeper), [], "two in a row: adds wait");
  assert.equal(keeper.streaks.get(owner.address).fails, 2);

  // The lane comes back: a late fill clears the streak, and the next add goes out at once.
  const queued = await publicClient.readContract({ address: venue.address, abi: venue.abi, functionName: "queued" });
  await send(deployer, venue.address, venue.abi, "settle", [queued - 1n]);
  await send(deployer, venue.address, venue.abi, "setAsync", [false]);
  await unanswered(55); // far enough up that the rule adds again
  assert.equal((await round(keeper)).length, 1, "a fill clears it");
  assert.equal(keeper.streaks.get(owner.address).fails, 0);
  await send(owner, sky.address, sky.abi, "close", [false]);
});

test("plans are checked in batches: reads grow with every hundred plans, not with every plan", { skip }, async () => {
  const owners = [];
  for (const i of [6, 7, 8]) owners.push(await planFor(i));
  let reads = 0;
  const counting = { ...publicClient, readContract: (args) => { if (args.functionName === "checkMany") reads++; return publicClient.readContract(args); } };
  const keeper = createKeeper({ publicClient: counting, walletClient: wallet(keeperAccount), address: sky.address, batch: 2 });
  assert.deepEqual(await round(keeper), []);
  assert.equal(reads, 2, "three plans in batches of two: two reads");
  await mark(36); // a drop: all three are due for a trim
  const sent = await round(keeper);
  assert.deepEqual(sent.map((s) => s.account).sort(), owners.map((o) => o.address).sort());
  assert.ok(sent.every((s) => s.cutsRisk));
  for (const o of owners) await send(o, sky.address, sky.abi, "close", [true]);
});
