// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IVenue, IVenueCallback} from "../../src/IVenue.sol";

/// @notice A stand-in for Hyperliquid seen through Elysium: perp accounts with cash and a signed
///         position, valued at a mark price the test sets. Orders fill at the mark when the limit
///         allows, pay `feeRate` per dollar traded, and report back right away or, in async mode,
///         when the test calls `settle`. With `rejecting` on, every order comes back refused, as
///         Hyperliquid refuses them without an approval or the margin to spare.
contract MockVenue is IVenue {
    struct Account {
        int256 cash;
        int256 size;
    }

    struct Order {
        address caller;
        address account;
        uint32 asset;
        bool isBuy;
        uint256 size;
        uint256 limitPx;
        bool reduceOnly;
        uint128 cloid;
    }

    mapping(address => mapping(uint32 => Account)) public accounts;
    mapping(address => mapping(address => bool)) public agents;
    mapping(uint32 => uint256) public mark;
    uint256 public time;
    uint256 public feeRate;
    bool public async;
    bool public rejecting;
    Order[] public queue;
    uint256 public orders;

    function fund(address account, uint32 asset, int256 usd) external {
        accounts[account][asset].cash += usd;
    }

    function setAgent(address account, address agent, bool on) external {
        agents[account][agent] = on;
    }

    function setMark(uint32 asset, uint256 px) external {
        mark[asset] = px;
        time = block.timestamp;
    }

    function setTime(uint256 t) external {
        time = t;
    }

    function setFeeRate(uint256 r) external {
        feeRate = r;
    }

    function setAsync(bool on) external {
        async = on;
    }

    function setRejecting(bool on) external {
        rejecting = on;
    }

    function accountView(address account, uint32 asset) external view returns (AccountView memory a) {
        Account storage x = accounts[account][asset];
        a.size = x.size;
        a.markPx = mark[asset];
        a.equity = x.cash + x.size * int256(a.markPx) / 1e18;
        a.time = time;
    }

    function isAgent(address account, address agent) external view returns (bool) {
        return agents[account][agent];
    }

    function placeOrder(
        address account,
        uint32 asset,
        bool isBuy,
        uint256 size,
        uint256 limitPx,
        bool reduceOnly,
        uint128 cloid
    ) external {
        require(agents[account][msg.sender], "not an agent");
        orders++;
        Order memory o = Order(msg.sender, account, asset, isBuy, size, limitPx, reduceOnly, cloid);
        if (async) queue.push(o);
        else _fill(o, true);
    }

    function settle(uint256 i) external {
        _fill(queue[i], true);
    }

    /// Fills a queued order but never reports the result, like a callback that was lost.
    function settleSilently(uint256 i) external {
        _fill(queue[i], false);
    }

    function queued() external view returns (uint256) {
        return queue.length;
    }

    function _fill(Order memory o, bool report) internal {
        uint256 px = mark[o.asset];
        bool ok = !rejecting && (o.isBuy ? px <= o.limitPx : px >= o.limitPx);
        int256 filled;
        if (ok) {
            Account storage x = accounts[o.account][o.asset];
            uint256 size = o.size;
            if (o.reduceOnly) {
                bool reduces = o.isBuy ? x.size < 0 : x.size > 0;
                uint256 held = uint256(x.size < 0 ? -x.size : x.size);
                if (!reduces) size = 0;
                else if (size > held) size = held;
            }
            filled = o.isBuy ? int256(size) : -int256(size);
            x.size += filled;
            x.cash -= filled * int256(px) / 1e18;
            x.cash -= int256(size * px / 1e18 * feeRate / 1e18);
        }
        if (report) IVenueCallback(o.caller).onOrderResult(o.cloid, ok, filled);
    }
}
