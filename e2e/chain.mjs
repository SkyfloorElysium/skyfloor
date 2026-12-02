// Local chain helper for the app's end-to-end test: deploys the mock venue and Skyfloor to anvil,
// moves the price and runs keeper rounds. Usage:
//   node e2e/chain.mjs setup <rpc> <deployments.json>   deploy and write the app's network config
//   node e2e/chain.mjs mark <deployments.json> <price>   set the mark price (after a 2 s clock step)
//   node e2e/chain.mjs keeper <deployments.json>         one keeper round
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createKeeper } from "../keeper/src/keeper.js";

const OUT = new URL("../contracts/out/", import.meta.url);
const artifact = (name) => JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, OUT)));
// anvil's public development mnemonic; these accounts only exist on the local test chain
const MNEMONIC = "test test test test test test test test test test test junk";
const [deployer, user, keeperAccount] = [0, 1, 2].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const wad = (x) => parseUnits(String(x), 18);
const [cmd, a1, a2] = process.argv.slice(2);

const clients = (rpc) => {
  const transport = http(rpc);
  return {
    pub: createPublicClient({ chain: foundry, transport, pollingInterval: 50 }),
    wallet: (account) => createWalletClient({ chain: foundry, transport, account }),
  };
};

if (cmd === "setup") {
  const { pub, wallet } = clients(a1);
  for (let i = 0; i < 100; i++) { try { await pub.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const deploy = async (name, args) => {
    const a = artifact(name);
    const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  };
  const venue = await deploy("MockVenue", []);
  // A reading may be 60 seconds old here, not 5: the mock's price only gets a new time when the test sets
  // one, and starting Chrome on a CI runner can take longer than 5 seconds. Staleness has unit tests.
  const skyfloor = await deploy("Skyfloor", [venue, wad(10), wad(0.01), wad(0.05), 60n, 3n]);
  const venueAbi = artifact("MockVenue").abi;
  for (const [asset, price] of [[159, 40], [0, 90000]]) {
    const hash = await wallet(deployer).writeContract({ address: venue, abi: venueAbi, functionName: "setMark", args: [asset, wad(price)] });
    await pub.waitForTransactionReceipt({ hash });
  }
  const config = { networks: [{ id: "local", name: "Local test chain", chainId: 31337, rpc: a1, skyfloor, venue, testVenue: true, fromBlock: 0, pollMs: 500, assets: { HYPE: 159, BTC: 0 } }] };
  writeFileSync(a2, JSON.stringify(config, null, 2));
  console.log(JSON.stringify({ skyfloor, venue, user: user.address }));
} else {
  const net = JSON.parse(readFileSync(a1, "utf8")).networks[0];
  const { pub, wallet } = clients(net.rpc);
  if (cmd === "mark") {
    await pub.request({ method: "evm_increaseTime", params: [2] });
    const hash = await wallet(deployer).writeContract({ address: net.venue, abi: artifact("MockVenue").abi, functionName: "setMark", args: [159, wad(a2)] });
    await pub.waitForTransactionReceipt({ hash });
    console.log("mark", a2);
  } else if (cmd === "keeper") {
    const keeper = createKeeper({ publicClient: pub, walletClient: wallet(keeperAccount), address: net.skyfloor });
    const sent = await keeper.tick();
    for (const s of sent) await pub.waitForTransactionReceipt({ hash: s.hash });
    console.log("rebalances", sent.length);
  }
}
