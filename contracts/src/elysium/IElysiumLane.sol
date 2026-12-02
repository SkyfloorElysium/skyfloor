// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

// ASSUMED INTERFACES. Kinetiq has described Elysium's HyperCore lane but not published its calls:
// a dapp's contract is bound to a user's HyperCore account on the ElysiumCoreWriter predeploy, a
// registrar signs for that account as a trade-only agent, the contract emits order intents, and it
// can opt in to results, paid from a HYPE escrow and deduplicated by intent nonce. Market data comes
// stamped with the HyperCore block it was read from. Everything Skyfloor assumes about those calls
// is in this file, so this is the one file to change once the real ones are out.

/// ASSUMED: the order side of the lane.
interface IElysiumLane {
    /// Whether `user`'s HyperCore account is bound to `app`, so `app` may send intents for it.
    function isBound(address app, address user) external view returns (bool);

    /// Emits an order intent for `user`'s account, encoded as a CoreWriter action; returns its nonce.
    function sendIntent(address user, bytes calldata action) external returns (uint64 nonce);

    /// Adds HYPE to `app`'s escrow, which pays for result callbacks.
    function depositEscrow(address app) external payable;
}

/// ASSUMED: how the lane reports an intent's outcome to the app that sent it.
interface IElysiumLaneCallback {
    /// @param ok whether HyperCore accepted the order
    /// @param filledSz signed size that filled, in HyperCore's units (size x 10^szDecimals)
    function onIntentResult(uint64 nonce, bool ok, int64 filledSz) external;
}

/// ASSUMED: the stamp on Elysium's HyperCore data.
interface IElysiumData {
    /// Height and time (unix milliseconds) of the HyperCore block that reads in this Elysium block see.
    function coreBlock() external view returns (uint64 height, uint64 timeMs);
}
