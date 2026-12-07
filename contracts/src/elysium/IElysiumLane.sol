// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

// ASSUMED INTERFACES. Kinetiq has described Elysium's HyperCore lane but not published its calls. From its
// docs: a dapp's contract binds its HyperCore trading account on the ElysiumCoreWriter predeploy and names
// a registrar (Kinetiq's managed signing service, or the user's own agent); the HyperCore account approves
// that agent, which can place and cancel orders but not withdraw; the contract emits order intents through
// the predeploy; results come back to the contract that sent the intent, if it opted in and prefunded a
// HYPE escrow, and should be deduplicated by intent nonce; switching providers is a rebind. Market data
// comes stamped with the HyperCore block it was read from.
//
// The docs don't say whether one contract can bind more than one account, so Skyfloor gives every user a
// contract of their own (ElysiumLink) that binds only their account. That works either way.
//
// Everything Skyfloor assumes about these calls is in this file: it is the one file to change once the
// real ones are out.

/// ASSUMED: the order side of the lane, the ElysiumCoreWriter predeploy.
interface IElysiumLane {
    /// Binds HyperCore account `account` to the calling contract, with `registrar` signing its intents.
    /// Binding again replaces the registrar.
    function bind(address account, address registrar) external;

    /// The HyperCore account bound to `app`, or zero.
    function boundAccount(address app) external view returns (address);

    /// Emits an order intent for the caller's bound account, encoded as a CoreWriter action; returns its nonce.
    function sendIntent(bytes calldata action) external returns (uint64 nonce);

    /// Like sendIntent, with a Hyperliquid builder code on the order: `builder` collects `fee`, in tenths of
    /// a basis point of each fill, as long as the account has approved at least that much for it
    /// (ApproveBuilderFee, which the account signs on Hyperliquid itself). HyperEVM's CoreWriter limit
    /// order has no such field, so this is the guess least sure of all: a question for Kinetiq.
    function sendIntentWithBuilder(bytes calldata action, address builder, uint16 fee) external returns (uint64 nonce);

    /// Adds HYPE to `app`'s escrow, which pays for result callbacks.
    function depositEscrow(address app) external payable;
}

/// ASSUMED: how the lane reports an intent's outcome to the contract that sent it.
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
