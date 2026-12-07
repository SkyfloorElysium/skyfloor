// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IElysiumLane, IElysiumLaneCallback} from "./IElysiumLane.sol";

/// @notice What a link reports results to.
interface ILinkOwner {
    function onLinkResult(address account, uint64 nonce, bool ok, int64 filledSz) external;
}

/// @title ElysiumLink
/// @notice One user's connection to Elysium's trading lane: it binds that user's HyperCore account, sends
///         the venue's orders for it as intents, and passes each result back to the venue. The venue
///         deploys one per user, so the design holds whether the lane lets a contract bind one account or
///         many. The user can switch the registrar that signs their intents; nothing else about the link
///         can change.
contract ElysiumLink is IElysiumLaneCallback {
    IElysiumLane public immutable lane;
    address public immutable venue;
    address public immutable account;

    event Rebound(address registrar);

    error NotVenue();
    error NotLane();
    error NotAccount();

    constructor(IElysiumLane lane_, address account_, address registrar) {
        lane = lane_;
        venue = msg.sender;
        account = account_;
        lane_.bind(account_, registrar);
    }

    /// @notice Sends a CoreWriter action for this account through the lane, with `builder`'s code on it
    ///         unless that is zero; returns the intent's nonce.
    function send(bytes calldata action, address builder, uint16 builderFee) external returns (uint64) {
        if (msg.sender != venue) revert NotVenue();
        return builder == address(0) ? lane.sendIntent(action) : lane.sendIntentWithBuilder(action, builder, builderFee);
    }

    /// @inheritdoc IElysiumLaneCallback
    function onIntentResult(uint64 nonce, bool ok, int64 filledSz) external {
        if (msg.sender != address(lane)) revert NotLane();
        ILinkOwner(venue).onLinkResult(account, nonce, ok, filledSz);
    }

    /// @notice Adds HYPE to this link's escrow on the lane, which pays for order results. Anyone may top it
    ///         up; without it, results don't come back and Skyfloor falls back on its timeout.
    function fundResults() external payable {
        lane.depositEscrow{value: msg.value}(address(this));
    }

    /// @notice Switches the registrar that signs this account's intents. Only the account's owner.
    function rebind(address registrar) external {
        if (msg.sender != account) revert NotAccount();
        lane.bind(account, registrar);
        emit Rebound(registrar);
    }

    /// @notice Whether the lane still has this link bound to its account.
    function bound() external view returns (bool) {
        return lane.boundAccount(address(this)) == account;
    }
}
