import { formatEther } from "viem";

// Whether the keeper can still protect plans, judged from what its loop records. GET /health answers
// 503 when it can't, so a monitor outside the server can wake someone up: a keeper that stopped, or ran
// out of gas, leaves every plan unprotected without anything else noticing.
export function health(state, { now = Date.now(), maxRoundAgeMs = 30_000, maxErrorStreak = 25, minBalance = 0n } = {}) {
  const problems = [];
  const age = state.lastRound ? now - Date.parse(state.lastRound) : Infinity;
  if (age > maxRoundAgeMs) problems.push(state.lastRound ? `no round finished for ${Math.round(age / 1000)} s` : "no round finished yet");
  if (state.errorStreak >= maxErrorStreak) problems.push(`${state.errorStreak} rounds failed in a row, last: ${state.lastError}`);
  if (state.balance === null || state.balance === undefined) problems.push("gas balance not read yet");
  else if (state.balance < minBalance) problems.push(`gas balance ${formatEther(state.balance)} HYPE, below ${formatEther(minBalance)}`);
  return { ok: problems.length === 0, problems };
}

// Several RPC endpoints, comma-separated, so one going down doesn't stop the keeper.
export const rpcUrls = (value) => String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
