// The Skyfloor keeper. It learns which accounts have open plans from the contract's events, asks
// `check` about each one, and calls `rebalance` for those that are due. Anyone can run a keeper:
// the contract decides what a call may do, so a keeper can only make Skyfloor act on time.
import { skyfloorAbi } from "./abi.js";

export function createKeeper({
  publicClient,
  walletClient,
  address,
  fromBlock = 0n,
  logRange = 10_000n, // blocks per event query
  txTimeoutMs = 10_000, // stop waiting for a rebalance that never confirms
  tip, // priority fee (wei) for ordinary rebalances; unset lets the client choose
  protectTip, // priority fee (wei) for rebalances that cut risk; Elysium orders blocks by priority fee
  log = () => {},
}) {
  const accounts = new Set();
  const inFlight = new Map(); // account -> { hash, since }
  let next = BigInt(fromBlock);

  // Catch up on Opened and Closed events up to the latest block.
  async function sync() {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    while (next <= head) {
      const to = next + logRange - 1n < head ? next + logRange - 1n : head;
      const events = await publicClient.getContractEvents({ address, abi: skyfloorAbi, fromBlock: next, toBlock: to });
      for (const e of events) {
        if (e.eventName === "Opened") accounts.add(e.args.account);
        if (e.eventName === "Closed") accounts.delete(e.args.account);
      }
      next = to + 1n;
    }
  }

  // Forget rebalance transactions that confirmed or took too long.
  async function settle() {
    for (const [account, tx] of inFlight) {
      const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash }).catch(() => null);
      if (receipt && receipt.status !== "success") log("rebalance reverted", { account, hash: tx.hash });
      if (receipt || Date.now() - tx.since > txTimeoutMs) inFlight.delete(account);
    }
  }

  // One round: returns the rebalance transactions it sent.
  async function tick() {
    await sync();
    await settle();
    const list = [...accounts].filter((a) => !inFlight.has(a));
    const checks = await Promise.all(
      list.map((account) =>
        publicClient
          .readContract({ address, abi: skyfloorAbi, functionName: "check", args: [account] })
          .catch((e) => {
            log("check failed", { account, error: e.shortMessage || e.message });
            return null;
          }),
      ),
    );
    const sent = [];
    for (let i = 0; i < list.length; i++) {
      if (!checks[i] || !checks[i][0]) continue;
      const account = list[i];
      const [, , exposure, target] = checks[i];
      const cutsRisk = target < (exposure < 0n ? -exposure : exposure);
      const fee = cutsRisk ? protectTip ?? tip : tip;
      try {
        const hash = await walletClient.writeContract({
          address,
          abi: skyfloorAbi,
          functionName: "rebalance",
          args: [account],
          ...(fee === undefined ? {} : { maxPriorityFeePerGas: fee }),
        });
        inFlight.set(account, { hash, since: Date.now() });
        sent.push({ account, hash, cutsRisk });
        log("rebalance sent", { account, hash, cutsRisk });
      } catch (e) {
        log("rebalance skipped", { account, error: e.shortMessage || e.message });
      }
    }
    return sent;
  }

  return { tick, sync, accounts, inFlight };
}
