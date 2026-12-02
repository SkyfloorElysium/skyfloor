// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Reads HyperCore state through Hyperliquid's read precompiles, which take raw ABI-encoded
///         arguments (no selector) and return ABI-encoded results. Offsets from `base` and the result
///         layouts follow HyperEVM, where base is 0x...0800 (checked against hyperliquid-dev's
///         hyper-evm-lib). Elysium's market-data precompile is said to be a modified L1Read; if its
///         addresses or layouts differ, only this file changes.
/// @dev A bad argument makes a precompile burn all the gas it is given, so every call is capped.
library CoreRead {
    uint256 internal constant GAS = 100_000;

    struct Position {
        int64 szi; // size x 10^szDecimals, signed
        uint64 entryNtl;
        int64 isolatedRawUsd;
        uint32 leverage;
        bool isIsolated;
    }

    struct AccountMarginSummary {
        int64 accountValue; // USD x 10^6
        uint64 marginUsed;
        uint64 ntlPos;
        int64 rawUsd;
    }

    struct PerpAssetInfo {
        string coin;
        uint32 marginTableId;
        uint8 szDecimals;
        uint8 maxLeverage;
        bool onlyIsolated;
    }

    error ReadFailed(address precompile);

    function _call(address at, bytes memory args) private view returns (bytes memory out) {
        bool ok;
        (ok, out) = at.staticcall{gas: GAS}(args);
        if (!ok) revert ReadFailed(at);
    }

    /// The account's position in `perp` (the newer precompile at base + 0x13, which takes a uint32 index).
    function position(address base, address user, uint32 perp) internal view returns (Position memory) {
        return abi.decode(_call(address(uint160(base) + 0x13), abi.encode(user, perp)), (Position));
    }

    /// Mark price; human price = markPx / 10^(6 - szDecimals).
    function markPx(address base, uint32 perp) internal view returns (uint64) {
        return abi.decode(_call(address(uint160(base) + 0x06), abi.encode(perp)), (uint64));
    }

    function perpAssetInfo(address base, uint32 perp) internal view returns (PerpAssetInfo memory) {
        return abi.decode(_call(address(uint160(base) + 0x0a), abi.encode(perp)), (PerpAssetInfo));
    }

    function accountMarginSummary(address base, uint32 perpDex, address user)
        internal
        view
        returns (AccountMarginSummary memory)
    {
        return abi.decode(_call(address(uint160(base) + 0x0f), abi.encode(perpDex, user)), (AccountMarginSummary));
    }
}
