// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IVenue, IVenueCallback} from "../IVenue.sol";
import {HLFormat} from "../HLFormat.sol";
import {CoreActions} from "./CoreActions.sol";
import {CoreRead} from "./CoreRead.sol";
import {IElysiumLane, IElysiumData} from "./IElysiumLane.sol";
import {ElysiumLink, ILinkOwner} from "./ElysiumLink.sol";

/// @title ElysiumVenue
/// @notice Connects Skyfloor to a user's own Hyperliquid account through Elysium. It reads the account
///         from HyperCore's data precompiles, sends Skyfloor's orders as immediate-or-cancel limit orders in
///         Hyperliquid's tick and lot sizes, and passes each result back. Orders go out through the user's
///         own ElysiumLink, which the user deploys once with link(). The venue serves one trader contract
///         and a list of markets, both fixed at deployment, and has no owner. Skyfloor's fee, if any, rides
///         on every order as a Hyperliquid builder code, also fixed at deployment: the account approves it
///         once on Hyperliquid and can lower or revoke it there, and Hyperliquid never charges more than
///         the account approved.
/// @dev Main-dex perps only. Amounts on the IVenue side use 18 decimals; HyperCore uses its own units:
///      account value in USD x 1e6, sizes in size x 10^szDecimals, mark prices in price x
///      10^(6 - szDecimals), and order prices and sizes in value x 1e8.
contract ElysiumVenue is IVenue, ILinkOwner {
    uint32 internal constant MAX_PERP = 10_000; // ids from here up are spot pairs and builder-deployed perps
    uint8 internal constant MAX_SZ_DECIMALS = 6;
    uint256 internal constant WAD_TO_CORE = 1e10; // 18 decimals to HyperCore's 1e8 order units
    uint16 public constant MAX_BUILDER_FEE = 100; // Hyperliquid's cap on perps, 0.1%, in tenths of a basis point

    struct Order {
        uint128 cloid; // the trader's id for it; 0 once its result is in
        uint8 szDecimals;
    }

    IElysiumLane public immutable lane;
    IElysiumData public immutable data;
    address public immutable core; // base address of the HyperCore read precompiles
    address public immutable trader; // the one contract allowed to place orders
    address public immutable registrar; // signs intents for new links; each user can switch theirs
    address public immutable builder; // collects Skyfloor's fee on every fill, as a Hyperliquid builder code; or zero
    uint16 public immutable builderFee; // that fee, in tenths of a basis point of each fill: 25 is 0.025%

    mapping(uint32 => bool) public listed; // the markets this venue trades: deep ones, where a push on the mark costs more than it could win
    uint32[] internal _markets;
    mapping(address => ElysiumLink) public linkOf; // HyperCore account => its link
    mapping(address => mapping(uint64 => Order)) public orders; // link => lane nonce => order

    event Linked(address indexed account, address link);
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
    event OrderResult(address indexed account, uint128 indexed cloid, uint64 nonce, bool ok, int256 filled);

    error NotTrader();
    error NotLink();
    error NotLinked();
    error AlreadyLinked();
    error NotBound();
    error UnsupportedAsset();
    error IsolatedMargin();
    error OrderTooSmall();
    error OrderTooLarge();
    error DuplicateNonce();
    error BadBuilderFee();

    constructor(
        IElysiumLane lane_,
        IElysiumData data_,
        address core_,
        address trader_,
        address registrar_,
        uint32[] memory markets_,
        address builder_,
        uint16 builderFee_
    ) {
        require(address(lane_) != address(0) && address(data_) != address(0) && core_ != address(0));
        require(trader_ != address(0) && registrar_ != address(0) && markets_.length > 0);
        // a builder and a fee come together: Hyperliquid refuses a builder code the account never approved
        if (builderFee_ > MAX_BUILDER_FEE || (builder_ == address(0)) != (builderFee_ == 0)) revert BadBuilderFee();
        builder = builder_;
        builderFee = builderFee_;
        lane = lane_;
        data = data_;
        core = core_;
        trader = trader_;
        registrar = registrar_;
        for (uint256 i = 0; i < markets_.length; i++) {
            if (markets_[i] >= MAX_PERP) revert UnsupportedAsset();
            listed[markets_[i]] = true;
        }
        _markets = markets_;
    }

    /// @notice The perp markets this venue trades, by HyperCore asset id.
    function markets() external view returns (uint32[] memory) {
        return _markets;
    }

    /// @notice Gives the caller's HyperCore account its link to Elysium's lane, bound to the default
    ///         registrar. HYPE sent along goes to the link's escrow for order results.
    function link() external payable returns (ElysiumLink l) {
        if (address(linkOf[msg.sender]) != address(0)) revert AlreadyLinked();
        l = new ElysiumLink{salt: _salt(msg.sender)}(lane, msg.sender, registrar);
        linkOf[msg.sender] = l;
        if (msg.value > 0) l.fundResults{value: msg.value}();
        emit Linked(msg.sender, address(l));
    }

    /// @notice Where `account`'s link is, or will be once it calls link().
    function linkAddress(address account) external view returns (address) {
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 code = keccak256(abi.encodePacked(type(ElysiumLink).creationCode, abi.encode(lane, account, registrar)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(account), code)))));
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
    /// @dev True once the account has a link and the lane still has it bound.
    function isAgent(address account, address agent) external view returns (bool) {
        ElysiumLink l = linkOf[account];
        return agent == trader && address(l) != address(0) && l.bound();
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
        ElysiumLink l = linkOf[account];
        if (address(l) == address(0)) revert NotLinked();
        if (!l.bound()) revert NotBound();
        uint8 szDecimals = _szDecimals(asset);
        uint256 sz = HLFormat.size(size, szDecimals) / WAD_TO_CORE;
        uint256 px = HLFormat.price(limitPx, szDecimals, !isBuy) / WAD_TO_CORE;
        if (sz == 0 || px == 0) revert OrderTooSmall();
        if (sz > type(uint64).max || px > type(uint64).max) revert OrderTooLarge();
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint64 sz64, uint64 px64) = (uint64(sz), uint64(px));

        bytes memory action =
            CoreActions.limitOrder(asset, isBuy, px64, sz64, reduceOnly, CoreActions.TIF_IOC, coreCloid(cloid));
        uint64 nonce = l.send(action, builder, builderFee);
        mapping(uint64 => Order) storage sent = orders[address(l)];
        if (sent[nonce].cloid != 0) revert DuplicateNonce();
        sent[nonce] = Order({cloid: cloid, szDecimals: szDecimals});
        emit OrderSent(account, cloid, nonce, asset, isBuy, sz64, px64, reduceOnly);
    }

    /// @inheritdoc ILinkOwner
    /// @dev Only `account`'s own link. Passes the result to the trader once; a result for an unknown or
    ///      already reported intent is ignored.
    function onLinkResult(address account, uint64 nonce, bool ok, int64 filledSz) external {
        if (msg.sender != address(linkOf[account])) revert NotLink();
        Order memory o = orders[msg.sender][nonce];
        if (o.cloid == 0) return;
        delete orders[msg.sender][nonce];
        int256 filled = int256(filledSz) * int256(10 ** (18 - o.szDecimals));
        emit OrderResult(account, o.cloid, nonce, ok, filled);
        IVenueCallback(trader).onOrderResult(o.cloid, ok, filled);
    }

    /// @notice The client order id HyperCore sees for the trader's order `cloid`. It is derived from
    ///         this venue's address, so it can't clash with ids other apps use on the same account.
    function coreCloid(uint128 cloid) public view returns (uint128) {
        return uint128(uint256(keccak256(abi.encode(address(this), cloid))));
    }

    function _salt(address account) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(account)));
    }

    function _szDecimals(uint32 asset) internal view returns (uint8 szDecimals) {
        if (!listed[asset]) revert UnsupportedAsset();
        szDecimals = CoreRead.perpAssetInfo(core, asset).szDecimals;
        if (szDecimals > MAX_SZ_DECIMALS) revert UnsupportedAsset();
    }
}
