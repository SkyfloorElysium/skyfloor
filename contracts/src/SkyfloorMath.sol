// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice The Skyfloor rule. It mirrors `decide` in site/sim.js, so the simulator and the contract
///         make the same call on the same numbers. All values use 18 decimals.
library SkyfloorMath {
    uint256 internal constant WAD = 1e18;
    /// Lock in gains lifts the floor each time the account sets a high at least 1% above the last one.
    uint256 internal constant LOCK_STEP = 0.01e18;

    struct Plan {
        uint64 maxLoss; // share of the starting balance the plan may lose, e.g. 0.25e18
        uint64 startLev; // leverage at the start, e.g. 2e18; the multiplier is startLev / maxLoss
        uint64 cap; // most leverage once gains have grown the cushion, e.g. 3e18
        uint64 band; // trade once exposure is this far from its target, relative, e.g. 0.2e18
        bool lock; // lift the floor with every new high
    }

    /// @param equity account value
    /// @param floor the plan's floor
    /// @param top the last high recorded for lock in gains
    /// @param exposure current position in dollars, positive in the plan's direction
    /// @param minOrder smallest order worth sending
    /// @param maxTarget largest position the deployment allows, in dollars; 0 for no limit
    /// @return newFloor floor after lifting it to a new high, if the plan locks gains
    /// @return newTop the recorded high after this reading
    /// @return target exposure the rule wants: multiplier x cushion, capped, or 0 below the minimum
    /// @return trade whether the position is far enough from the target to trade
    function decide(
        int256 equity,
        uint256 floor,
        uint256 top,
        int256 exposure,
        Plan memory p,
        uint256 minOrder,
        uint256 maxTarget
    ) internal pure returns (uint256 newFloor, uint256 newTop, uint256 target, bool trade)
    {
        newFloor = floor;
        newTop = top;
        // Every int-to-uint cast below sits behind a check of the sign it relies on.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (p.lock && equity > 0 && uint256(equity) * WAD >= top * (WAD + LOCK_STEP)) {
            // forge-lint: disable-next-line(unsafe-typecast)
            newTop = uint256(equity);
            uint256 lifted = newTop * (WAD - p.maxLoss) / WAD;
            if (lifted > newFloor) newFloor = lifted;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        if (equity > 0 && uint256(equity) > newFloor) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 e = uint256(equity);
            target = (e - newFloor) * p.startLev / p.maxLoss;
            uint256 capped = e * p.cap / WAD;
            if (capped < target) target = capped;
            if (maxTarget != 0 && target > maxTarget) target = maxTarget;
            if (target < minOrder) target = 0;
        }
        if (target == 0) return (newFloor, newTop, 0, exposure != 0);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 dev = exposure < 0 ? uint256(-exposure) + target : _diff(uint256(exposure), target);
        trade = dev * WAD > uint256(p.band) * target && dev >= minOrder;
    }

    function _diff(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : b - a;
    }
}
