import { parseAbi } from "viem";

// The part of the Skyfloor contract the keeper uses. test/keeper.test.mjs checks it against the build.
export const skyfloorAbi = parseAbi([
  "function check(address account) view returns (bool due, uint256 floor, int256 exposure, uint256 target)",
  "function rebalance(address account) returns (bool traded)",
  "function venue() view returns (address)",
  "event Opened(address indexed account, uint32 asset, int8 dir, (uint64 maxLoss, uint64 startLev, uint64 cap, uint64 band, bool lock) plan, uint256 equity, uint256 floor)",
  "event Closed(address indexed account, bool flatten)",
  "event OrderSettled(address indexed account, uint128 indexed cloid, bool ok, int256 filled)",
  "error OrderPending()",
  "error ReadingBeforeLastOrder()",
  "error NotOpen()",
  "error StaleReading()",
  "error NoPrice()",
]);

// The Elysium venue's registrar: the agent each account approves on Hyperliquid.
export const venueAbi = parseAbi(["function registrar() view returns (address)"]);
