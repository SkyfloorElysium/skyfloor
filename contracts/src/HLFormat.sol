// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Puts sizes and prices into the shapes Hyperliquid accepts for perp orders, so an adapter
///         never sends an order the exchange would reject for its tick or lot size.
/// @dev Hyperliquid's rules for perps: a size has at most `szDecimals` decimals (per asset); a price
///      has at most 5 significant figures and at most 6 - szDecimals decimals, and an integer price
///      is always allowed. Inputs and outputs use 18 decimals.
library HLFormat {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant MAX_DECIMALS = 6;

    /// @notice `sizeWad` rounded down to the asset's lot size.
    function size(uint256 sizeWad, uint8 szDecimals) internal pure returns (uint256) {
        uint256 unit = 10 ** (18 - szDecimals);
        return sizeWad / unit * unit;
    }

    /// @notice `pxWad` rounded to a price Hyperliquid accepts. Round down for buy limits and up for
    ///         sell limits, so an order never reaches further than the limit it was given.
    function price(uint256 pxWad, uint8 szDecimals, bool roundUp) internal pure returns (uint256) {
        if (pxWad == 0) return 0;
        uint256 maxDec = MAX_DECIMALS > szDecimals ? MAX_DECIMALS - szDecimals : 0;
        uint256 dec;
        if (pxWad >= 1e5 * WAD) {
            dec = 0; // integers are always allowed
        } else if (pxWad >= WAD) {
            dec = 5 - _digits(pxWad / WAD); // 5 significant figures
        } else {
            uint256 zeros = 0; // zeros right after the decimal point
            for (uint256 x = pxWad * 10; x < WAD; x *= 10) zeros++;
            dec = 5 + zeros;
        }
        if (dec > maxDec) dec = maxDec;
        uint256 unit = 10 ** (18 - dec);
        uint256 down = pxWad / unit * unit;
        return roundUp && down != pxWad ? down + unit : down;
    }

    function _digits(uint256 n) private pure returns (uint256 d) {
        do {
            d++;
            n /= 10;
        } while (n != 0);
    }
}
