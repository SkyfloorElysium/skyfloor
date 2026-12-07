// The Skyfloor keeper. It learns which accounts have open plans from the contract's events, asks
// `check` about each one, and calls `rebalance` for those that are due. Anyone can run a keeper:
// the contract decides what a call may do, so a keeper can only make Skyfloor act on time.
//
// Orders that keep failing (no approval on Hyperliquid, a leverage setting too low for the plan, a lane
// that stopped answering) would otherwise be sent again on every fresh reading, each one costing the
// keeper gas and the account a result from its escrow. So the keeper backs off an account whose orders
// fail in a row: refused, or never answered before the next one went out. Orders that cut
// risk keep going for longer, since in a fast market a trim can miss its limit and the next one must not
// wait. With Hyperliquid's API configured, an account whose orders fail and whose approval there has
// ended, or whose approval of Skyfloor's fee is missing, is left alone until its owner approves again.
import { skyfloorAbi, venueAbi } from "./abi.js";
import { approvalUntil, builderFeeOf } from "./hl.js";

export const BACKOFF = {
  addAfter: 2, // failed orders in a row before orders that add risk wait
  addBase: 30_000, // first wait for those, doubling with each further failure
  trimAfter: 5, // the same for orders that cut risk
  trimBase: 5_000,
  max: 30 * 60_000,
  revertBase: 1_000, // calls that revert before sending: 1 s, doubling, capped low for trims
  revertMaxTrim: 4_000,
  revertMaxAdd: 60_000,
};

export const CHECK_BATCH = 100; // accounts per checkMany call: one read per hundred plans, not one per plan

export function createKeeper({
  publicClient,
  walletClient,
  address,
  fromBlock = 0n,
  logRange = 10_000n, // blocks per event query
  txTimeoutMs = 10_000, // stop waiting for a rebalance that never confirms
  tip, // priority fee (wei) for ordinary rebalances; unset lets the client choose
  protectTip, // priority fee (wei) for rebalances that cut risk; Elysium orders blocks by priority fee
  hyperliquid, // optional { api, registrar?, builder?, fetch? }: check approvals of accounts whose orders fail;
  // builder is { address, fee } or false for none, read from the venue when not given
  backoff = {},
  batch = CHECK_BATCH,
  now = Date.now,
  log = () => {},
}) {
  const B = { ...BACKOFF, ...backoff };
  const accounts = new Set();
  const inFlight = new Map(); // account -> { hash, since }
  const streaks = new Map(); // account -> { fails, failedAt, reverts, revertedAt }
  const approvals = new Map(); // account -> { until, fee, checkedAt }; until 0 when there is no approval
  let waiting = new Set(); // accounts held back in the last round
  const unreadable = new Set(); // accounts whose last check failed, so a failure is logged once
  let registrar = hyperliquid?.registrar ?? null;
  let builder = hyperliquid?.builder ?? null; // { address, fee } of Skyfloor's builder code, or false for none
  const approvedNow = (c) => c.until > now() && (!builder || c.fee >= builder.fee);
  let next = BigInt(fromBlock);
  let caughtUp = false;

  const streak = (account) => {
    if (!streaks.has(account)) streaks.set(account, { fails: 0, failedAt: 0, reverts: 0, revertedAt: 0, awaiting: null });
    return streaks.get(account);
  };
  const failed = (s) => {
    s.fails++;
    s.failedAt = caughtUp ? now() : 0;
  };

  // Catch up on the contract's events up to the latest block: which plans are open, and how their
  // orders came back. Failures found while catching up count toward a streak but start no wait.
  async function sync() {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    while (next <= head) {
      const to = next + logRange - 1n < head ? next + logRange - 1n : head;
      const events = await publicClient.getContractEvents({ address, abi: skyfloorAbi, fromBlock: next, toBlock: to });
      for (const e of events) {
        const account = e.args.account;
        if (e.eventName === "Opened") { accounts.add(account); streaks.delete(account); }
        if (e.eventName === "Closed") { accounts.delete(account); streaks.delete(account); }
        if (e.eventName === "Rebalanced") {
          // a new order while the last one is still unanswered: that one timed out
          const s = streak(account);
          if (s.awaiting !== null) failed(s);
          s.awaiting = e.args.cloid;
        }
        if (e.eventName === "OrderSettled") {
          // a fill always clears the streak, even a late one; a late refusal was already counted
          const s = streak(account);
          const awaited = s.awaiting === e.args.cloid;
          if (awaited) s.awaiting = null;
          if (e.args.ok) s.fails = 0;
          else if (awaited) failed(s);
        }
      }
      next = to + 1n;
    }
    caughtUp = true;
  }

  // Forget rebalance transactions that confirmed or took too long.
  async function settle() {
    for (const [account, tx] of inFlight) {
      const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash }).catch(() => null);
      if (receipt && receipt.status !== "success") log("rebalance reverted", { account, hash: tx.hash });
      if (receipt || Date.now() - tx.since > txTimeoutMs) inFlight.delete(account);
    }
  }

  // How long `account` must still wait before a rebalance in this direction, in ms.
  function waitLeft(account, cutsRisk) {
    const s = streaks.get(account);
    if (!s) return 0;
    const after = cutsRisk ? B.trimAfter : B.addAfter;
    const failWait = s.fails >= after ? Math.min((cutsRisk ? B.trimBase : B.addBase) * 2 ** (s.fails - after), B.max) : 0;
    const revertWait = s.reverts > 0 ? Math.min(B.revertBase * 2 ** (s.reverts - 1), cutsRisk ? B.revertMaxTrim : B.revertMaxAdd) : 0;
    return Math.max(s.failedAt + failWait, s.revertedAt + revertWait) - now();
  }

  // Whether Hyperliquid still lists the account's approval for the registrar. Asked only about accounts
  // whose orders have failed, so a wrong answer can't stop one that trades; any doubt counts as yes.
  async function approved(account) {
    if (!hyperliquid?.api || registrar === false) return true;
    try {
      if (!registrar) {
        const venue = await publicClient.readContract({ address, abi: skyfloorAbi, functionName: "venue" });
        registrar = await publicClient.readContract({ address: venue, abi: venueAbi, functionName: "registrar" });
      }
    } catch {
      registrar = false;
      log("approval checks off: the venue names no registrar", {});
      return true;
    }
    if (builder === null) {
      try {
        const venue = await publicClient.readContract({ address, abi: skyfloorAbi, functionName: "venue" });
        const [b, fee] = await Promise.all(["builder", "builderFee"].map((functionName) => publicClient.readContract({ address: venue, abi: venueAbi, functionName })));
        builder = Number(fee) > 0 ? { address: b, fee: Number(fee) } : false;
      } catch {
        builder = false; // a venue without a builder code
      }
    }
    const c = approvals.get(account);
    if (c && now() - c.checkedAt < (approvedNow(c) ? 5 * 60_000 : 60_000)) return approvedNow(c);
    try {
      const [until, fee] = await Promise.all([
        approvalUntil(hyperliquid.api, account, registrar, hyperliquid.fetch),
        builder ? builderFeeOf(hyperliquid.api, account, builder.address, hyperliquid.fetch) : 0,
      ]);
      const next = { until, fee, checkedAt: now() };
      const ok = approvedNow(next);
      if (!c || approvedNow(c) !== ok)
        log(ok ? "approval found" : "no approval on Hyperliquid, waiting for the owner", { account, validUntil: until || null, ...(builder && { feeApproved: fee, feeNeeded: builder.fee }) });
      approvals.set(account, next);
      return ok;
    } catch (e) {
      log("approval check failed", { account, error: e.message });
      return true;
    }
  }

  // One round: returns the rebalance transactions it sent.
  async function tick() {
    await sync();
    await settle();
    const list = [...accounts].filter((a) => !inFlight.has(a));
    const batches = [];
    for (let i = 0; i < list.length; i += batch) batches.push(list.slice(i, i + batch));
    // A failed call fails the round (the RPC is down); an account whose own reading fails is skipped.
    const answers = (await Promise.all(batches.map((b) => publicClient.readContract({ address, abi: skyfloorAbi, functionName: "checkMany", args: [b] })))).flat();
    const checks = answers.map((c, i) => {
      const account = list[i];
      if (!c.ok) {
        if (!unreadable.has(account)) log("check failed", { account });
        unreadable.add(account);
        return null;
      }
      if (unreadable.delete(account)) log("check works again", { account });
      return [c.due, c.floor, c.exposure, c.target];
    });
    const sent = [];
    const held = new Set();
    for (let i = 0; i < list.length; i++) {
      if (!checks[i] || !checks[i][0]) continue;
      const account = list[i];
      const [, , exposure, target] = checks[i];
      const cutsRisk = target < (exposure < 0n ? -exposure : exposure);
      const s = streak(account);
      const left = waitLeft(account, cutsRisk);
      if (left > 0 || (s.fails > 0 && !(await approved(account)))) {
        if (!waiting.has(account)) log("holding back", { account, cutsRisk, failedInARow: s.fails, revertsInARow: s.reverts, waitMs: Math.max(0, left) });
        held.add(account);
        continue;
      }
      const fee = cutsRisk ? protectTip ?? tip : tip;
      try {
        const hash = await walletClient.writeContract({
          address,
          abi: skyfloorAbi,
          functionName: "rebalance",
          args: [account],
          ...(fee === undefined ? {} : { maxPriorityFeePerGas: fee }),
        });
        s.reverts = 0;
        inFlight.set(account, { hash, since: Date.now() });
        sent.push({ account, hash, cutsRisk });
        log("rebalance sent", { account, hash, cutsRisk });
      } catch (e) {
        s.reverts++;
        s.revertedAt = now();
        if (s.reverts === 1) log("rebalance skipped", { account, error: e.shortMessage || e.message });
      }
    }
    waiting = held;
    return sent;
  }

  const status = () => ({
    plans: accounts.size,
    inFlight: inFlight.size,
    waiting: [...waiting],
    unapproved: [...approvals].filter(([, c]) => !approvedNow(c)).map(([a]) => a),
  });

  return { tick, sync, status, accounts, inFlight, streaks };
}
