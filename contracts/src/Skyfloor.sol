// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IVenue, IVenueCallback} from "./IVenue.sol";
import {SkyfloorMath} from "./SkyfloorMath.sol";

/// @title Skyfloor
/// @notice Leverage with a floor for a Hyperliquid position, run from Elysium.
///         An account opens one plan: a market, a direction and the most it may lose. Skyfloor keeps
///         the position at `startLev / maxLoss` times the cushion above the floor, capped at `cap`
///         times the account value. Anyone may call `rebalance`: the contract reads the account from
///         Hyperliquid and, when the position has drifted from the rule's target, sends one order
///         to bring it back. The contract only trades. It never holds, moves or withdraws funds, and
///         it has no owner, admin or upgrade path.
contract Skyfloor is IVenueCallback {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant MAX_PRICE = 1e36; // a billion billion dollars: anything above is a broken reading

    /// @notice One account's answer from `checkMany`. `ok` is false when its reading failed.
    struct Check {
        bool ok;
        bool due;
        uint256 floor;
        int256 exposure;
        uint256 target;
    }

    struct Position {
        SkyfloorMath.Plan plan;
        uint32 asset;
        int8 dir; // 1 long, -1 short
        bool active;
        uint64 pendingSince;
        uint64 validAfter; // readings must come from Hyperliquid state newer than this (unix seconds)
        uint128 pending; // client order id still waiting for its result, 0 if none
        uint256 floor;
        uint256 top;
    }

    IVenue public immutable venue;
    uint256 public immutable minOrder; // smallest order worth sending, USD
    uint256 public immutable slippage; // how far from the mark an order that adds risk may fill, e.g. 0.01e18
    uint256 public immutable protectSlippage; // the same for orders that cut risk, wider so they fill in a crash, e.g. 0.05e18
    uint256 public immutable maxAge; // seconds a Hyperliquid reading may lag behind this chain
    uint256 public immutable orderTimeout; // seconds an unanswered order blocks the next one
    uint256 public immutable maxExposure; // the largest position it builds for any account, USD; 0 for no limit. A beta guardrail

    mapping(address => Position) internal _positions;
    mapping(uint128 => address) public orderAccount;
    uint128 public lastCloid;

    event Opened(address indexed account, uint32 asset, int8 dir, SkyfloorMath.Plan plan, uint256 equity, uint256 floor);
    event Rebalanced(
        address indexed account,
        uint128 indexed cloid,
        int256 equity,
        uint256 floor,
        int256 exposure,
        uint256 target,
        bool isBuy,
        uint256 size
    );
    event FloorRaised(address indexed account, uint256 floor);
    event Reset(address indexed account, SkyfloorMath.Plan plan, uint256 equity, uint256 floor);
    event OrderSettled(address indexed account, uint128 indexed cloid, bool ok, int256 filled);
    event Closed(address indexed account, bool flatten);

    error AlreadyOpen();
    error NotOpen();
    error BadPlan();
    error NotAgent();
    error StaleReading();
    error NoPrice();
    error PositionNotEmpty();
    error TooSmall();
    error OrderPending();
    error ReadingBeforeLastOrder();
    error NotVenue();

    constructor(
        IVenue venue_,
        uint256 minOrder_,
        uint256 slippage_,
        uint256 protectSlippage_,
        uint256 maxAge_,
        uint256 orderTimeout_,
        uint256 maxExposure_
    ) {
        require(address(venue_) != address(0) && slippage_ <= protectSlippage_ && protectSlippage_ < WAD && orderTimeout_ > 0);
        require(maxExposure_ == 0 || maxExposure_ >= minOrder_);
        venue = venue_;
        minOrder = minOrder_;
        slippage = slippage_;
        protectSlippage = protectSlippage_;
        maxAge = maxAge_;
        orderTimeout = orderTimeout_;
        maxExposure = maxExposure_;
    }

    /// @notice Starts a plan on the caller's own Hyperliquid account. The account must have approved
    ///         this contract as its trading agent and hold no position in `asset`. The floor is set
    ///         from the account value now, and the first order opens the position at `startLev`.
    function open(uint32 asset, int8 dir, SkyfloorMath.Plan calldata plan) external {
        Position storage p = _positions[msg.sender];
        if (p.active) revert AlreadyOpen();
        if (dir != 1 && dir != -1) revert BadPlan();
        _validate(plan);
        if (!venue.isAgent(msg.sender, address(this))) revert NotAgent();
        IVenue.AccountView memory a = _read(msg.sender, asset);
        if (a.size != 0) revert PositionNotEmpty();
        if (a.equity <= 0) revert TooSmall();
        uint256 e = uint256(a.equity);
        uint256 floor = e * (WAD - plan.maxLoss) / WAD;
        if ((e - floor) * plan.startLev / plan.maxLoss < minOrder) revert TooSmall();

        p.plan = plan;
        p.asset = asset;
        p.dir = dir;
        p.active = true;
        p.pending = 0;
        p.pendingSince = 0;
        p.validAfter = 0;
        p.floor = floor;
        p.top = e;
        emit Opened(msg.sender, asset, dir, plan, e, floor);
        _rebalance(msg.sender, p, a);
    }

    /// @notice Applies the rule to `account`: lifts the floor to a new high if the plan locks gains,
    ///         and sends an order when the position is outside its band. Open to anyone.
    /// @return traded whether an order was sent
    function rebalance(address account) external returns (bool traded) {
        Position storage p = _positions[account];
        if (!p.active) revert NotOpen();
        if (_blocked(p)) revert OrderPending();
        IVenue.AccountView memory a = _read(account, p.asset);
        // Market data reaches Elysium 150 to 350 ms late, so a reading taken right after an order
        // settles can still show the position from before it. Acting on it would trade twice.
        if (a.time <= p.validAfter) revert ReadingBeforeLastOrder();
        return _rebalance(account, p, a);
    }

    /// @notice Starts the caller's plan again from the account value now, with `plan`: the same
    ///         settings or new ones. Use it to re-arm a plan that landed on its floor, to change the
    ///         settings, or after adding or taking out funds, which the contract can't tell apart from
    ///         gains and losses. The floor goes back to (1 - maxLoss) of today's account value, which
    ///         can be lower than the old one, and the next order moves the position to the new target.
    function reset(SkyfloorMath.Plan calldata plan) external {
        Position storage p = _positions[msg.sender];
        if (!p.active) revert NotOpen();
        if (_blocked(p)) revert OrderPending();
        _validate(plan);
        IVenue.AccountView memory a = _read(msg.sender, p.asset);
        if (a.time <= p.validAfter) revert ReadingBeforeLastOrder();
        if (a.equity <= 0) revert TooSmall();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 e = uint256(a.equity);
        uint256 floor = e * (WAD - plan.maxLoss) / WAD;
        if ((e - floor) * plan.startLev / plan.maxLoss < minOrder) revert TooSmall();
        p.plan = plan;
        p.floor = floor;
        p.top = e;
        emit Reset(msg.sender, plan, e, floor);
        _rebalance(msg.sender, p, a);
    }

    /// @notice Stops the caller's plan. With `flatten`, also sends a reduce-only order that closes
    ///         the position. The account can always close it on Hyperliquid directly, too.
    function close(bool flatten) external {
        Position storage p = _positions[msg.sender];
        if (!p.active) revert NotOpen();
        p.active = false;
        emit Closed(msg.sender, flatten);
        if (!flatten) return;
        IVenue.AccountView memory a = venue.accountView(msg.sender, p.asset);
        if (a.size == 0 || a.markPx == 0 || a.markPx > MAX_PRICE) return;
        bool isBuy = a.size < 0;
        _place(msg.sender, p, isBuy, _abs(a.size), _limit(a.markPx, isBuy, true), true, ++lastCloid);
    }

    /// @notice What a keeper needs to know: whether `rebalance(account)` would act now, by trading
    ///         or by lifting the floor to a new high.
    /// @notice `check` for many accounts in one call, so a keeper's reads don't grow with the number of
    ///         plans. An account whose reading fails comes back with `ok` false instead of failing the rest.
    function checkMany(address[] calldata accounts) external view returns (Check[] memory out) {
        out = new Check[](accounts.length);
        for (uint256 i = 0; i < accounts.length; i++) {
            try this.check(accounts[i]) returns (bool due, uint256 floor, int256 exposure, uint256 target) {
                out[i] = Check({ok: true, due: due, floor: floor, exposure: exposure, target: target});
            } catch {}
        }
    }

    function check(address account) public view returns (bool due, uint256 floor, int256 exposure, uint256 target) {
        Position storage p = _positions[account];
        if (!p.active) return (false, 0, 0, 0);
        IVenue.AccountView memory a = venue.accountView(account, p.asset);
        if (a.markPx == 0 || a.markPx > MAX_PRICE) return (false, p.floor, 0, 0);
        exposure = _exposure(a, p.dir);
        bool trade;
        uint256 top;
        (floor, top, target, trade) = SkyfloorMath.decide(a.equity, p.floor, p.top, exposure, p.plan, minOrder, maxExposure);
        due = (trade || top != p.top) && !_blocked(p) && a.time + maxAge >= block.timestamp
            && a.time > p.validAfter;
    }

    function positionOf(address account) external view returns (Position memory) {
        return _positions[account];
    }

    /// @inheritdoc IVenueCallback
    /// @dev Idempotent: a result for an unknown or already settled order is ignored.
    function onOrderResult(uint128 cloid, bool ok, int256 filled) external {
        if (msg.sender != address(venue)) revert NotVenue();
        address account = orderAccount[cloid];
        if (account == address(0)) return;
        delete orderAccount[cloid];
        Position storage p = _positions[account];
        if (p.pending == cloid) {
            p.pending = 0;
            p.pendingSince = 0;
            // forge-lint: disable-next-line(unsafe-typecast)
            p.validAfter = uint64(block.timestamp);
        }
        emit OrderSettled(account, cloid, ok, filled);
    }

    function _rebalance(address account, Position storage p, IVenue.AccountView memory a) internal returns (bool) {
        int256 exposure = _exposure(a, p.dir);
        (uint256 floor, uint256 top, uint256 target, bool trade) =
            SkyfloorMath.decide(a.equity, p.floor, p.top, exposure, p.plan, minOrder, maxExposure);
        if (floor != p.floor) emit FloorRaised(account, floor);
        p.floor = floor;
        p.top = top;
        if (!trade) return false;

        // target is at most 15x a positive int256 equity, so it fits in an int256
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 delta = int256(target) - exposure; // dollars to add in the plan's direction
        bool isBuy = (delta > 0) == (p.dir > 0);
        uint256 size = target == 0 ? _abs(a.size) : _abs(delta) * WAD / a.markPx;
        if (size == 0) return false;
        // forge-lint: disable-next-line(unsafe-typecast)
        bool reduceOnly = target == 0 || (exposure > 0 && target < uint256(exposure));
        uint128 cloid = ++lastCloid;
        emit Rebalanced(account, cloid, a.equity, floor, exposure, target, isBuy, size);
        _place(account, p, isBuy, size, _limit(a.markPx, isBuy, reduceOnly), reduceOnly, cloid);
        return true;
    }

    function _place(
        address account,
        Position storage p,
        bool isBuy,
        uint256 size,
        uint256 limitPx,
        bool reduceOnly,
        uint128 cloid
    ) internal {
        p.pending = cloid;
        // forge-lint: disable-next-line(unsafe-typecast)
        p.pendingSince = uint64(block.timestamp);
        // forge-lint: disable-next-line(unsafe-typecast)
        p.validAfter = uint64(block.timestamp + orderTimeout); // if no result ever comes back
        orderAccount[cloid] = account;
        venue.placeOrder(account, p.asset, isBuy, size, limitPx, reduceOnly, cloid);
    }

    function _read(address account, uint32 asset) internal view returns (IVenue.AccountView memory a) {
        a = venue.accountView(account, asset);
        if (a.markPx == 0 || a.markPx > MAX_PRICE) revert NoPrice();
        if (a.time + maxAge < block.timestamp) revert StaleReading();
    }

    function _blocked(Position storage p) internal view returns (bool) {
        return p.pending != 0 && block.timestamp < p.pendingSince + orderTimeout;
    }

    function _exposure(IVenue.AccountView memory a, int8 dir) internal pure returns (int256) {
        // _read and check keep markPx at or below MAX_PRICE, so it fits in an int256
        // forge-lint: disable-next-line(unsafe-typecast)
        return a.size * int256(a.markPx) / int256(WAD) * dir;
    }

    /// Orders that cut risk may fill further from the mark than orders that add it: the data is a few
    /// hundred milliseconds old by the time an order lands, and in a crash a tight limit would leave
    /// the position unprotected.
    function _limit(uint256 markPx, bool isBuy, bool cutsRisk) internal view returns (uint256) {
        uint256 slip = cutsRisk ? protectSlippage : slippage;
        return isBuy ? markPx * (WAD + slip) / WAD : markPx * (WAD - slip) / WAD;
    }

    function _validate(SkyfloorMath.Plan calldata plan) internal pure {
        if (plan.maxLoss < 0.01e18 || plan.maxLoss > 0.9e18) revert BadPlan();
        if (plan.startLev < 0.1e18 || plan.cap < plan.startLev || plan.cap > 15e18) revert BadPlan();
        if (uint256(plan.startLev) * WAD / plan.maxLoss > 50e18) revert BadPlan();
        if (plan.band < 0.01e18 || plan.band > 0.5e18) revert BadPlan();
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return uint256(x < 0 ? -x : x);
    }
}
