// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IVenue, IVenueCallback} from "../IVenue.sol";

/// @title DemoVenue
/// @notice Skyfloor with test money and real prices, for a public demo on Elysium before HyperCore's lane
///         exists. Anyone can give their own account test dollars, a feeder posts Hyperliquid's mark prices,
///         and orders fill at the mark when their limit allows, paying a taker fee. Each market is its own
///         account. Nothing here is worth anything, and nothing moves real funds.
contract DemoVenue is IVenue {
    struct Account {
        int256 cash;
        int256 size;
    }

    int256 public constant FAUCET = 1000e18; // test dollars per claim, at most
    int256 public constant MAX_EQUITY = 10_000e18; // no claim past this much test money in one market
    uint256 internal constant MAX_SIZE = 1e36; // a billion billion coins: far past any order, and safe to sign
    uint256 internal constant MAX_PRICE = 1e36; // the same bound for prices

    address public immutable feeder; // the only address that posts prices
    uint256 public immutable feeRate; // per dollar traded: 0.0007e18 is Hyperliquid's base taker fee and Skyfloor's own

    mapping(address => mapping(uint32 => Account)) public accounts;
    mapping(address => mapping(address => bool)) public agents;
    mapping(uint32 => uint256) public mark; // 18 decimals; 0 for a market the feeder doesn't post
    uint256 public time; // when the feeder last posted, unix seconds

    event Funded(address indexed account, uint32 asset, int256 usd);
    event Filled(address indexed account, uint32 asset, int256 size, uint256 price, uint256 fee);

    error NotFeeder();
    error NotYours();
    error NotListed();
    error FaucetLimit();
    error NotAgent();
    error BadPrices();
    error TooLarge();

    constructor(address feeder_, uint256 feeRate_) {
        require(feeder_ != address(0) && feeRate_ < 0.01e18);
        feeder = feeder_;
        feeRate = feeRate_;
    }

    /// @notice Test dollars for your own account in one market: up to $1,000 a claim, while the account holds
    ///         less than $10,000 there.
    function fund(address account, uint32 asset, int256 usd) external {
        if (account != msg.sender) revert NotYours();
        if (mark[asset] == 0) revert NotListed();
        if (usd <= 0 || usd > FAUCET || _equity(accounts[account][asset], mark[asset]) + usd > MAX_EQUITY) revert FaucetLimit();
        accounts[account][asset].cash += usd;
        emit Funded(account, asset, usd);
    }

    /// @notice Lets `agent` (Skyfloor) place orders for your account, or stops it.
    function setAgent(address account, address agent, bool on) external {
        if (account != msg.sender) revert NotYours();
        agents[account][agent] = on;
    }

    /// @notice The feeder posts the latest mark prices.
    function setMarks(uint32[] calldata assets, uint256[] calldata prices) external {
        if (msg.sender != feeder) revert NotFeeder();
        if (assets.length != prices.length || assets.length == 0) revert BadPrices();
        for (uint256 i = 0; i < assets.length; i++) {
            if (prices[i] == 0 || prices[i] > MAX_PRICE) revert BadPrices();
            mark[assets[i]] = prices[i];
        }
        time = block.timestamp;
    }

    function accountView(address account, uint32 asset) external view returns (AccountView memory a) {
        Account storage x = accounts[account][asset];
        a.size = x.size;
        a.markPx = mark[asset];
        a.equity = _equity(x, a.markPx);
        a.time = time;
    }

    function isAgent(address account, address agent) external view returns (bool) {
        return agents[account][agent];
    }

    /// @notice Fills at the mark right away if the limit allows, and reports back in the same call.
    function placeOrder(address account, uint32 asset, bool isBuy, uint256 size, uint256 limitPx, bool reduceOnly, uint128 cloid)
        external
    {
        if (!agents[account][msg.sender]) revert NotAgent();
        if (size > MAX_SIZE) revert TooLarge();
        uint256 px = mark[asset];
        bool ok = px != 0 && (isBuy ? px <= limitPx : px >= limitPx);
        int256 filled;
        if (ok) {
            Account storage x = accounts[account][asset];
            if (reduceOnly) {
                // forge-lint: disable-next-line(unsafe-typecast)
                uint256 held = uint256(x.size < 0 ? -x.size : x.size); // the size's magnitude
                if (isBuy ? x.size >= 0 : x.size <= 0) size = 0;
                else if (size > held) size = held;
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            filled = isBuy ? int256(size) : -int256(size); // size <= MAX_SIZE
            uint256 fee = size * px / 1e18 * feeRate / 1e18;
            x.size += filled;
            // forge-lint: disable-next-line(unsafe-typecast)
            x.cash -= filled * int256(px) / 1e18 + int256(fee); // px <= MAX_PRICE, fee below size * px
            emit Filled(account, asset, filled, px, fee);
        }
        IVenueCallback(msg.sender).onOrderResult(cloid, ok, filled);
    }

    function _equity(Account storage x, uint256 px) internal view returns (int256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return x.cash + x.size * int256(px) / 1e18; // px <= MAX_PRICE
    }
}
