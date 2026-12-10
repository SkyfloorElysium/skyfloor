import { parseAbi } from "viem";

// The part of the Skyfloor contract the keeper uses. test/keeper.test.mjs checks it against the build.
export const skyfloorAbi = parseAbi([
  "function check(address account) view returns (bool due, uint256 floor, int256 exposure, uint256 target)",
  "function checkMany(address[] accounts) view returns ((bool ok, bool due, uint256 floor, int256 exposure, uint256 target)[])",
  "function rebalance(address account) returns (bool traded)",
  "function venue() view returns (address)",
  "event Opened(address indexed account, uint32 asset, int8 dir, (uint64 maxLoss, uint64 startLev, uint64 cap, uint64 band, bool lock) plan, uint256 equity, uint256 floor)",
  "event Closed(address indexed account, bool flatten)",
  "event Rebalanced(address indexed account, uint128 indexed cloid, int256 equity, uint256 floor, int256 exposure, uint256 target, bool isBuy, uint256 size)",
  "event OrderSettled(address indexed account, uint128 indexed cloid, bool ok, int256 filled)",
  "error OrderPending()",
  "error ReadingBeforeLastOrder()",
  "error NotOpen()",
  "error StaleReading()",
  "error NoPrice()",
]);

// The Elysium venue's registrar, the agent each account approves on Hyperliquid, and Skyfloor's builder
// code, whose fee each account approves there too.
export const venueAbi = parseAbi([
  "function registrar() view returns (address)",
  "function builder() view returns (address)",
  "function builderFee() view returns (uint16)",
]);

// What the alerts read: every event a plan's owner may want to hear about, and the plan itself.
const plan = "(uint64 maxLoss, uint64 startLev, uint64 cap, uint64 band, bool lock)";
export const watchAbi = parseAbi([
  "function venue() view returns (address)",
  `function positionOf(address account) view returns ((${plan} plan, uint32 asset, int8 dir, bool active, uint64 pendingSince, uint64 validAfter, uint128 pending, uint256 floor, uint256 top))`,
  `event Opened(address indexed account, uint32 asset, int8 dir, ${plan} plan, uint256 equity, uint256 floor)`,
  "event Rebalanced(address indexed account, uint128 indexed cloid, int256 equity, uint256 floor, int256 exposure, uint256 target, bool isBuy, uint256 size)",
  "event FloorRaised(address indexed account, uint256 floor)",
  "event OrderSettled(address indexed account, uint128 indexed cloid, bool ok, int256 filled)",
  `event Reset(address indexed account, ${plan} plan, uint256 equity, uint256 floor)`,
  "event Closed(address indexed account, bool flatten)",
]);
export const watchVenueAbi = parseAbi([
  "function accountView(address account, uint32 asset) view returns ((int256 equity, int256 size, uint256 markPx, uint256 time))",
  "function isAgent(address account, address agent) view returns (bool)",
  "function registrar() view returns (address)",
  "function builder() view returns (address)",
  "function builderFee() view returns (uint16)",
]);
