// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Encodes HyperCore actions the way Hyperliquid's CoreWriter reads them: one version byte
///         (1), a three-byte big-endian action id, then the raw ABI encoding of the action's fields.
library CoreActions {
    uint8 internal constant VERSION = 1;
    uint24 internal constant LIMIT_ORDER = 1;
    uint8 internal constant TIF_ALO = 1;
    uint8 internal constant TIF_GTC = 2;
    uint8 internal constant TIF_IOC = 3;

    /// @param limitPx price x 10^8
    /// @param sz size x 10^8
    /// @param cloid client order id, 0 for none
    function limitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint8 tif, uint128 cloid)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(VERSION, LIMIT_ORDER, abi.encode(asset, isBuy, limitPx, sz, reduceOnly, tif, cloid));
    }
}
