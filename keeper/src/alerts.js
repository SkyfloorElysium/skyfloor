// Telegram alerts for Skyfloor plans. A chat watches an account (through the app's link, or /watch) and
// hears when the plan needs its owner: the approval on Hyperliquid about to end, the link on Elysium come
// unbound, orders refused or unanswered in a row, the plan landing on its floor or stopping. Without them, those
// warnings only reach someone who happens to open the app. Only public information goes out: the
// contract's events and Hyperliquid's list of approvals, so anyone may watch any account.
import { formatEther, getAddress, isAddress } from "viem";
import { watchAbi, watchVenueAbi } from "./abi.js";
import { approvalUntil, builderFeeOf } from "./hl.js";

const DAY = 86_400_000;
export const WARN_DAYS = [21, 7, 1]; // before an approval ends
export const MAX_WATCH = 10; // accounts per chat
export const MARKETS = { 0: "BTC", 1: "ETH", 5: "SOL", 159: "HYPE" };

const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (wad) => {
  const x = Number(formatEther(BigInt(wad)));
  return (x <= -0.005 ? "−$" : "$") + (Math.abs(x) >= 100 ? nf0 : nf2).format(Math.abs(x));
};
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const text0 = (message) => String(message || "").trim().replace(/^\S+\s*/, ""); // a message without its command
const date = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const inDays = (ms) => (ms < DAY ? "less than a day" : `${Math.floor(ms / DAY)} day${ms < 2 * DAY ? "" : "s"}`);

export const HELP = [
  "Skyfloor alerts: a message when a plan needs its owner.",
  "",
  "/watch 0x… to hear about the account that runs a plan",
  "/status for where your plans stand",
  "/stop 0x… to stop hearing about one, /stop for all",
].join("\n");

export function createAlerts({
  publicClient,
  address, // the Skyfloor contract
  send, // (chat, text) => Promise
  store, // { data, save() }: what must survive a restart
  hyperliquid, // optional { api, registrar?, builder?, fetch? }: warn before approvals end, and when the
  // fee approval is missing; builder is { address, fee } or false, read from the venue when not given
  admin, // optional chat id whose /broadcast message goes to every watching chat, for emergencies
  markets = MARKETS,
  appUrl = "https://skyfloorelysium.github.io/skyfloor/live.html",
  fromBlock = 0n,
  logRange = 10_000n,
  approvalEveryMs = 6 * 3600_000, // how often to ask Hyperliquid; hourly once the end is two days off
  boundEveryMs = 10 * 60_000,
  now = Date.now,
  log = () => {},
}) {
  const d = store.data;
  let caughtUp = d.next !== undefined; // a fresh store first catches up quietly; a restarted one tells what it missed
  d.next ??= String(fromBlock);
  d.watch ??= {}; // account => chat ids
  d.plans ??= {}; // account => what the alerts know about its plan, and have already said
  let venue = null;
  let registrar = hyperliquid?.registrar ?? null;
  let builder = hyperliquid?.builder ?? null;

  const market = (asset) => markets[Number(asset)] ?? `market ${asset}`;
  const chatsOf = (account) => d.watch[account] || [];
  const planOf = (account) =>
    (d.plans[account] ??= { active: false, refusals: 0, unanswered: 0, awaiting: null, landed: false, floorTold: "0", approval: 0, warned: null, unbound: false, checkedApproval: 0, checkedBound: 0 });
  const venueAddress = async () => (venue ??= await publicClient.readContract({ address, abi: watchAbi, functionName: "venue" }));

  async function tell(account, text) {
    for (const chat of chatsOf(account)) {
      try {
        await send(chat, text);
      } catch (e) {
        log("send failed", { chat, error: e.message });
      }
    }
  }

  async function onEvent(e) {
    const a = e.args, account = getAddress(a.account), p = planOf(account), who = short(account);
    const say = caughtUp ? (text) => tell(account, text) : async () => {};
    if (e.eventName === "Opened") {
      Object.assign(p, { active: true, refusals: 0, unanswered: 0, awaiting: null, landed: false, floorTold: String(a.floor), warned: null, unbound: false, checkedApproval: 0, checkedBound: 0 });
      await say(`${who}: plan opened, ${market(a.asset)} ${a.dir > 0 ? "long" : "short"}, never below ${money(a.floor)}. The account holds ${money(a.equity)}.`);
    } else if (e.eventName === "Reset") {
      Object.assign(p, { landed: false, floorTold: String(a.floor) });
      await say(`${who}: plan restarted, never below ${money(a.floor)}. The account holds ${money(a.equity)}.`);
    } else if (e.eventName === "Rebalanced") {
      if (p.awaiting !== null && ++p.unanswered === 3 && p.active)
        await say(`${who}: Skyfloor's last 3 orders got no answer from Hyperliquid, so the plan may not be kept on its target. If it goes on, Elysium's connection to Hyperliquid may be down; the position can always be managed on Hyperliquid directly.`);
      p.awaiting = String(a.cloid);
      if (a.target > 0n) p.landed = false;
      else if (!p.landed) {
        p.landed = true;
        await say(`${who}: the account reached its floor, so Skyfloor is closing the position. Account ${money(a.equity)}, floor ${money(a.floor)}. To go again, restart the plan in the app: ${appUrl}`);
      }
    } else if (e.eventName === "FloorRaised") {
      if (a.floor * 100n >= BigInt(p.floorTold) * 105n) {
        p.floorTold = String(a.floor);
        await say(`${who}: gains locked in. The floor is now ${money(a.floor)}.`);
      }
    } else if (e.eventName === "OrderSettled") {
      if (p.awaiting === String(a.cloid)) p.awaiting = null;
      if (p.unanswered >= 3) await say(`${who}: Hyperliquid answers Skyfloor's orders again.`);
      p.unanswered = 0;
      if (a.ok) {
        if (p.refusals >= 3) await say(`${who}: orders go through again.`);
        p.refusals = 0;
      } else if (++p.refusals === 3 && p.active) {
        await say(`${who}: Hyperliquid refused Skyfloor's last 3 orders, so the plan isn't kept on its target. Usually the approval there ended, or the market's margin mode or leverage setting changed. The app shows what to fix: ${appUrl}`);
      }
    } else if (e.eventName === "Closed") {
      p.active = false;
      await say(`${who}: plan stopped${a.flatten ? ", and the position is being sold." : ". The position stays as it is."}`);
    }
  }

  // Catch up on the contract's events up to the latest block.
  async function sync() {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    let next = BigInt(d.next);
    while (next <= head) {
      const to = next + logRange - 1n < head ? next + logRange - 1n : head;
      const events = await publicClient.getContractEvents({ address, abi: watchAbi, fromBlock: next, toBlock: to });
      for (const e of events) await onEvent(e);
      next = to + 1n;
      d.next = String(next);
    }
    caughtUp = true;
  }

  async function checkBound(account, p) {
    if (now() - p.checkedBound < boundEveryMs) return;
    p.checkedBound = now();
    const bound = await publicClient.readContract({ address: await venueAddress(), abi: watchVenueAbi, functionName: "isAgent", args: [account, address] });
    if (!bound && !p.unbound) {
      p.unbound = true;
      await tell(account, `${short(account)}: Skyfloor can't trade the account anymore, because Elysium no longer has it linked. The floor isn't being held. Bind it again in the app: ${appUrl}`);
    } else if (bound && p.unbound) {
      p.unbound = false;
      await tell(account, `${short(account)}: linked again. Skyfloor is holding the floor.`);
    }
  }

  async function checkApproval(account, p) {
    if (!hyperliquid?.api || registrar === false) return;
    const close = p.approval && p.approval - now() < 2 * DAY;
    if (now() - p.checkedApproval < (close ? 3600_000 : approvalEveryMs)) return;
    if (!registrar) {
      try {
        registrar = await publicClient.readContract({ address: await venueAddress(), abi: watchVenueAbi, functionName: "registrar" });
      } catch {
        registrar = false;
        log("approval alerts off: the venue names no registrar", {});
        return;
      }
    }
    if (builder === null) {
      try {
        const v = await venueAddress();
        const [b, fee] = await Promise.all(["builder", "builderFee"].map((functionName) => publicClient.readContract({ address: v, abi: watchVenueAbi, functionName })));
        builder = Number(fee) > 0 ? { address: b, fee: Number(fee) } : false;
      } catch {
        builder = false; // a venue without Skyfloor's fee
      }
    }
    const [until, fee] = await Promise.all([
      approvalUntil(hyperliquid.api, account, registrar, hyperliquid.fetch),
      builder ? builderFeeOf(hyperliquid.api, account, builder.address, hyperliquid.fetch) : null,
    ]);
    p.checkedApproval = now();
    const who = short(account), before = p.approval;
    if (builder && fee < builder.fee && !p.feeWarned) {
      p.feeWarned = true;
      await tell(account, `${who}: Skyfloor's fee isn't approved on this Hyperliquid account, so Hyperliquid refuses its orders and the floor isn't being held. Approve it in the app: ${appUrl}`);
    } else if (builder && fee >= builder.fee && p.feeWarned) {
      p.feeWarned = false;
      await tell(account, `${who}: Skyfloor's fee is approved on Hyperliquid again, so it can trade.`);
    }
    p.approval = until;
    if (p.warned && before && until > before + DAY) {
      p.warned = null;
      await tell(account, `${who}: approval on Hyperliquid renewed, until ${date(until)}.`);
    }
    const left = until - now();
    if (left <= 0) {
      if (p.warned === "ended") return;
      p.warned = "ended";
      await tell(account, until
        ? `${who}: Skyfloor's approval on Hyperliquid ended on ${date(until)}. Until you renew it, Skyfloor can't trade and the floor isn't being held. Renew it in the app: ${appUrl}`
        : `${who}: Skyfloor isn't approved on this Hyperliquid account, so it can't trade and the floor isn't being held. Approve it in the app: ${appUrl}`);
      return;
    }
    const step = WARN_DAYS.filter((n) => left <= n * DAY).pop();
    if (step && (p.warned === null || Number(p.warned) > step)) {
      p.warned = String(step);
      await tell(account, `${who}: Skyfloor's approval on Hyperliquid ends on ${date(until)}, in ${inDays(left)}. Renew it in the app before then to keep the floor held: ${appUrl}`);
    }
  }

  // One round: new events, then the checks that are due for watched plans.
  async function tick() {
    await sync();
    for (const account of Object.keys(d.watch)) {
      const p = d.plans[account];
      if (!p?.active || !chatsOf(account).length) continue;
      try {
        await checkBound(account, p);
        await checkApproval(account, p);
      } catch (e) {
        log("check failed", { account, error: e.shortMessage || e.message });
      }
    }
    store.save();
  }

  async function status(account) {
    try {
      const pos = await publicClient.readContract({ address, abi: watchAbi, functionName: "positionOf", args: [account] });
      if (!pos.active) return `${short(account)}: no open plan.`;
      const v = await publicClient.readContract({ address: await venueAddress(), abi: watchVenueAbi, functionName: "accountView", args: [account, pos.asset] });
      const cushion = v.equity > BigInt(pos.floor) ? v.equity - BigInt(pos.floor) : 0n;
      const until = d.plans[account]?.approval;
      return `${short(account)}: ${market(pos.asset)} ${pos.dir > 0 ? "long" : "short"}. Account ${money(v.equity)}, floor ${money(pos.floor)}, cushion ${money(cushion)}.${until ? ` Approved on Hyperliquid until ${date(until)}.` : ""}`;
    } catch {
      return `${short(account)}: couldn't read the plan right now. Try again in a moment.`;
    }
  }

  // A message to the bot. In groups it only answers its own commands.
  async function onMessage(chat, text, isPrivate = true) {
    const [word = "", arg] = String(text || "").trim().split(/\s+/);
    const cmd = word.toLowerCase().replace(/@\w+$/, "");
    const mine = () => Object.keys(d.watch).filter((a) => d.watch[a].includes(chat));
    if (cmd === "/start" || cmd === "/watch") {
      if (!arg) return send(chat, HELP);
      if (!isAddress(arg, { strict: false })) return send(chat, "That isn't an address. Send /watch with the account that runs the plan: /watch 0x…");
      const account = getAddress(arg.toLowerCase());
      if (!chatsOf(account).includes(chat)) {
        if (mine().length >= MAX_WATCH) return send(chat, `This chat already watches ${MAX_WATCH} accounts. Send /stop 0x… to drop one first.`);
        (d.watch[account] ??= []).push(chat);
        planOf(account);
        store.save();
      }
      return send(chat, `Watching ${short(account)}. You'll hear when its plan needs you: the approval on Hyperliquid about to end, orders being refused, the link coming unbound, the plan landing on its floor or stopping.\n\n${await status(account)}`);
    }
    if (cmd === "/stop") {
      if (arg && !isAddress(arg, { strict: false })) return send(chat, "That isn't an address. Send /stop 0x…, or /stop to stop everything.");
      const drop = arg ? [getAddress(arg.toLowerCase())] : mine();
      for (const a of drop) {
        d.watch[a] = chatsOf(a).filter((c) => c !== chat);
        if (!d.watch[a].length) delete d.watch[a];
      }
      store.save();
      return send(chat, arg ? `Stopped watching ${short(drop[0])}.` : "Stopped watching everything. Send /watch 0x… to start again.");
    }
    if (cmd === "/broadcast" && admin !== undefined && chat === admin) {
      const body = text0(text);
      if (!body) return send(chat, "Send /broadcast followed by the message.");
      const chats = [...new Set(Object.values(d.watch).flat())];
      let sent = 0;
      for (const c of chats) {
        try {
          await send(c, `Skyfloor: ${body}`);
          sent++;
        } catch (e) {
          log("send failed", { chat: c, error: e.message });
        }
      }
      return send(chat, `Sent to ${sent} of ${chats.length} chats.`);
    }
    if (cmd === "/status") {
      const accounts = mine();
      if (!accounts.length) return send(chat, "This chat watches no account yet. Send /watch 0x… with the account that runs the plan.");
      return send(chat, (await Promise.all(accounts.map(status))).join("\n\n"));
    }
    if (isPrivate || cmd === "/help") return send(chat, HELP);
  }

  return { tick, sync, onMessage, status };
}
