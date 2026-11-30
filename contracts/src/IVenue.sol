// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice What Skyfloor needs from Hyperliquid, as seen from Elysium.
/// @dev Elysium's HyperCore upgrade adds a data precompile (prices, positions, account value) and a
///      keeper lane that places orders on a user's own Hyperliquid account through an agent that can
///      trade but not withdraw. Kinetiq has not published those interfaces yet, so Skyfloor talks to
///      this adapter, and a small adapter contract maps it onto the real calls once they are out.
///      All amounts use 18 decimals.
interface IVenue {
    struct AccountView {
        int256 equity; // account value in USD: margin plus unrealized profit and loss
        int256 size; // signed position size in the asset; positive is long
        uint256 markPx; // mark price, USD per unit of the asset
        uint256 time; // unix time, in seconds, of the Hyperliquid state behind this reading
    }

    /// @notice Account value, position and mark price of `account` in `asset`.
    function accountView(address account, uint32 asset) external view returns (AccountView memory);

    /// @notice Whether `account` has approved `agent` to place orders for it.
    function isAgent(address account, address agent) external view returns (bool);

    /// @notice Sends an immediate-or-cancel limit order for `account`. When it settles, the venue
    ///         calls `IVenueCallback.onOrderResult` on the sender with the same `cloid`.
    function placeOrder(
        address account,
        uint32 asset,
        bool isBuy,
        uint256 size,
        uint256 limitPx,
        bool reduceOnly,
        uint128 cloid
    ) external;
}

interface IVenueCallback {
    /// @param cloid the client order id given to `placeOrder`
    /// @param ok whether the order reached the book
    /// @param filled signed size that filled; positive for buys
    function onOrderResult(uint128 cloid, bool ok, int256 filled) external;
}
