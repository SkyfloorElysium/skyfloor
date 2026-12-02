// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IVenue, IVenueCallback} from "../IVenue.sol";
import {HLFormat} from "../HLFormat.sol";
import {CoreActions} from "./CoreActions.sol";
import {CoreRead} from "./CoreRead.sol";
import {IElysiumLane, IElysiumLaneCallback, IElysiumData} from "./IElysiumLane.sol";

/// @title ElysiumVenue
/// @notice Connects Skyfloor to a user's own Hyperliquid account through Elysium. It reads the account
///         from HyperCore's data precompiles, sends Skyfloor's orders through Elysium's trading lane as
///         immediate-or-cancel limit orders in Hyperliquid's tick and lot sizes, and passes each result
///         back. It serves one trader contract, fixed at deployment, and has no owner.
/// @dev Main-dex perps only. Amounts on the IVenue side use 18 decimals; HyperCore uses its own units:
///      account value in USD x 1e6, sizes in size x 10^szDecimals, mark prices in price x
///      10^(6 - szDecimals), and order prices and sizes in value x 1e8.
contract ElysiumVenue is IVenue, IElysiumLaneCallback {
    uint32 internal constant MAX_PERP = 10_000; // ids from here up are spot pairs and builder-deployed perps
    uint8 internal constant MAX_SZ_DECIMALS = 6;
    uint256 internal constant WAD_TO_CORE = 1e10; // 18 decimals to HyperCore's 1e8 order units

    struct Order {
        uint128 cloid; // the trader's id for it; 0 once its result is in
        uint8 szDecimals;
    }

    IElysiumLane public immutable lane;
    IElysiumData public immutable data;
    address public immutable core; // base address of the HyperCore read precompiles
    address public immutable trader; // the one contract allowed to place orders

    mapping(uint64 => Order) public orders; // by lane nonce

    event OrderSent(
        address indexed account,
        uint128 indexed cloid,
        uint64 nonce,
        uint32 asset,
        bool isBuy,
        uint64 sz,
        uint64 limitPx,
        bool reduceOnly
    );
    event OrderResult(uint128 indexed cloid, uint64 nonce, bool ok, int256 filled);

    error NotTrader();
    error NotLane();
    error NotBound();
    error UnsupportedAsset();
    error IsolatedMargin();
    error OrderTooSmall();
    error OrderTooLarge();
    error DuplicateNonce();

    constructor(IElysiumLane lane_, IElysiumData data_, address core_, address trader_) {
        require(address(lane_) != address(0) && address(data_) != address(0) && core_ != address(0));
        require(trader_ != address(0));
        lane = lane_;
        data = data_;
        core = core_;
        trader = trader_;
    }

    /// @inheritdoc IVenue
    /// @dev Reverts for an account that holds `asset` on isolated margin: Skyfloor counts the whole
    ///      account behind the position, which only holds under cross margin.
    function accountView(address account, uint32 asset) external view returns (AccountView memory a) {
        uint8 szDecimals = _szDecimals(asset);
        CoreRead.Position memory pos = CoreRead.position(core, account, asset);
        if (pos.isIsolated) revert IsolatedMargin();
        a.equity = int256(CoreRead.accountMarginSummary(core, 0, account).accountValue) * 1e12;
        a.size = int256(pos.szi) * int256(10 ** (18 - szDecimals));
        a.markPx = uint256(CoreRead.markPx(core, asset)) * 10 ** (12 + szDecimals);
        (, uint64 timeMs) = data.coreBlock();
        a.time = timeMs / 1000;
    }

    /// @inheritdoc IVenue
    function isAgent(address account, address agent) external view returns (bool) {
        return agent == trader && lane.isBound(address(this), account);
    }

    /// @inheritdoc IVenue
    /// @dev The size is rounded down to the asset's lot and the limit to a valid tick on the side that
    ///      never reaches past it.
    function placeOrder(
        address account,
        uint32 asset,
        bool isBuy,
        uint256 size,
        uint256 limitPx,
        bool reduceOnly,
        uint128 cloid
    ) external {
        if (msg.sender != trader) revert NotTrader();
        if (!lane.isBound(address(this), account)) revert NotBound();
        uint8 szDecimals = _szDecimals(asset);
        uint256 sz = HLFormat.size(size, szDecimals) / WAD_TO_CORE;
        uint256 px = HLFormat.price(limitPx, szDecimals, !isBuy) / WAD_TO_CORE;
        if (sz == 0 || px == 0) revert OrderTooSmall();
        if (sz > type(uint64).max || px > type(uint64).max) revert OrderTooLarge();
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint64 sz64, uint64 px64) = (uint64(sz), uint64(px));

        bytes memory action =
            CoreActions.limitOrder(asset, isBuy, px64, sz64, reduceOnly, CoreActions.TIF_IOC, coreCloid(cloid));
        uint64 nonce = lane.sendIntent(account, action);
        if (orders[nonce].cloid != 0) revert DuplicateNonce();
        orders[nonce] = Order({cloid: cloid, szDecimals: szDecimals});
        emit OrderSent(account, cloid, nonce, asset, isBuy, sz64, px64, reduceOnly);
    }

    /// @inheritdoc IElysiumLaneCallback
    /// @dev Passes the result to the trader once; a result for an unknown or already reported intent
    ///      is ignored.
    function onIntentResult(uint64 nonce, bool ok, int64 filledSz) external {
        if (msg.sender != address(lane)) revert NotLane();
        Order memory o = orders[nonce];
        if (o.cloid == 0) return;
        delete orders[nonce];
        int256 filled = int256(filledSz) * int256(10 ** (18 - o.szDecimals));
        emit OrderResult(o.cloid, nonce, ok, filled);
        IVenueCallback(trader).onOrderResult(o.cloid, ok, filled);
    }

    /// @notice Adds HYPE to this venue's escrow on the lane, which pays for order results. Anyone may
    ///         top it up; without it, results don't come back and the trader falls back on its timeout.
    function fundResults() external payable {
        lane.depositEscrow{value: msg.value}(address(this));
    }

    /// @notice The client order id HyperCore sees for the trader's order `cloid`. It is derived from
    ///         this venue's address, so it can't clash with ids other apps use on the same account.
    function coreCloid(uint128 cloid) public view returns (uint128) {
        return uint128(uint256(keccak256(abi.encode(address(this), cloid))));
    }

    function _szDecimals(uint32 asset) internal view returns (uint8 szDecimals) {
        if (asset >= MAX_PERP) revert UnsupportedAsset();
        szDecimals = CoreRead.perpAssetInfo(core, asset).szDecimals;
        if (szDecimals > MAX_SZ_DECIMALS) revert UnsupportedAsset();
    }
}
