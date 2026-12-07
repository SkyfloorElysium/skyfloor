// tools/deployment.mjs against a real deployment on a local chain: the Elysium stack that the Chrome
// test uses (e2e/chain.mjs). Needs Foundry on the PATH and a build in contracts/out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http } from "viem";
import { differences, entryFor, place, readDemo, readDeployment } from "../tools/deployment.mjs";

const built = existsSync(new URL("../contracts/out/Skyfloor.sol/Skyfloor.json", import.meta.url));
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const skip = !built ? "build the contracts first (forge build)" : !hasAnvil ? "anvil is not installed" : false;
const port = 20545 + Math.floor(Math.random() * 1000);
const rpc = `http://127.0.0.1:${port}`;
let anvil, dir, info, demo;

before(async () => {
  if (skip) return;
  anvil = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  const client = createPublicClient({ transport: http(rpc) });
  for (let i = 0; i < 100; i++) {
    try { await client.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  dir = mkdtempSync(join(tmpdir(), "deployment-"));
  const chain = new URL("../e2e/chain.mjs", import.meta.url).pathname;
  info = JSON.parse(execFileSync("node", [chain, "setup-elysium", rpc, join(dir, "e2e.json")], { encoding: "utf8" }).trim().split("\n").pop());
  demo = JSON.parse(execFileSync("node", [chain, "setup", rpc, join(dir, "demo.json")], { encoding: "utf8" }).trim().split("\n").pop());
});
after(() => {
  anvil?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const base = () => ({ rpc, skyfloor: info.skyfloor, "public-rpc": "https://rpc.example", id: "local", name: "Local", hyperliquid: "Testnet", names: "HYPE:159,BTC:0", "alerts-bot": "SkyfloorAlertsBot" });

test("real deployments come before demos, so the app opens a real one by default", () => {
  const demo = { id: "demo", testVenue: true }, real = { id: "elysium" }, again = { id: "demo", testVenue: true, fromBlock: 9 };
  assert.deepEqual(place([demo], real).map((n) => n.id), ["elysium", "demo"]);
  assert.deepEqual(place([real, demo], again), [real, again], "publishing again replaces the entry");
});

test("the entry comes from the chain: venue, markets and the block it was deployed in", { skip }, async () => {
  const { entry, d } = await entryFor(base());
  assert.equal(entry.skyfloor.toLowerCase(), info.skyfloor.toLowerCase());
  assert.equal(entry.venue.toLowerCase(), info.venue.toLowerCase());
  assert.equal(d.registrar.toLowerCase(), info.registrar.toLowerCase());
  assert.equal(d.builder.toLowerCase(), info.builder.toLowerCase());
  assert.equal(d.builderFee, 25, "Skyfloor's fee, 0.025%, read from the venue");
  assert.deepEqual(entry.assets, { HYPE: 159, BTC: 0 });
  assert.deepEqual(entry.hyperliquid, { api: "https://api.hyperliquid-testnet.xyz", app: "https://app.hyperliquid-testnet.xyz", chain: "Testnet" });
  assert.equal(entry.rpc, "https://rpc.example", "only the public RPC goes into the file");
  const client = createPublicClient({ transport: http(rpc) });
  assert.ok(await client.getCode({ address: entry.skyfloor, blockNumber: BigInt(entry.fromBlock) }));
  assert.equal(await client.getCode({ address: entry.skyfloor, blockNumber: BigInt(entry.fromBlock - 1) }), undefined);
});

test("it refuses what doesn't belong together", { skip }, async () => {
  await assert.rejects(entryFor({ ...base(), names: "HYPE:159,SOL:5" }), /--names lists 5,159, the venue trades 0,159/);
  await assert.rejects(readDeployment({ rpc, skyfloor: info.venue }), "a venue is not a Skyfloor");
  await assert.rejects(entryFor({ ...base(), "public-rpc": undefined }), /--public-rpc/);
});

test("--check finds an entry that no longer matches its chain", { skip }, async () => {
  const { entry } = await entryFor(base());
  const local = { ...entry, rpc };
  assert.deepEqual(await differences(local), []);
  assert.match((await differences({ ...local, venue: "0x000000000000000000000000000000000000dEaD" }))[0], /^local: venue 0x/);
  assert.match((await differences({ ...local, assets: { HYPE: 159 } }))[0], /the venue trades 0,159, the file lists 159/);
  assert.match((await differences({ ...local, chainId: 1 }))[0], /^local: chain 31337, the file says 1$/);
  const file = join(dir, "deployments.json");
  writeFileSync(file, JSON.stringify({ networks: [local] }));
  const ok = spawnSync("node", [new URL("../tools/deployment.mjs", import.meta.url).pathname, "--check", "--out", file], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 network\(s\) match their chains/);
});

test("the demo's entry: a Skyfloor on a demo venue, refused for a real one and the other way round", { skip }, async () => {
  const { entry, d } = await entryFor({ demo: true, rpc, skyfloor: demo.skyfloor, "public-rpc": "https://rpc.example", id: "local-demo", name: "Local · test money", names: "HYPE:159,BTC:0" });
  assert.equal(entry.testVenue, true);
  assert.equal(entry.venue.toLowerCase(), demo.venue.toLowerCase());
  assert.deepEqual(entry.assets, { HYPE: 159, BTC: 0 });
  assert.ok(d.feeder);
  assert.deepEqual(await differences({ ...entry, rpc }), []);
  assert.match((await differences({ ...entry, rpc, venue: info.venue }))[0], /^local-demo: venue 0x/);
  await assert.rejects(readDemo({ rpc, skyfloor: info.skyfloor }), /is not a demo venue/);
  await assert.rejects(readDeployment({ rpc, skyfloor: demo.skyfloor }), "a demo is not the real thing");
});
