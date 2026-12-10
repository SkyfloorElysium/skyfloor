// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CoreRead} from "../src/elysium/CoreRead.sol";

/// @notice Runs the venue's own reading code, CoreRead, against a chain's HyperCore read precompiles.
///         tools/elysium-check.mjs puts this contract's code on the chain inside an eth_call (a state
///         override) and calls read(), so nothing is deployed and no gas is spent.
contract CoreReadProbe {
    function read(address core, address user, uint32 perp)
        external
        view
        returns (
            CoreRead.Position memory position,
            CoreRead.AccountMarginSummary memory summary,
            uint64 markPx,
            CoreRead.PerpAssetInfo memory info
        )
    {
        position = CoreRead.position(core, user, perp);
        summary = CoreRead.accountMarginSummary(core, 0, user);
        markPx = CoreRead.markPx(core, perp);
        info = CoreRead.perpAssetInfo(core, perp);
    }
}
