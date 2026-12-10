// The Telegram alerts against the real Skyfloor contract and the mock venue on a local chain (anvil),
// with Telegram and Hyperliquid played by the test. Needs Foundry on the PATH and a build in contracts/out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, getAddress, http, parseUnits } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createAlerts, HELP, MAX_WATCH, money } from "../src/alerts.js";
import { fileStore, telegram } from "../src/telegram.js";

const OUT = new URL("../../contracts/out/", import.meta.url);
const built = existsSync(new URL("Skyfloor.sol/Skyfloor.json", OUT));
const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
const skip = !built ? "build the contracts first (forge build)" : !hasAnvil ? "anvil is not installed" : false;
const artifact = (name) => JSON.parse(readFileSync(new URL(`${name}.sol/${name}.json`, OUT)));
// anvil's public development mnemonic; these accounts only exist on the local test chain
const MNEMONIC = "test test test test test test test test test test test junk";
const [deployer, owner, keeperAccount] = [0, 1, 2].map((i) => mnemonicToAccount(MNEMONIC, { addressIndex: i }));
const wad = (x) => parseUnits(String(x), 18);
const HYPE = 159;
const CHAT = 7;
const DAY = 86_400_000;

let anvil, publicClient, wallet, venue, sky;
const port = 19545 + Math.floor(Math.random() * 1000);
const later = (seconds) => publicClient.request({ method: "evm_increaseTime", params: [seconds] });
async function send(account, address, abi, functionName, args) {
  const hash = await wallet(account).writeContract({ address, abi, functionName, args });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} failed`);
}
const toVenue = (fn, args) => send(deployer, venue.address, venue.abi, fn, args);
async function mark(px) {
  await later(2);
  await toVenue("setMark", [HYPE, wad(px)]);
}
const rebalance = () => send(keeperAccount, sky.address, sky.abi, "rebalance", [owner.address]);
const plan = { maxLoss: wad(0.25), startLev: wad(2), cap: wad(3), band: wad(0.2), lock: false };

// Telegram, as the alerts see it
let inbox = [];
const deliver = async (chat, text) => { inbox.push({ chat, text }); };
const take = () => { const out = inbox; inbox = []; return out; };
const memory = { data: {}, save() {} };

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
  await toVenue("fund", [owner.address, HYPE, wad(1000)]);
  await toVenue("setAgent", [owner.address, sky.address, true]);
  await mark(40);
});
after(() => anvil?.kill());

test("a fresh start catches up quietly; /watch answers with where the plan stands", { skip }, async () => {
  await send(owner, sky.address, sky.abi, "open", [HYPE, 1, plan]); // before the alerts start: history
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory });
  await alerts.tick();
  assert.deepEqual(take(), [], "nothing from before the alerts started");

  await alerts.onMessage(CHAT, `/watch ${owner.address.toLowerCase()}`);
  const [hello] = take();
  assert.equal(hello.chat, CHAT);
  assert.match(hello.text, /^Watching 0x7099…79C8\. You'll hear when its plan needs you/);
  assert.match(hello.text, /0x7099…79C8: HYPE long\. Account \$1,000, floor \$750, cushion \$250\./);
  assert.deepEqual(memory.data.watch, { [owner.address]: [CHAT] });

  await alerts.onMessage(CHAT, "/watch 0x1234");
  assert.match(take()[0].text, /isn't an address/);
  await alerts.onMessage(CHAT, "hello");
  assert.equal(take()[0].text, HELP);
  await alerts.onMessage(-100, "hello everyone", false);
  assert.deepEqual(take(), [], "in a group, only its own commands get an answer");
  await alerts.onMessage(-100, "/status@SkyfloorBot", false);
  assert.match(take()[0].text, /watches no account yet/);
});

test("refused orders, the floor and stopping reach the chat, once each", { skip }, async () => {
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory });
  await toVenue("setRejecting", [true]);
  for (const px of [44, 44.2, 44.4]) {
    await mark(px);
    await rebalance();
  }
  await alerts.tick();
  const refused = take();
  assert.equal(refused.length, 1);
  assert.match(refused[0].text, /Hyperliquid refused Skyfloor's last 3 orders/);
  assert.match(refused[0].text, /https:\/\/skyfloorelysium\.github\.io\/skyfloor\/live\.html$/);

  await toVenue("setRejecting", [false]);
  await mark(44.5);
  await rebalance();
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: orders go through again."]);

  await mark(30); // far below the floor
  await rebalance();
  await alerts.tick();
  const landed = take();
  assert.equal(landed.length, 1);
  assert.match(landed[0].text, /^0x7099…79C8: the account reached its floor, so Skyfloor is closing the position\. Account \$\d+/);

  await send(owner, sky.address, sky.abi, "close", [false]);
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: plan stopped. The position stays as it is."]);
});

test("after a restart: approvals ending, renewed and ended, and a link coming unbound", { skip }, async () => {
  const registrar = "0x0000000000000000000000000000000000005161";
  let clock = 1_800_000_000_000, until = clock + 10 * DAY, asked = 0;
  const fetch = async (url, init) => {
    asked++;
    assert.equal(url, "https://hl.test/info");
    assert.deepEqual(JSON.parse(init.body), { type: "extraAgents", user: owner.address });
    return { ok: true, status: 200, json: async () => [{ name: "Skyfloor", address: registrar, validUntil: until }] };
  };
  await toVenue("fund", [owner.address, HYPE, wad(1000)]);
  await mark(40);
  await send(owner, sky.address, sky.abi, "open", [HYPE, 1, plan]); // while the alerts are down
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory, hyperliquid: { api: "https://hl.test/", registrar, fetch }, now: () => clock });

  await alerts.tick();
  const [opened, soon] = take();
  assert.match(opened.text, /^0x7099…79C8: plan opened, HYPE long, never below \$\d/, "a restarted service tells what it missed");
  assert.match(soon.text, /approval on Hyperliquid ends on January 25, 2027, in 10 days\. Renew it in the app/);
  await alerts.tick();
  assert.deepEqual(take(), []);
  assert.equal(asked, 1, "Hyperliquid is asked every six hours, not every round");

  clock += 4 * DAY;
  await alerts.tick();
  assert.match(take()[0].text, /ends on January 25, 2027, in 6 days/);
  clock += 7 * 3600_000;
  until = clock + 170 * DAY;
  await alerts.tick();
  assert.match(take()[0].text, /approval on Hyperliquid renewed, until July 8, 2027\./);

  until = clock - 1000;
  clock += 7 * 3600_000;
  await alerts.tick();
  assert.match(take()[0].text, /approval on Hyperliquid ended on .+\. Until you renew it, Skyfloor can't trade and the floor isn't being held/);
  clock += 7 * 3600_000;
  await alerts.tick();
  assert.deepEqual(take(), [], "said once");

  await toVenue("setAgent", [owner.address, sky.address, false]);
  clock += 11 * 60_000;
  await alerts.tick();
  assert.match(take()[0].text, /Skyfloor can't trade the account anymore, because Elysium no longer has it linked/);
  await toVenue("setAgent", [owner.address, sky.address, true]);
  clock += 11 * 60_000;
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: linked again. Skyfloor is holding the floor."]);

  const status = await alerts.status(owner.address);
  assert.match(status, /Approved on Hyperliquid until/);
});

test("orders that get no answer: one message after three, one when answers come back", { skip }, async () => {
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory });
  await alerts.tick();
  take();
  await toVenue("setAsync", [true]); // orders wait for a result that doesn't come
  for (const px of [44, 44.2, 44.4, 44.6]) {
    await later(2); // with mark's own 2 s: past the contract's 3 s order timeout
    await mark(px);
    await rebalance();
  }
  await alerts.tick();
  const silent = take();
  assert.equal(silent.length, 1);
  assert.match(silent[0].text, /^0x7099…79C8: Skyfloor's last 3 orders got no answer from Hyperliquid/);
  const queued = await publicClient.readContract({ address: venue.address, abi: venue.abi, functionName: "queued" });
  await toVenue("settle", [queued - 1n]); // the lane answers again, late
  await toVenue("setAsync", [false]);
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: Hyperliquid answers Skyfloor's orders again."]);
});

test("a missing fee approval: one message, and one when it is back", { skip }, async () => {
  const registrar = "0x0000000000000000000000000000000000005161", builder = "0x0000000000000000000000000000000000000B1D";
  let clock = 1_900_000_000_000, approvedFee = 0;
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.type === "maxBuilderFee") assert.deepEqual(body, { type: "maxBuilderFee", user: owner.address.toLowerCase(), builder: builder.toLowerCase() });
    const answer = body.type === "extraAgents" ? [{ name: "Skyfloor", address: registrar, validUntil: clock + 170 * DAY }] : approvedFee;
    return { ok: true, status: 200, json: async () => answer };
  };
  const pos = await publicClient.readContract({ address: sky.address, abi: sky.abi, functionName: "positionOf", args: [owner.address] });
  if (!pos.active) await send(owner, sky.address, sky.abi, "open", [HYPE, 1, plan]);
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: { data: {}, save() {} }, hyperliquid: { api: "https://hl.test", registrar, builder: { address: builder, fee: 25 }, fetch }, now: () => clock });
  await alerts.tick(); // a fresh start catches up quietly
  await alerts.onMessage(CHAT, `/watch ${owner.address}`);
  take();
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: Skyfloor's fee isn't approved on this Hyperliquid account, so Hyperliquid refuses its orders and the floor isn't being held. Approve it in the app: https://skyfloorelysium.github.io/skyfloor/live.html"]);
  clock += 7 * 3600_000;
  await alerts.tick();
  assert.deepEqual(take(), [], "said once");
  approvedFee = 25;
  clock += 7 * 3600_000;
  await alerts.tick();
  assert.deepEqual(take().map((m) => m.text), ["0x7099…79C8: Skyfloor's fee is approved on Hyperliquid again, so it can trade."]);
});

test("/stop ends the messages; a chat watches at most ten accounts", { skip }, async () => {
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory });
  await alerts.onMessage(CHAT, "/stop");
  assert.deepEqual(take().map((m) => m.text), ["Stopped watching everything. Send /watch 0x… to start again."]);
  await send(owner, sky.address, sky.abi, "close", [true]);
  await alerts.tick();
  assert.deepEqual(take(), [], "nobody watches it now");

  for (let i = 1; i <= MAX_WATCH; i++) await alerts.onMessage(9, `/watch 0x${String(i).padStart(40, "0")}`);
  assert.equal(take().length, MAX_WATCH);
  await alerts.onMessage(9, `/watch 0x${"ab".repeat(20)}`);
  assert.match(take()[0].text, /already watches 10 accounts/);
});

test("in an emergency the admin chat reaches every watching chat, and nobody else can", { skip }, async () => {
  const ADMIN = 1;
  const alerts = createAlerts({ publicClient, address: sky.address, send: deliver, store: memory, admin: ADMIN });
  take();
  await alerts.onMessage(9, "/broadcast hello everyone");
  assert.deepEqual(take(), [{ chat: 9, text: HELP }], "to anyone else it's an unknown command");
  await alerts.onMessage(ADMIN, "/broadcast Stop your plans in the app: we found a fault.");
  assert.deepEqual(take(), [
    { chat: 9, text: "Skyfloor: Stop your plans in the app: we found a fault." },
    { chat: ADMIN, text: "Sent to 1 of 1 chats." },
  ]);
});

test("money reads like the app", () => {
  assert.equal(money(wad(1000)), "$1,000");
  assert.equal(money(wad(12.5)), "$12.50");
  assert.equal(money(-wad(250)), "−$250");
});

test("the Telegram client keeps the token out of errors; the store survives a restart", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { status: 200, json: async () => (calls.length === 1 ? { ok: true, result: { message_id: 1 } } : { ok: false, description: "Forbidden: bot was blocked by the user" }) };
  };
  const tg = telegram("123:SECRET", fake);
  await tg.send(5, "hi");
  assert.equal(calls[0].url, "https://api.telegram.org/bot123:SECRET/sendMessage");
  assert.deepEqual(calls[0].body, { chat_id: 5, text: "hi", link_preview_options: { is_disabled: true } });
  await assert.rejects(tg.send(5, "hi"), (e) => e.message === "Telegram sendMessage: Forbidden: bot was blocked by the user" && !e.message.includes("SECRET"));

  const dir = mkdtempSync(join(tmpdir(), "alerts-"));
  try {
    const a = fileStore(join(dir, "alerts.json"));
    a.data.watch = { [getAddress(owner.address)]: [CHAT] };
    a.save();
    assert.deepEqual(fileStore(join(dir, "alerts.json")).data, a.data);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
