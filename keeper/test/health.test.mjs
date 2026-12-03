import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";
import { health, rpcUrls } from "../src/health.js";

const now = Date.parse("2026-12-03T08:00:00Z");
const fine = { lastRound: "2026-12-03T07:59:59Z", errorStreak: 0, lastError: null, balance: parseEther("1") };
const opts = { now, minBalance: parseEther("0.05") };

test("healthy while rounds keep finishing and there is gas", () => {
  assert.deepEqual(health(fine, opts), { ok: true, problems: [] });
});

test("unhealthy when rounds stop, keep failing, or the gas runs low", () => {
  assert.deepEqual(health({ ...fine, lastRound: "2026-12-03T07:59:00Z" }, opts).problems, ["no round finished for 60 s"]);
  assert.deepEqual(health({ ...fine, lastRound: null }, opts).problems, ["no round finished yet"]);
  assert.deepEqual(health({ ...fine, errorStreak: 25, lastError: "fetch failed" }, opts).problems, ["25 rounds failed in a row, last: fetch failed"]);
  assert.deepEqual(health({ ...fine, balance: parseEther("0.01") }, opts).problems, ["gas balance 0.01 HYPE, below 0.05"]);
  assert.deepEqual(health({ ...fine, balance: null }, opts).problems, ["gas balance not read yet"]);
  const all = health({ lastRound: null, errorStreak: 30, lastError: "x", balance: 0n }, opts);
  assert.equal(all.ok, false);
  assert.equal(all.problems.length, 3);
});

test("RPC endpoints come comma-separated", () => {
  assert.deepEqual(rpcUrls("https://a.example, https://b.example,,"), ["https://a.example", "https://b.example"]);
  assert.deepEqual(rpcUrls("https://a.example"), ["https://a.example"]);
  assert.deepEqual(rpcUrls(undefined), []);
});
