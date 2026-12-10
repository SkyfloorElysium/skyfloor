// Local chain helper for the app's end-to-end test: deploys Skyfloor to anvil behind either the mock
// venue or the real Elysium venue (with a mock lane and mock HyperCore behind it), moves the price, runs
// keeper rounds and settles orders. Usage:
//   node e2e/chain.mjs setup <rpc> <deployments.json>           the demo venue (test money); orders fill at once
//   node e2e/chain.mjs setup-elysium <rpc> <deployments.json>   ElysiumVenue, links and the lane
//   node e2e/chain.mjs mark <deployments.json> <price>          set the HYPE mark price (after a 2 s clock step)
//   node e2e/chain.mjs keeper <deployments.json>                one keeper round
//   node e2e/chain.mjs settle <deployments.json>                Elysium: the last order reaches HyperCore
//   node e2e/chain.mjs unbind <deployments.json>                Elysium: the lane drops the user's binding
//   node e2e/chain.mjs recover-approval '<request json>'        who signed a Hyperliquid approveAgent request
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, getContractAddress, http, parseUnits, recoverTypedDataAddress, serializeSignature, zeroAddress } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createKeeper } from "../keeper/src/keeper.js";

const OUT = new URL("../contracts/out/", import.meta.url);
// Foundry files artifacts under their source file; the HyperCore mocks share one.
const FILE = { PrecompileStub: "MockHyperCore", MockLane: "MockHyperCore", MockClock: "MockHyperCore" };
const artifact = (name) => JSON.parse(readFileSync(new URL(`${FILE[name] || name}.sol/${name}.json`, OUT)));
// anvil's public development mnemonic; these accounts only exist on the local test chain
const MNEMONIC = "test test test test test test test test test test test junk";
const [deployer, user, keeperAccount] = [0, 1, 2].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const wad = (x) => parseUnits(String(x), 18);
const [cmd, a1, a2, a3, a4] = process.argv.slice(2);

const clients = (rpc) => {
  const transport = http(rpc);
  return {
    pub: createPublicClient({ chain: foundry, transport, pollingInterval: 50 }),
    wallet: (account) => createWalletClient({ chain: foundry, transport, account }),
  };
};

const waitForChain = async (pub) => {
  for (let i = 0; i < 100; i++) { try { await pub.getChainId(); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
};
const deployer_ = (pub, wallet) => async (name, args) => {
  const a = artifact(name);
  const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
};
const call = async (pub, wallet, address, name, functionName, args) => {
  const hash = await wallet(deployer).writeContract({ address, abi: artifact(name).abi, functionName, args });
  return pub.waitForTransactionReceipt({ hash });
};
// The mock clock stamps Elysium's data with the time of the latest block, as a fresh reading would be.
const stamp = async (pub, wallet, net, height) => {
  const block = await pub.getBlock();
  await call(pub, wallet, net.clock, "MockClock", "set", [BigInt(height), block.timestamp * 1000n + 500n]);
};

if (cmd === "setup") {
  const { pub, wallet } = clients(a1);
  await waitForChain(pub);
  const deploy = deployer_(pub, wallet);
  // The public demo's venue (test money, posted prices), with the deployer as its feeder and no fee, so
  // the numbers on screen stay round.
  const venue = await deploy("DemoVenue", [deployer.address, 0n]);
  // A reading may be 60 seconds old here, as in the demo: a price only gets a new time when the feeder
  // (here the test) posts one, and starting Chrome on a CI runner can take longer than 5 seconds.
  const skyfloor = await deploy("Skyfloor", [venue, wad(10), wad(0.01), wad(0.05), 60n, 3n, 0n]);
  await call(pub, wallet, venue, "DemoVenue", "setMarks", [[159, 0], [wad(40), wad(90000)]]);
  const config = { networks: [{ id: "local", name: "Local test chain", chainId: 31337, rpc: a1, skyfloor, venue, testVenue: true, fromBlock: 0, pollMs: 500, assets: { HYPE: 159, BTC: 0 } }] };
  writeFileSync(a2, JSON.stringify(config, null, 2));
  console.log(JSON.stringify({ skyfloor, venue, user: user.address }));
} else if (cmd === "setup-elysium") {
  const { pub, wallet } = clients(a1);
  await waitForChain(pub);
  const deploy = deployer_(pub, wallet);
  const hc = await deploy("MockHyperCore", []);
  // HyperCore's read precompiles: stubs that forward to the mock, set at HyperEVM's addresses
  for (const kind of [0x06, 0x0a, 0x0f, 0x13]) {
    const stub = await deploy("PrecompileStub", [hc, kind]);
    const at = "0x" + (0x800 + kind).toString(16).padStart(40, "0");
    await pub.request({ method: "anvil_setCode", params: [at, await pub.getCode({ address: stub })] });
  }
  const lane = await deploy("MockLane", [hc]);
  const clock = await deploy("MockClock", []);
  const nonce = await pub.getTransactionCount({ address: deployer.address });
  const next = getContractAddress({ from: deployer.address, nonce: BigInt(nonce + 1) });
  const registrar = "0x0000000000000000000000000000000000005161";
  const builder = "0x0000000000000000000000000000000000000B1D"; // collects Skyfloor's fee: 0.025% of each fill
  const venue = await deploy("ElysiumVenue", [lane, clock, "0x0000000000000000000000000000000000000800", next, registrar, [159, 0], builder, 25]);
  const skyfloor = await deploy("Skyfloor", [venue, wad(10), wad(0.01), wad(0.05), 60n, 3n, wad(5000)]); // a beta limit that doesn't bind at $1,000
  if (skyfloor.toLowerCase() !== next.toLowerCase()) throw new Error("Skyfloor didn't land where the venue expects it");
  await call(pub, wallet, hc, "MockHyperCore", "list", [159, 2, 400_000n]); // HYPE at $40
  await call(pub, wallet, hc, "MockHyperCore", "list", [0, 5, 900_000n]); // BTC at $90,000
  await call(pub, wallet, hc, "MockHyperCore", "name", [159, "HYPE"]);
  await call(pub, wallet, hc, "MockHyperCore", "name", [0, "BTC"]);
  await call(pub, wallet, hc, "MockHyperCore", "fund", [user.address, 1000n * 10n ** 6n]);
  // Hyperliquid's API is played by the test itself, at a host that doesn't exist (e2e/live.py)
  const hyperliquid = { api: "https://api.hyperliquid.test", app: "https://app.hyperliquid.test", chain: "Testnet" };
  const net = { id: "local-elysium", name: "Local Elysium test chain", chainId: 31337, rpc: a1, skyfloor, venue, venueKind: "elysium", resultsEscrow: "0.01", hyperliquid, alertsBot: "SkyfloorAlertsBot", lane, hc, clock, fromBlock: 0, pollMs: 500, assets: { HYPE: 159, BTC: 0 } };
  await stamp(pub, wallet, net, 1);
  writeFileSync(a2, JSON.stringify({ networks: [net] }, null, 2));
  console.log(JSON.stringify({ skyfloor, venue, user: user.address, registrar, builder }));
} else if (cmd === "recover-approval") {
  // Rebuilt from Hyperliquid's definitions (its Python SDK), not from the app's code
  const { action, signature } = JSON.parse(a1);
  const domain = { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(action.signatureChainId)), verifyingContract: zeroAddress };
  const sig = serializeSignature({ r: signature.r, s: signature.s, v: BigInt(signature.v) });
  const signer = action.type === "approveBuilderFee"
    ? await recoverTypedDataAddress({
        domain,
        types: { "HyperliquidTransaction:ApproveBuilderFee": [{ name: "hyperliquidChain", type: "string" }, { name: "maxFeeRate", type: "string" }, { name: "builder", type: "address" }, { name: "nonce", type: "uint64" }] },
        primaryType: "HyperliquidTransaction:ApproveBuilderFee",
        message: { hyperliquidChain: action.hyperliquidChain, maxFeeRate: action.maxFeeRate, builder: action.builder, nonce: BigInt(action.nonce) },
        signature: sig,
      })
    : await recoverTypedDataAddress({
        domain,
        types: { "HyperliquidTransaction:ApproveAgent": [{ name: "hyperliquidChain", type: "string" }, { name: "agentAddress", type: "address" }, { name: "agentName", type: "string" }, { name: "nonce", type: "uint64" }] },
        primaryType: "HyperliquidTransaction:ApproveAgent",
        message: { hyperliquidChain: action.hyperliquidChain, agentAddress: action.agentAddress, agentName: action.agentName, nonce: BigInt(action.nonce) },
        signature: sig,
      });
  console.log(signer);
} else {
  const net = JSON.parse(readFileSync(a1, "utf8")).networks[0];
  const { pub, wallet } = clients(net.rpc);
  if (cmd === "mark") {
    await pub.request({ method: "evm_increaseTime", params: [2] });
    if (net.venueKind === "elysium") {
      await call(pub, wallet, net.hc, "MockHyperCore", "setMark", [159, BigInt(Math.round(Number(a2) * 1e4))]);
      await stamp(pub, wallet, net, Date.now());
    } else {
      await call(pub, wallet, net.venue, "DemoVenue", "setMarks", [[159], [wad(a2)]]);
    }
    console.log("mark", a2);
  } else if (cmd === "approve-builder-fee") {
    // What Hyperliquid does once an account approves a builder fee: HyperCore lets its orders carry it
    await call(pub, wallet, net.hc, "MockHyperCore", "approveBuilderFee", [a2, a3, Number(a4)]);
    console.log("approved", a4);
  } else if (cmd === "settle") {
    const last = await pub.readContract({ address: net.lane, abi: artifact("MockLane").abi, functionName: "lastNonce" });
    await call(pub, wallet, net.lane, "MockLane", "settle", [last]);
    console.log("settled", String(last));
  } else if (cmd === "unbind") {
    const link = await pub.readContract({ address: net.venue, abi: artifact("ElysiumVenue").abi, functionName: "linkOf", args: [user.address] });
    await call(pub, wallet, net.lane, "MockLane", "unbind", [link]);
    console.log("unbound", link);
  } else if (cmd === "keeper") {
    const keeper = createKeeper({ publicClient: pub, walletClient: wallet(keeperAccount), address: net.skyfloor });
    const sent = await keeper.tick();
    for (const s of sent) await pub.waitForTransactionReceipt({ hash: s.hash });
    console.log("rebalances", sent.length);
  }
}
