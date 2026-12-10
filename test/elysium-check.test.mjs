// tools/elysium-check.mjs on a local chain: before HyperCore's read precompiles answer, and after, with
// the stubs the Chrome test sets at HyperEVM's addresses (e2e/chain.mjs) and a stand-in for Hyperliquid's
// API. Needs Foundry on the PATH and a build in contracts/out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http } from "viem";
import { mnemonicToAccount } from "viem/accounts";

const built = existsSync(new URL("../contracts/out/CoreReadProbe.sol/CoreReadProbe.json", import.meta.url));
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const skip = !built ? "build the contracts first (forge build)" : !hasAnvil ? "anvil is not installed" : false;
const ports = 21545 + Math.floor(Math.random() * 1000);
const tool = new URL("../tools/elysium-check.mjs", import.meta.url).pathname;
let bare, stubbed, hl, dir, user, hlPort;
let hypeMark = "40.0"; // what the stand-in for Hyperliquid says HYPE's mark is

async function chain(port) {
  const proc = spawn("anvil", ["--port", String(port), "--silent"], { stdio: "ignore" });
  const client = createPublicClient({ transport: http(`http://127.0.0.1:${port}`) });
  for (let i = 0; i < 100; i++) {
    try { await client.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  return proc;
}

// Hyperliquid's API as the tool asks it: mainnet's markets match the stubs (BTC 0, HYPE 159), testnet's
// don't (HYPE elsewhere), so the tool has to tell them apart.
function universe(hypeAt) {
  return Array.from({ length: 170 }, (_, i) => (i === 0 ? { name: "BTC", szDecimals: 5 } : i === hypeAt ? { name: "HYPE", szDecimals: 2 } : { name: `X${i}`, szDecimals: 0 }));
}
function answer(net, body) {
  const u = universe(net === "main" ? 159 : 135);
  if (body.type === "metaAndAssetCtxs") return [{ universe: u }, u.map((m) => ({ markPx: m.name === "BTC" ? "90000.0" : m.name === "HYPE" ? hypeMark : "1.0" }))];
  if (body.type === "recentTrades") return [{ coin: body.coin, users: ["0x000000000000000000000000000000000000dEaD", user] }];
  if (body.type === "clearinghouseState")
    return body.user.toLowerCase() === user.toLowerCase()
      ? { marginSummary: { accountValue: "1000.0" }, assetPositions: [{ position: { coin: "HYPE", szi: "10.0" } }] }
      : { marginSummary: { accountValue: "0.0" }, assetPositions: [] };
  return null;
}

before(async () => {
  if (skip) return;
  [bare, stubbed] = await Promise.all([chain(ports), chain(ports + 1)]);
  dir = mkdtempSync(join(tmpdir(), "elysium-check-"));
  const rpc = `http://127.0.0.1:${ports + 1}`;
  const chainJs = new URL("../e2e/chain.mjs", import.meta.url).pathname;
  const out = JSON.parse(execFileSync("node", [chainJs, "setup-elysium", rpc, join(dir, "e2e.json")], { encoding: "utf8" }).trim().split("\n").pop());
  user = out.user;
  // the user buys 10 HYPE at $40 on the mock HyperCore: $600 cash and a $400 position, worth $1,000
  const { hc } = JSON.parse(readFileSync(join(dir, "e2e.json"), "utf8")).networks[0];
  const { abi } = JSON.parse(readFileSync(new URL("../contracts/out/MockHyperCore.sol/MockHyperCore.json", import.meta.url), "utf8"));
  const account = mnemonicToAccount("test test test test test test test test test test test junk");
  const wallet = createWalletClient({ account, transport: http(rpc) });
  const pub = createPublicClient({ transport: http(rpc) });
  const hash = await wallet.writeContract({ address: hc, abi, functionName: "execute", args: [user, 159, true, 4_100_000_000n, 1_000_000_000n, false], chain: null });
  await pub.waitForTransactionReceipt({ hash });
  hl = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(req.url.split("/")[1], JSON.parse(body)))));
  });
  await new Promise((r) => hl.listen(0, "127.0.0.1", r));
  hlPort = hl.address().port;
});
after(() => {
  bare?.kill();
  stubbed?.kill();
  hl?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// Asynchronously: the stand-in for Hyperliquid answers from this same process.
function run(port) {
  const status = join(dir, `status-${port}.json`);
  const args = [tool, "--rpc", `http://127.0.0.1:${port}`, "--chain-id", "31337", "--hl-test", `http://127.0.0.1:${hlPort}/test`, "--hl-main", `http://127.0.0.1:${hlPort}/main`, "--status", status];
  return new Promise((resolve) => {
    const child = spawn("node", args);
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => resolve({ code, out, status: JSON.parse(readFileSync(status, "utf8")) }));
  });
}

test("before the precompiles answer, it says so and stays green", { skip }, async () => {
  const { code, out, status } = await run(ports);
  assert.equal(code, 0, out);
  assert.equal(status.live, false);
  assert.match(out, /HyperCore's read precompiles: no answer yet at 0x0000000000000000000000000000000000000806/);
  assert.match(out, /not live yet/);
});

test("once they answer, it finds the Hyperliquid network they read and checks them, and the venue's code, against it", { skip }, async () => {
  hypeMark = "40.0";
  const { code, out, status } = await run(ports + 1);
  assert.equal(code, 0, out);
  assert.deepEqual([status.live, status.failed], [true, 0]);
  assert.match(out, /ok {3}they read Hyperliquid: Mainnet/);
  assert.match(out, /market ids on Hyperliquid Mainnet, for SKYFLOOR_MARKETS: BTC 0, HYPE 159/);
  assert.match(out, /ok {3}HYPE mark price: 40 on Elysium, 40 on Hyperliquid/);
  assert.match(out, /ok {3}0x\w+'s HYPE position: HYPE 10 and \$1000 on Elysium/);
  assert.match(out, /ok {3}the venue's reading code \(CoreRead\) on Elysium's precompiles: HYPE at 40, size 10, account \$1000/);
  assert.match(out, /all checks passed/);
});

test("a precompile that disagrees with Hyperliquid fails it", { skip }, async () => {
  hypeMark = "50.0";
  const { code, out, status } = await run(ports + 1);
  assert.equal(code, 1, out);
  assert.equal(status.live, true);
  assert.match(out, /FAIL HYPE mark price: 40 on Elysium, 50 on Hyperliquid/);
});
