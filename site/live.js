// The Skyfloor app: connect a wallet, set the account up on Hyperliquid and Elysium, open a plan and
// watch it. Loaded by live.html; its own file so the page's Content Security Policy can forbid inline
// scripts, since a page that asks a wallet for signatures must not run anything injected into it.
import * as HL from "./hyperliquid.js";
if (window.top !== window.self) {
  document.body.textContent = `Skyfloor's app doesn't run inside another page. Open it directly: ${location.href}`;
  throw new Error("Skyfloor's app was loaded inside a frame");
}
const S = window.Skyfloor;
document.getElementById("planForm").addEventListener("submit", (e) => e.preventDefault());
const $ = (q) => document.querySelector(q);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (x) => (x <= -0.005 ? "−$" : "$") + (Math.abs(x) >= 100 ? nf0 : nf2).format(Math.abs(x));
const pct = (x) => (x >= 0.0005 ? "+" : x <= -0.0005 ? "−" : "") + (Math.abs(x) * 100).toFixed(1) + "%";
const pc = (x) => +(x * 100).toFixed(0) + "%";
const lv = (x) => +x.toFixed(1) + "×";
const px = (x) => "$" + (x >= 1000 ? nf0.format(x) : x >= 10 ? x.toFixed(2) : x.toFixed(4));
const qty = (x) => { const a = Math.abs(x); return a >= 100 ? nf0.format(a) : a >= 1 ? a.toFixed(2) : a.toPrecision(3); };
const num = (x) => Number(x) / 1e18; // 18-decimal on-chain amounts to numbers for display
const say = (el, text, bad) => { el.textContent = text || ""; el.classList.toggle("bad", !!bad); };

let V, net, chain, pub, wallet = null, account = null, timer = 0, busy = false;
let hl = null; // Hyperliquid's API and app, when the venue trades there through Elysium
const st = Object.assign({ coin: "HYPE", dir: 1, lock: false }, S.PRESETS.balanced);

// Contract interfaces
let skyAbi, venueAbi, linkAbi;
function abis() {
  const plan = "(uint64 maxLoss, uint64 startLev, uint64 cap, uint64 band, bool lock)";
  skyAbi = V.parseAbi([
    `function open(uint32 asset, int8 dir, ${plan} plan)`,
    "function close(bool flatten)",
    `function reset(${plan} plan)`,
    `function positionOf(address account) view returns ((${plan} plan, uint32 asset, int8 dir, bool active, uint64 pendingSince, uint64 validAfter, uint128 pending, uint256 floor, uint256 top))`,
    "function check(address account) view returns (bool due, uint256 floor, int256 exposure, uint256 target)",
    "function maxExposure() view returns (uint256)",
    `event Opened(address indexed account, uint32 asset, int8 dir, ${plan} plan, uint256 equity, uint256 floor)`,
    "event Rebalanced(address indexed account, uint128 indexed cloid, int256 equity, uint256 floor, int256 exposure, uint256 target, bool isBuy, uint256 size)",
    "event FloorRaised(address indexed account, uint256 floor)",
    "event OrderSettled(address indexed account, uint128 indexed cloid, bool ok, int256 filled)",
    "event Closed(address indexed account, bool flatten)",
    `event Reset(address indexed account, ${plan} plan, uint256 equity, uint256 floor)`,
    "error AlreadyOpen()", "error NotOpen()", "error BadPlan()", "error NotAgent()", "error StaleReading()", "error NoPrice()",
    "error PositionNotEmpty()", "error TooSmall()", "error OrderPending()", "error ReadingBeforeLastOrder()", "error NotVenue()",
    // raised by the Elysium venue underneath
    "error NotBound()", "error IsolatedMargin()", "error UnsupportedAsset()", "error OrderTooSmall()", "error OrderTooLarge()",
    "error ReadFailed(address precompile)", "error NotLinked()", "error AlreadyLinked()",
  ]);
  venueAbi = V.parseAbi([
    "function accountView(address account, uint32 asset) view returns ((int256 equity, int256 size, uint256 markPx, uint256 time))",
    "function isAgent(address account, address agent) view returns (bool)",
    "function fund(address account, uint32 asset, int256 usd)",
    "function setAgent(address account, address agent, bool on)",
    "function link() payable returns (address)",
    "function linkOf(address account) view returns (address)",
    "function registrar() view returns (address)",
    "function builder() view returns (address)",
    "function builderFee() view returns (uint16)",
  ]);
  linkAbi = V.parseAbi(["function rebind(address registrar)"]);
}
const REASONS = {
  NotAgent: "Let Skyfloor trade your account first (step 1).",
  PositionNotEmpty: "This account already holds a position in that market. Close it on Hyperliquid first: a plan opens on an empty position.",
  TooSmall: "The account needs more funds for this plan.",
  BadPlan: "Those settings are outside Skyfloor's limits.",
  AlreadyOpen: "This account already has an open plan.",
  StaleReading: "Hyperliquid's data is running late. Try again in a moment.",
  NoPrice: "Hyperliquid has no price for this market right now.",
  NotOpen: "There is no open plan on this account.",
  OrderPending: "An order is still on its way. Try again in a few seconds.",
  ReadingBeforeLastOrder: "Hyperliquid's data hasn't caught up with the last order yet. Try again in a second.",
  NotBound: "Elysium no longer has your Hyperliquid account bound to your Skyfloor link. Approve the agent on Hyperliquid again, then come back.",
  NotLinked: "Link your Hyperliquid account first (step 1).",
  AlreadyLinked: "Your Hyperliquid account is already linked.",
  IsolatedMargin: "Switch this market to cross margin on Hyperliquid. Skyfloor counts your whole account behind the position.",
  UnsupportedAsset: "Skyfloor can't trade this market.",
  OrderTooSmall: "That order is smaller than Hyperliquid's smallest size for this market.",
  OrderTooLarge: "That order is larger than Hyperliquid accepts.",
  ReadFailed: "Couldn't read this market from Hyperliquid. Try again in a moment.",
};
function reason(e) {
  if (e?.code === 4001 || /rejected|denied/i.test(e?.message || "")) return "You cancelled it in your wallet.";
  if (e instanceof HL.HyperliquidError) {
    if (/must deposit/i.test(e.message)) return "Hyperliquid only takes approvals from accounts with funds. Deposit first, then approve.";
    return e.refused ? `Hyperliquid refused the approval: ${e.message}` : e.message;
  }
  const revert = e?.walk ? e.walk((x) => x instanceof V.ContractFunctionRevertedError) : null;
  const name = revert?.data?.errorName;
  return (name && REASONS[name]) || e?.shortMessage || e?.message || "Something went wrong.";
}

// Plan form
const seg = (el, name, items, cur) => { $(el).innerHTML = items.map(([v, label]) => `<label><input type="radio" name="${name}" value="${esc(v)}" id="${name}-${esc(v)}"${String(v) === String(cur) ? " checked" : ""}><span>${esc(label)}</span></label>`).join(""); };
const presetOf = () => Object.keys(S.PRESETS).find((k) => { const p = S.PRESETS[k]; return Math.abs(p.maxLoss - st.maxLoss) < 1e-9 && Math.abs(p.startLev - st.startLev) < 1e-9 && Math.abs(p.cap - st.cap) < 1e-9; }) || "";
const SL = { maxLoss: [(v) => v / 100, (x) => Math.round(x * 100), (x) => pc(x)], startLev: [(v) => v, (x) => x, lv], cap: [(v) => v, (x) => x, lv] };
function paintForm() {
  seg("#o-coin", "coin", Object.keys(net.assets).map((c) => [c, c]), st.coin);
  seg("#o-dir", "dir", [[1, "Long"], [-1, "Short"]], st.dir);
  seg("#o-preset", "preset", [["careful", "Careful"], ["balanced", "Balanced"], ["bold", "Bold"]], presetOf());
  sliders();
}
function sliders() {
  for (const k in SL) {
    const el = $("#" + k), v = SL[k][1](st[k]);
    el.value = v;
    el.style.setProperty("--p", ((v - el.min) / (el.max - el.min)) * 100 + "%");
    $("#v-" + k).textContent = SL[k][2](st[k]);
  }
  $("#lock").checked = st.lock;
}
$("#planForm").addEventListener("change", (e) => {
  const t = e.target;
  if (t.name === "coin") st.coin = t.value;
  if (t.name === "dir") st.dir = +t.value;
  if (t.name === "preset") { Object.assign(st, S.PRESETS[t.value]); sliders(); }
  if (t.id === "lock") st.lock = t.checked;
  refresh();
});
$("#planForm").addEventListener("input", (e) => {
  const k = e.target.id;
  if (!SL[k]) return;
  st[k] = SL[k][0](+e.target.value);
  if (k === "startLev" && st.cap < st.startLev) st.cap = Math.min(10, Math.ceil(st.startLev * 2) / 2);
  if (k === "cap" && st.startLev > st.cap) st.startLev = st.cap;
  sliders();
  const p = presetOf();
  for (const r of document.querySelectorAll('input[name="preset"]')) r.checked = r.value === p;
  planNote();
});
let lastEquity = 0, mode = "open", changing = false;
let limit = 0; // the deployment's largest position in dollars during the beta, 0 for none
function planNote() {
  const E = lastEquity, F = (1 - st.maxLoss) * E;
  const first = limit ? Math.min(st.startLev * E, limit) : st.startLev * E;
  const beta = limit ? ` During the beta, Skyfloor keeps any position at or under ${money(limit)}.` : "";
  if (mode === "plan") {
    $("#planNote").textContent = `Restarting sets the floor ${pc(st.maxLoss)} below today's ${money(E)}: ${money(F)}, and moves the position to ${lv(E > 0 ? first / E : st.startLev)}, up to ${lv(st.cap)} after gains. The new floor can be lower than the current one.${beta}`;
  } else {
    $("#planNote").textContent = E > 0
      ? `With ${money(E)} in the account: floor ${money(F)}, a first position of ${money(first)} (${lv(first / E)}), up to ${lv(st.cap)} after gains.${beta}`
      : "Fund the account to see what this plan opens.";
  }
  updateOpen();
}

// Hyperliquid: Skyfloor's approval and the account's market settings live there, not on Elysium. Its
// answers are kept for a few polls, so the app asks it every 15 s or so rather than every 3.
const hlCache = new Map();
async function hlGet(key, ttl, fn) {
  const hit = hlCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  hlCache.set(key, { at: Date.now(), value });
  return value;
}
const hlTtl = () => 5 * (net.pollMs || 3000);
const RENEW_DAYS = 21;
const date = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
let registrar = null;
let builder = null; // Skyfloor's fee: { address, fee } with fee in tenths of a basis point, 0 for none
async function venueTerms() {
  registrar ??= await pub.readContract({ address: net.venue, abi: venueAbi, functionName: "registrar" });
  builder ??= await Promise.all(["builder", "builderFee"].map((functionName) => pub.readContract({ address: net.venue, abi: venueAbi, functionName })))
    .then(([address, fee]) => ({ address, fee: Number(fee) }));
}
async function permission() { // Skyfloor's approval on Hyperliquid: null, or { name, validUntil }
  await venueTerms();
  return hlGet("agent", hlTtl() * (mode === "plan" ? 4 : 1), () => HL.agentOf(hl.api, account, registrar));
}
async function feeApproved() { // whether the account approved Skyfloor's fee on Hyperliquid
  await venueTerms();
  if (!builder.fee) return true;
  return (await hlGet("fee", hlTtl() * (mode === "plan" ? 4 : 1), () => HL.builderFeeOf(hl.api, account, builder.address))) >= builder.fee;
}
async function withdrawFee() {
  await venueTerms();
  await HL.approveBuilderFee({ api: hl.api, chain: hl.chain, chainId: await wallet.getChainId(), builder: builder.address, fee: 0, sign: (td) => wallet.signTypedData(td) });
  hlCache.delete("fee");
}
const feeText = () => (builder?.fee ? `Skyfloor's fee is ${HL.feeRate(builder.fee)} of each trade it makes, paid on Hyperliquid, which never charges more than you approved.` : "");
// Signs what Hyperliquid still needs: Skyfloor's agent (new, ended or ending soon), its fee, or both.
async function approveOnHyperliquid(msgEl) {
  await venueTerms();
  const [perm, feeOk] = await Promise.all([permission().catch(() => null), feeApproved().catch(() => false)]);
  const needAgent = !perm || perm.validUntil - Date.now() < RENEW_DAYS * HL.DAY;
  const chainId = await wallet.getChainId();
  const sign = (td) => wallet.signTypedData(td);
  if (needAgent) {
    // An agent belongs to one Hyperliquid account: never ask to approve one that already trades for another.
    const conflict = HL.agentConflict(await HL.roleOf(hl.api, registrar), account);
    if (conflict) throw new HL.HyperliquidError(conflict);
    await HL.approveAgent({
      api: hl.api, chain: hl.chain, chainId, agent: registrar, sign,
      onRetry: () => say(msgEl, "Hyperliquid wants a shorter approval. Confirm once more in your wallet."),
    });
    hlCache.delete("agent");
  }
  if (!feeOk) {
    if (needAgent) say(msgEl, "Now Skyfloor's fee: confirm once more in your wallet.");
    await HL.approveBuilderFee({ api: hl.api, chain: hl.chain, chainId, builder: builder.address, fee: builder.fee, sign });
    hlCache.delete("fee");
  }
}
let mk = null, mkErr = ""; // the last market reading from Hyperliquid, for st.coin
async function loadMarket() {
  const coin = st.coin;
  try {
    const [maxLev, setting, held] = await Promise.all([
      hlGet("meta", 3600e3, () => HL.maxLeverage(hl.api)),
      hlGet("setting:" + coin, hlTtl(), () => HL.marketSetting(hl.api, account, coin)),
      hlGet("held", hlTtl(), () => HL.positions(hl.api, account)),
    ]);
    mk = { coin, maxLev: maxLev[coin], setting, held };
    mkErr = "";
  } catch (e) {
    mkErr = "Couldn't reach Hyperliquid to check your settings. Trying again shortly.";
  }
}
// Shows what Hyperliquid's settings say about the plan in the form, and whether they let it open.
function paintMarket() {
  if (!hl) return true;
  const r = mkErr ? { ok: false, problem: mkErr }
    : !mk || mk.coin !== st.coin ? { ok: false, problem: `Checking your ${st.coin} settings on Hyperliquid.` }
    : HL.checkMarket({ coin: st.coin, cap: st.cap, setting: mk.setting, maxLev: mk.maxLev, held: mk.held, opening: mode === "open" });
  say($("#marketMsg"), r.problem || r.note, !!r.problem);
  $("#marketActions").innerHTML = r.fix === "trade" ? `<a class="btn" href="${esc(`${hl.app}/trade/${st.coin}`)}" target="_blank" rel="noopener">Change it on Hyperliquid</a>` : "";
  return r.ok;
}
let openGate = false; // everything but the market check allows opening (or restarting)
function updateOpen() {
  const ok = paintMarket();
  $("#open").disabled = busy || !openGate || !ok;
}
// The plan form sits in the open steps, or in the plan card when changing a running plan.
function placeForm(slot, restarting) {
  const f = $("#planForm");
  if (f.parentElement !== slot) slot.appendChild(f);
  $("#f-coin").hidden = restarting;
  $("#f-dir").hidden = restarting;
  $("#open").textContent = restarting ? "Restart from today's balance" : "Open the plan";
}
$("#changeBtn").addEventListener("click", () => {
  changing = !changing;
  $("#changeSlot").hidden = !changing;
  $("#changeBtn").setAttribute("aria-expanded", String(changing));
  if (changing && planNow) { Object.assign(st, planNow); paintForm(); planNote(); }
});
let planNow = null;
let feedCoin = null; // the last plan's market: its activity stays on screen after it stops, to show how the sell went

// Wallet and chain
async function connect() {
  say($("#connectMsg"), "");
  if (!window.ethereum) { say($("#connectMsg"), "No browser wallet found. Install one such as Rabby or MetaMask, then reload this page.", true); return; }
  try {
    const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" });
    const id = parseInt(await window.ethereum.request({ method: "eth_chainId" }), 16);
    if (id !== net.chainId) {
      const hex = "0x" + net.chainId.toString(16);
      try {
        await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
      } catch (e) {
        if (e?.code !== 4902) throw e;
        await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: net.name, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [net.rpc], blockExplorerUrls: net.explorer ? [net.explorer] : [] }] });
      }
    }
    account = V.getAddress(addr);
    wallet = V.createWalletClient({ chain, transport: V.custom(window.ethereum), account });
    $("#connectCard").hidden = true;
    await refresh();
    clearInterval(timer);
    timer = setInterval(refresh, net.pollMs || 3000);
  } catch (e) {
    say($("#connectMsg"), reason(e), true);
  }
}
$("#connect").addEventListener("click", connect);
window.ethereum?.on?.("accountsChanged", () => location.reload());
window.ethereum?.on?.("chainChanged", () => location.reload());

async function send(functionName, args, address = net.skyfloor, abi = skyAbi, value) {
  const hash = await wallet.writeContract({ address, abi, functionName, args, ...(value ? { value } : {}) });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction failed on-chain.");
  return receipt;
}
async function act(button, msgEl, work, done) {
  if (busy) return;
  busy = true;
  button.disabled = true;
  say(msgEl, "Confirm it in your wallet.");
  try { await work(); say(msgEl, done || ""); } catch (e) { say(msgEl, reason(e), true); }
  busy = false;
  button.disabled = false;
  await refresh();
}

// State
async function refresh() {
  if (!account) return;
  try {
    const pos = await pub.readContract({ address: net.skyfloor, abi: skyAbi, functionName: "positionOf", args: [account] });
    if (!pos.active) await showOpen(); else await showPlan(pos);
  } catch (e) {
    say($("#planMsg"), "Couldn't read the chain: " + (e.shortMessage || e.message), true);
  }
}

// Replaces an element's markup only when it changes, so buttons aren't rebuilt on every poll. True if it did.
function setHtml(el, markup) {
  if (el._markup === markup) return false;
  el._markup = markup;
  el.innerHTML = markup;
  return true;
}
const linkBtn = (id) => `<button type="button" id="${id}">Link your account on Elysium</button>`;
async function rebind() {
  const link = await pub.readContract({ address: net.venue, abi: venueAbi, functionName: "linkOf", args: [account] });
  registrar ??= await pub.readContract({ address: net.venue, abi: venueAbi, functionName: "registrar" });
  return send("rebind", [registrar], link, linkAbi);
}

// What letting Skyfloor trade still needs, as [note, buttons]. One next step at a time.
function agentStep({ agent, linked, funded, perm, feeOk, approved }) {
  const any = "Skyfloor needs permission to place and cancel orders on your Hyperliquid account. It can't withdraw or move funds, and you can revoke it at any time.";
  if (net.testVenue) return [any, agent ? "" : `<button type="button" id="approve">Allow Skyfloor on the test venue</button>`];
  if (net.venueKind !== "elysium") return [agent ? "Skyfloor can place and cancel orders on your account, and nothing else." : any + " Approve it on Hyperliquid, then come back.", ""];
  const escrow = Number(net.resultsEscrow || 0);
  if (!linked)
    return [`Skyfloor trades through a small contract of your own on Elysium, linked to your Hyperliquid account${hl ? ", and an approval you sign on Hyperliquid" : ""}. Together they let it place and cancel orders and nothing else: it can't withdraw or move funds, and you can revoke it at any time.${escrow > 0 ? ` Linking puts ${escrow} HYPE aside to pay for order results.` : ""}`, linkBtn("linkBtn")];
  if (!agent) return ["Your link isn't bound to your Hyperliquid account on Elysium anymore, so Skyfloor can't trade. Bind it again: one transaction.", `<button type="button" id="rebindBtn">Bind it again</button>`];
  if (!hl) return ["Linked. Skyfloor sends orders through a small contract of your own on Elysium. It can place and cancel orders and nothing else, and you can revoke it on Hyperliquid at any time.", ""];
  if (perm === undefined || feeOk === undefined) return ["Linked. Couldn't reach Hyperliquid to check Skyfloor's approval there. Trying again shortly.", ""];
  const fee = feeText() ? " " + feeText() : "";
  if (!approved) {
    const agentOk = !!perm && perm.validUntil > Date.now();
    const lead = !agentOk && perm ? `Skyfloor's approval on Hyperliquid ended on ${date(perm.validUntil)}. ` : "Linked. ";
    if (!funded) return [lead + "Next, approve Skyfloor on Hyperliquid. Hyperliquid only takes approvals from accounts with funds, so deposit first.", ""];
    const what = agentOk
      ? "Now approve Skyfloor's fee on Hyperliquid: your wallet signs a message, with no gas. Until then Hyperliquid refuses Skyfloor's orders."
      : feeOk
        ? `Now approve Skyfloor on Hyperliquid: your wallet signs a message, with no gas. It lasts ${HL.VALID_DAYS} days, and you can revoke it on Hyperliquid's API page at any time.`
        : `Now approve Skyfloor on Hyperliquid: your wallet signs two messages, with no gas. One lets Skyfloor place and cancel orders for ${HL.VALID_DAYS} days, which you can revoke on Hyperliquid's API page at any time; the other approves its fee.`;
    return [lead + what + fee, `<button type="button" id="approveHL">Approve on Hyperliquid</button>`];
  }
  const soon = perm.validUntil - Date.now() < RENEW_DAYS * HL.DAY;
  // Hyperliquid has no page for fee approvals, so the app withdraws it: a signature, no gas
  const withdraw = builder?.fee ? `<button type="button" class="quiet" id="withdrawFee">Withdraw the fee approval</button>` : "";
  return [`Ready. Skyfloor can place and cancel orders on your Hyperliquid account until ${date(perm.validUntil)}, and nothing else. You can revoke it on Hyperliquid's API page at any time.` + fee, (soon ? `<button type="button" id="approveHL">Renew the approval</button>` : "") + withdraw];
}

async function showOpen() {
  if (mode !== "open") { mode = "open"; changing = false; $("#changeSlot").hidden = true; placeForm($("#stepPlan"), false); }
  $("#openCard").hidden = false;
  $("#planCard").hidden = true;
  if (feedCoin) feed(feedCoin).catch(() => {});
  const asset = net.assets[st.coin];
  const elysium = net.venueKind === "elysium";
  const [agent, view, link, perm, feeOk] = await Promise.all([
    pub.readContract({ address: net.venue, abi: venueAbi, functionName: "isAgent", args: [account, net.skyfloor] }),
    pub.readContract({ address: net.venue, abi: venueAbi, functionName: "accountView", args: [account, asset] }),
    elysium ? pub.readContract({ address: net.venue, abi: venueAbi, functionName: "linkOf", args: [account] }) : null,
    hl ? permission().catch(() => undefined) : null, // undefined: Hyperliquid didn't answer
    hl ? feeApproved().catch(() => undefined) : true,
    hl ? loadMarket() : null,
  ]);
  const linked = elysium && !/^0x0+$/.test(link);
  lastEquity = Math.max(0, num(view.equity));
  const funded = lastEquity > 0;
  const approved = !hl || (!!perm && perm.validUntil > Date.now() && feeOk === true);
  const ready = agent && approved;
  $("#stepFund").classList.toggle("done", funded);
  $("#stepAgent").classList.toggle("done", ready);
  $("#title").textContent = "Open a Skyfloor plan";
  $("#sub").textContent = "Pick the most you can lose and the leverage to start at. Skyfloor keeps the account above that floor.";
  $("#figs").innerHTML = "";
  $("#fundNote").textContent = funded ? `The account holds ${money(lastEquity)}.` : hl ? "The Hyperliquid account is empty. Deposit USDC on Hyperliquid, then come back." : "The Hyperliquid account is empty.";
  if (setHtml($("#fundActions"), net.testVenue ? `<button type="button" id="addFunds">Add $1,000 of test funds</button>` : hl && !funded ? `<a class="btn" href="${esc(hl.app + "/portfolio")}" target="_blank" rel="noopener">Deposit on Hyperliquid</a>` : ""))
    $("#addFunds")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), () => send("fund", [account, net.assets[st.coin], 1000n * 10n ** 18n], net.venue, venueAbi)));
  const [note, buttons] = agentStep({ agent, linked, funded, perm, feeOk, approved });
  $("#agentNote").textContent = note;
  if (setHtml($("#agentActions"), buttons)) {
    $("#approve")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), () => send("setAgent", [account, net.skyfloor, true], net.venue, venueAbi)));
    $("#linkBtn")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), () => send("link", [], net.venue, venueAbi, V.parseUnits(String(net.resultsEscrow || 0), 18))));
    $("#rebindBtn")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), rebind, "Bound again."));
    $("#approveHL")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), () => approveOnHyperliquid($("#openMsg")), "Approved on Hyperliquid."));
    $("#withdrawFee")?.addEventListener("click", (e) => act(e.target, $("#openMsg"), withdrawFee, "Fee approval withdrawn. Skyfloor can't trade this account until you approve it again."));
  }
  openGate = ready && funded;
  planNote();
}

// On a running plan: anything that stops Skyfloor from trading, before it matters.
async function permWarn() {
  const [agent, perm, feeOk] = await Promise.all([
    pub.readContract({ address: net.venue, abi: venueAbi, functionName: "isAgent", args: [account, net.skyfloor] }),
    permission().catch(() => undefined),
    feeApproved().catch(() => undefined),
  ]);
  const left = perm ? perm.validUntil - Date.now() : 0;
  let text = "", bad = true, buttons = "";
  if (!agent) {
    text = "Your link isn't bound to your Hyperliquid account on Elysium anymore, so Skyfloor can't trade and the floor isn't being held. Bind it again: one transaction.";
    buttons = `<button type="button" class="go" id="planRebind">Bind it again</button>`;
  } else if (perm !== undefined && left <= 0) {
    text = perm
      ? `Skyfloor's approval on Hyperliquid ended on ${date(perm.validUntil)}. Until you renew it, Skyfloor can't trade and the floor isn't being held.`
      : "Skyfloor isn't approved on your Hyperliquid account, so it can't trade and the floor isn't being held. Approve it again: your wallet signs a message, with no gas.";
    buttons = `<button type="button" class="go" id="planApprove">${perm ? "Renew the approval" : "Approve on Hyperliquid"}</button>`;
  } else if (feeOk === false) {
    text = "Skyfloor's fee isn't approved on your Hyperliquid account anymore, so Hyperliquid refuses its orders and the floor isn't being held. Approve it again: your wallet signs a message, with no gas.";
    buttons = `<button type="button" class="go" id="planApprove">Approve the fee</button>`;
  } else if (perm && left < RENEW_DAYS * HL.DAY) {
    bad = false;
    text = `Skyfloor's approval on Hyperliquid ends on ${date(perm.validUntil)}. Renew it before then to keep the floor held.`;
    buttons = `<button type="button" id="planApprove">Renew the approval</button>`;
  }
  say($("#permMsg"), text, bad && !!text);
  if (setHtml($("#permActions"), buttons)) {
    $("#planRebind")?.addEventListener("click", (e) => act(e.target, $("#planMsg"), rebind, "Bound again."));
    $("#planApprove")?.addEventListener("click", (e) => act(e.target, $("#planMsg"), () => approveOnHyperliquid($("#planMsg")), "Approved on Hyperliquid."));
  }
}

const WAD = 10n ** 18n;
const toWad = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
const planArg = () => ({ maxLoss: toWad(st.maxLoss), startLev: toWad(st.startLev), cap: toWad(st.cap), band: toWad(0.2), lock: st.lock });
$("#open").addEventListener("click", (e) => {
  if (mode === "plan") {
    act(e.target, $("#planMsg"), () => send("reset", [planArg()]), "The plan restarted from today's balance.").then(() => { changing = false; $("#changeSlot").hidden = true; $("#changeBtn").setAttribute("aria-expanded", "false"); });
  } else {
    act(e.target, $("#openMsg"), () => send("open", [net.assets[st.coin], st.dir, planArg()]), "The plan is open.");
  }
});
$("#close").addEventListener("click", (e) => act(e.target, $("#planMsg"), () => send("close", [false]), "The plan is stopped. The position stays as it is."));
$("#flatten").addEventListener("click", (e) => act(e.target, $("#planMsg"), () => send("close", [true]), "The plan is stopped and the position is being sold."));

async function showPlan(pos) {
  if (mode !== "plan") { mode = "plan"; placeForm($("#changeSlot"), true); }
  $("#openCard").hidden = true;
  $("#planCard").hidden = false;
  $("#feedCard").hidden = false;
  const coin = Object.keys(net.assets).find((c) => net.assets[c] === pos.asset) || `asset ${pos.asset}`;
  const view = await pub.readContract({ address: net.venue, abi: venueAbi, functionName: "accountView", args: [account, pos.asset] });
  const E = num(view.equity), q = num(view.size), P = num(view.markPx), F = num(pos.floor), top = num(pos.top);
  const plan = { maxLoss: num(pos.plan.maxLoss), startLev: num(pos.plan.startLev), cap: num(pos.plan.cap), band: num(pos.plan.band), lock: pos.plan.lock };
  const cush = Math.max(0, E - F), lev = E > 0 ? (Math.abs(q) * P) / E : 0, side = pos.dir > 0 ? "long" : "short";
  planNow = { coin, dir: pos.dir, maxLoss: plan.maxLoss, startLev: plan.startLev, cap: plan.cap, lock: plan.lock };
  lastEquity = E;
  openGate = true;
  if (hl) await Promise.all([permWarn(), changing ? loadMarket() : null]);
  if (changing) planNote(); else updateOpen();
  $("#title").textContent = `${coin} ${side}, never below ${money(F)}`;
  $("#sub").textContent = `Started at ${lv(plan.startLev)}, allowed up to ${lv(plan.cap)} after gains${plan.lock ? ", with gains locked in" : ""}. Skyfloor acts as soon as the market moves.`;
  const figs = [["Account value", money(E), ""], ["Floor", money(F), plan.lock ? "rises with highs" : "fixed"], ["Cushion", money(cush), E > 0 ? pc(cush / E) + " of the account" : ""], ["Leverage", lv(lev), "cap " + lv(plan.cap)]];
  $("#figs").innerHTML = figs.map(([a, b, c]) => `<div><dt>${esc(a)}</dt><dd>${esc(b)}<small>${esc(c)}</small></dd></div>`).join("");
  const scale = Math.max(E, F) * 1.05 || 1;
  $("#alt .fl").style.width = (F / scale) * 100 + "%";
  $("#alt .cu").style.width = (cush / scale) * 100 + "%";
  $("#alt").setAttribute("aria-label", `Account ${money(E)}: floor ${money(F)} and cushion ${money(cush)}`);
  $("#altNote").textContent = q === 0 ? "No position: the plan is out of the market." : `${money(cush)} of cushion above the ${money(F)} floor.`;
  const t = q === 0 ? { down: null, up: null } : S.triggersAt(E, F, top, q, P, plan, pos.dir, 10);
  const longPos = q > 0;
  $("#downLabel").textContent = q === 0 ? "Nothing to trim" : `${longPos ? "Trims" : "Adds"} if ${coin} falls to`;
  $("#down").textContent = t.down ? `${px(t.down)} (${pct(t.down / P - 1)})` : "";
  $("#upLabel").textContent = q === 0 ? "" : `${longPos ? (plan.lock ? "Raises the floor or adds" : "Adds") : "Trims"} if it rises to`;
  $("#up").textContent = t.up ? `${px(t.up)} (${pct(t.up / P - 1)})` : "";
  $("#posLabel").textContent = q === 0 ? "Position" : `${q > 0 ? "Long" : "Short"} ${coin}`;
  $("#pos").textContent = q === 0 ? "none" : `${qty(q)} at ${px(P)}, ${money(Math.abs(q) * P)}`;
  $("#status").textContent = pos.pending !== 0n ? "An order is on its way" : "Watching the market";
  $("#planTitle").textContent = `Your ${coin} plan`;
  if (/^[A-Za-z0-9_]{5,32}$/.test(net.alertsBot || "")) {
    $("#alertsRow").hidden = false;
    $("#alertsLink").href = `https://t.me/${net.alertsBot}?start=${account}`;
  }
  feedCoin = coin;
  await feed(coin);
}

// Activity, from the contract's events
const times = new Map();
async function feed(coin) {
  const events = await pub.getContractEvents({ address: net.skyfloor, abi: skyAbi, args: { account }, fromBlock: BigInt(net.fromBlock || 0) });
  const recent = events.slice(-60).reverse();
  await Promise.all([...new Set(recent.map((e) => e.blockNumber))].filter((b) => !times.has(b)).map(async (b) => times.set(b, Number((await pub.getBlock({ blockNumber: b })).timestamp))));
  // close(true) sends its sell without a Rebalanced event: a settled order with no Rebalanced before it
  // is that sell, after which nobody tries again.
  const ruled = new Set(events.filter((e) => e.eventName === "Rebalanced").map((e) => String(e.args.cloid)));
  $("#feed").innerHTML = recent.map((e) => {
    const a = e.args, when = new Date((times.get(e.blockNumber) || 0) * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    let k = "", head = "", text = "";
    if (e.eventName === "Opened") { k = "open"; head = "Plan opened"; text = `floor ${money(num(a.floor))} on ${money(num(a.equity))}.`; }
    else if (e.eventName === "Rebalanced") {
      const target = num(a.target), expo = num(a.exposure);
      k = target === 0 ? "land" : target < expo ? "trim" : "add";
      head = target === 0 ? "Landed on the floor" : target < expo ? "Trimming" : expo === 0 ? "Opening" : "Adding";
      text = `${a.isBuy ? "buying" : "selling"} ${qty(num(a.size))} ${coin}, toward a ${money(target)} position.`;
    } else if (e.eventName === "OrderSettled") {
      const stopSell = !ruled.has(String(a.cloid));
      k = a.ok ? "fill" : "miss";
      head = a.ok ? (stopSell ? "Position sold" : "Filled") : stopSell ? "The sell missed its limit" : "Order missed its limit";
      text = a.ok ? `${num(a.filled) >= 0 ? "bought" : "sold"} ${qty(num(a.filled))} ${coin}.`
        : stopSell ? "the position is still open, and the plan is stopped. Close it on Hyperliquid." : "Skyfloor will try again on the next reading.";
    } else if (e.eventName === "FloorRaised") { k = "floor"; head = "Floor raised"; text = `to ${money(num(a.floor))}.`; }
    else if (e.eventName === "Closed") { k = "close"; head = "Plan stopped"; text = a.flatten ? "a sell for the whole position is on its way." : "The position stays."; }
    else if (e.eventName === "Reset") { k = "floor"; head = "Plan restarted"; text = `floor ${money(num(a.floor))} on ${money(num(a.equity))}.`; }
    return `<li class="k-${k}"><time>${esc(when)}</time><span><b>${esc(head)}</b>: ${esc(text)}</span></li>`;
  }).join("") || `<li><span>Nothing yet.</span></li>`;
}

// Start
try {
  const res = await fetch("deployments.json");
  const dep = res.ok ? await res.json() : { networks: [] };
  const list = Array.isArray(dep.networks) ? dep.networks : [];
  net = list.find((n) => "#" + n.id === location.hash) || list[0];
} catch (e) { net = null; }
if (!net) {
  $("#net").textContent = "Not deployed yet";
  $("#title").textContent = "Skyfloor isn't live yet";
  $("#sub").textContent = "The app opens when Elysium's HyperCore upgrade ships and the contract is deployed. Until then, watch a plan run on replayed prices in the demo.";
  $("#connect").disabled = true;
  $("#connectCard").querySelector("p").innerHTML = `Meanwhile, <a href="app.html">watch the demo</a> or <a href="./">try the simulator</a>.`;
} else {
  V = await import("./vendor/viem.js");
  abis();
  chain = V.defineChain({ id: net.chainId, name: net.name, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [net.rpc] } } });
  pub = V.createPublicClient({ chain, transport: V.http(net.rpc), pollingInterval: 500 });
  $("#net").textContent = net.testVenue ? "Demo on " + net.name : net.name;
  limit = await pub.readContract({ address: net.skyfloor, abi: skyAbi, functionName: "maxExposure" }).then(num, () => 0);
  $("#title").textContent = "Leverage with a floor";
  $("#where").innerHTML = `Skyfloor contract on ${esc(net.name)}: <span class="addr">${esc(net.skyfloor)}</span>`;
  if (net.testVenue) {
    // the demo: the real contract and rule, on test money that follows Hyperliquid's prices
    const rate = await pub.readContract({ address: net.venue, abi: V.parseAbi(["function feeRate() view returns (uint256)"]), functionName: "feeRate" }).then(num, () => 0);
    const fees = rate > 0 ? ` Each trade pays ${+(rate * 100).toFixed(3)}% in fees, as it would for real${Math.abs(rate - 0.0007) < 1e-9 ? ": Hyperliquid's 0.045% and Skyfloor's 0.025%" : ""}.` : "";
    $("#connectCard").querySelector("p").textContent = "This is the demo: Skyfloor's real contract and rule, trading test money at Hyperliquid's live prices. Connect any wallet; you'll get test dollars to try a plan with." + fees;
  }
  const h = net.venueKind === "elysium" && net.hyperliquid;
  if (h && /^https:\/\//.test(h.api) && ["Mainnet", "Testnet"].includes(h.chain))
    hl = { api: h.api.replace(/\/$/, ""), chain: h.chain, app: (h.app || (h.chain === "Mainnet" ? "https://app.hyperliquid.xyz" : "https://app.hyperliquid-testnet.xyz")).replace(/\/$/, "") };
  paintForm();
}
