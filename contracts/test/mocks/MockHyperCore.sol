// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CoreRead} from "../../src/elysium/CoreRead.sol";
import {IElysiumLane, IElysiumLaneCallback, IElysiumData} from "../../src/elysium/IElysiumLane.sol";

/// @notice HyperCore as Elysium's precompiles and lane would show it, in HyperCore's own units:
///         account value in USD x 1e6, positions in size x 10^szDecimals, mark prices in price x
///         10^(6 - szDecimals). Orders arrive in CoreWriter's encoding and are checked against
///         Hyperliquid's lot and tick rules, so a unit or rounding mistake in the venue shows up as a
///         rejected order.
contract MockHyperCore {
    struct Perp {
        bool listed;
        uint8 szDecimals;
        uint64 markRaw;
    }

    mapping(uint32 => Perp) public perps;
    mapping(uint32 => string) public coin; // the market's name, "PERP" until named
    uint32[] public listed;
    mapping(address => int256) public cash; // USD x 1e6
    mapping(address => mapping(uint32 => int64)) public szi;
    mapping(address => mapping(uint32 => bool)) public isolated;
    uint256 public feeRate; // per dollar traded, 18 decimals
    mapping(address => mapping(address => uint16)) public maxBuilderFee; // user => builder => approved, tenths of a bp
    mapping(address => int256) public builderEarned; // builder => fees collected, USD x 1e6

    function list(uint32 perp, uint8 szDecimals, uint64 markRaw) external {
        if (!perps[perp].listed) listed.push(perp);
        perps[perp] = Perp(true, szDecimals, markRaw);
    }

    function name(uint32 perp, string calldata c) external {
        coin[perp] = c;
    }

    function setMark(uint32 perp, uint64 markRaw) external {
        perps[perp].markRaw = markRaw;
    }

    function fund(address user, int256 usd6) external {
        cash[user] += usd6;
    }

    function setPosition(address user, uint32 perp, int64 size) external {
        szi[user][perp] = size;
    }

    function setIsolated(address user, uint32 perp, bool on) external {
        isolated[user][perp] = on;
    }

    /// The account approves (or, with 0, revokes) what `builder` may charge it, as ApproveBuilderFee does.
    function approveBuilderFee(address user, address builder, uint16 fee) external {
        maxBuilderFee[user][builder] = fee;
    }

    function setFeeRate(uint256 r) external {
        feeRate = r;
    }

    function accountValue(address user) public view returns (int256 v) {
        v = cash[user];
        for (uint256 i = 0; i < listed.length; i++) {
            v += int256(szi[user][listed[i]]) * int256(uint256(perps[listed[i]].markRaw));
        }
    }

    /// What the read precompile at base + `kind` returns for `input`. Reverts for a market that
    /// doesn't exist; the stub turns that into the real precompiles' burn-all-gas failure.
    function answer(uint8 kind, bytes calldata input) external view returns (bytes memory) {
        if (kind == 0x13) {
            (address user, uint32 perp) = abi.decode(input, (address, uint32));
            _known(perp);
            return abi.encode(CoreRead.Position(szi[user][perp], 0, 0, 3, isolated[user][perp]));
        }
        if (kind == 0x06) {
            uint32 perp = abi.decode(input, (uint32));
            _known(perp);
            return abi.encode(perps[perp].markRaw);
        }
        if (kind == 0x0a) {
            uint32 perp = abi.decode(input, (uint32));
            _known(perp);
            string memory c = bytes(coin[perp]).length > 0 ? coin[perp] : "PERP";
            return abi.encode(CoreRead.PerpAssetInfo(c, 0, perps[perp].szDecimals, 10, false));
        }
        if (kind == 0x0f) {
            (uint32 dex, address user) = abi.decode(input, (uint32, address));
            require(dex == 0, "no such dex");
            return abi.encode(CoreRead.AccountMarginSummary(int64(accountValue(user)), 0, 0, 0));
        }
        revert("no such precompile");
    }

    /// Executes an immediate-or-cancel limit order the way HyperCore would: rejected if the size
    /// isn't a whole number of lots, the price isn't a valid tick, a reduce-only order would grow the
    /// position, or the mark is past the limit; otherwise filled in full at the mark.
    function execute(address user, uint32 perp, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly)
        public
        returns (bool ok, int64 filled)
    {
        Perp memory p = perps[perp];
        if (!p.listed || sz == 0) return (false, 0);
        uint256 lot = 10 ** (8 - p.szDecimals);
        if (sz % lot != 0 || !_validPrice(limitPx, p.szDecimals)) return (false, 0);
        uint256 markPx8 = uint256(p.markRaw) * 10 ** (2 + p.szDecimals);
        if (isBuy ? markPx8 > limitPx : markPx8 < limitPx) return (false, 0);

        int64 held = szi[user][perp];
        uint256 size = sz / lot;
        if (reduceOnly) {
            bool reduces = isBuy ? held < 0 : held > 0;
            if (!reduces) return (false, 0);
            uint256 abs = uint256(uint64(held < 0 ? -held : held));
            if (size > abs) size = abs;
        }
        filled = isBuy ? int64(uint64(size)) : -int64(uint64(size));
        szi[user][perp] = held + filled;
        int256 notional = int256(filled) * int256(uint256(p.markRaw));
        cash[user] -= notional;
        cash[user] -= int256(uint256(notional < 0 ? -notional : notional) * feeRate / 1e18);
        return (true, filled);
    }

    /// The same with a builder code, as HyperCore takes it: refused unless the user approved at least `fee`
    /// for `builder`, which then collects `fee` tenths of a basis point of the fill.
    function executeWithBuilder(
        address user,
        uint32 perp,
        bool isBuy,
        uint64 limitPx,
        uint64 sz,
        bool reduceOnly,
        address builder,
        uint16 fee
    ) external returns (bool ok, int64 filled) {
        if (maxBuilderFee[user][builder] < fee) return (false, 0);
        (ok, filled) = execute(user, perp, isBuy, limitPx, sz, reduceOnly);
        if (!ok) return (ok, filled);
        int256 notional = int256(filled) * int256(uint256(perps[perp].markRaw));
        int256 charge = (notional < 0 ? -notional : notional) * int256(uint256(fee)) / 100_000;
        cash[user] -= charge;
        builderEarned[builder] += charge;
    }

    function _known(uint32 perp) internal view {
        require(perps[perp].listed, "no such perp");
    }

    /// At most 5 significant figures and 6 - szDecimals decimals; whole numbers always pass.
    function _validPrice(uint64 px8, uint8 szDecimals) internal pure returns (bool) {
        if (px8 == 0) return false;
        if (px8 % 1e8 == 0) return true;
        if (px8 % 10 ** (2 + szDecimals) != 0) return false;
        uint256 x = px8;
        while (x % 10 == 0) x /= 10;
        uint256 digits;
        for (; x != 0; x /= 10) {
            digits++;
        }
        return digits <= 5;
    }
}

/// @notice Code to etch at a read precompile's address: forwards the raw input to MockHyperCore and
///         returns the raw result. A failed read burns all the gas it was given, as the real ones do.
contract PrecompileStub {
    MockHyperCore public immutable hc;
    uint8 public immutable kind;

    constructor(MockHyperCore hc_, uint8 kind_) {
        hc = hc_;
        kind = kind_;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        (bool ok, bytes memory out) = address(hc).staticcall(abi.encodeCall(MockHyperCore.answer, (kind, input)));
        if (!ok) {
            assembly {
                invalid()
            }
        }
        return abi.decode(out, (bytes));
    }
}

/// @notice Elysium's trading lane as IElysiumLane guesses it: a contract binds one HyperCore account and
///         sends CoreWriter actions for it, and the test decides when each one reaches HyperCore and
///         whether its result comes back.
contract MockLane is IElysiumLane {
    struct Intent {
        address app;
        address user;
        uint32 asset;
        bool isBuy;
        uint64 limitPx;
        uint64 sz;
        bool reduceOnly;
        uint8 tif;
        uint128 cloid;
    }

    MockHyperCore public immutable hc;
    mapping(address => address) public boundAccount; // app => HyperCore account
    mapping(address => address) public registrarOf; // app => who signs its intents
    mapping(address => uint256) public escrow;
    mapping(uint64 => Intent) public intents;
    mapping(uint64 => bytes) public actions;
    mapping(uint64 => address) public builderOf; // the builder code on an intent, if any
    mapping(uint64 => uint16) public builderFeeOf;
    uint64 public lastNonce;

    constructor(MockHyperCore hc_) {
        hc = hc_;
    }

    function bind(address account, address registrar) external {
        boundAccount[msg.sender] = account;
        registrarOf[msg.sender] = registrar;
    }

    /// The binding lapses, as if the provider dropped it.
    function unbind(address app) external {
        boundAccount[app] = address(0);
    }

    function sendIntent(bytes calldata action) public returns (uint64 nonce) {
        address user = boundAccount[msg.sender];
        require(user != address(0), "not bound");
        require(action.length == 4 + 7 * 32, "bad length");
        require(uint8(action[0]) == 1 && uint24(bytes3(action[1:4])) == 1, "not a limit order");
        nonce = ++lastNonce;
        actions[nonce] = action;
        Intent storage it = intents[nonce];
        it.app = msg.sender;
        it.user = user;
        (it.asset, it.isBuy, it.limitPx, it.sz, it.reduceOnly, it.tif, it.cloid) =
            abi.decode(action[4:], (uint32, bool, uint64, uint64, bool, uint8, uint128));
    }

    function sendIntentWithBuilder(bytes calldata action, address builder, uint16 fee) external returns (uint64 nonce) {
        nonce = sendIntent(action);
        builderOf[nonce] = builder;
        builderFeeOf[nonce] = fee;
    }

    function depositEscrow(address app) external payable {
        escrow[app] += msg.value;
    }

    /// The order reaches HyperCore and its result comes back.
    function settle(uint64 nonce) external {
        (bool ok, int64 filled) = _execute(nonce);
        report(nonce, ok, filled);
    }

    /// The order reaches HyperCore but its result never comes back.
    function settleSilently(uint64 nonce) external {
        _execute(nonce);
    }

    /// Delivers a result to the contract that sent the intent, as the lane would, including repeats.
    function report(uint64 nonce, bool ok, int64 filled) public {
        IElysiumLaneCallback(intents[nonce].app).onIntentResult(nonce, ok, filled);
    }

    function _execute(uint64 nonce) internal returns (bool, int64) {
        Intent memory it = intents[nonce];
        require(it.app != address(0), "no such intent");
        require(it.tif == 3, "not immediate-or-cancel");
        address b = builderOf[nonce];
        if (b == address(0)) return hc.execute(it.user, it.asset, it.isBuy, it.limitPx, it.sz, it.reduceOnly);
        return
            hc.executeWithBuilder(it.user, it.asset, it.isBuy, it.limitPx, it.sz, it.reduceOnly, b, builderFeeOf[nonce]);
    }
}

/// @notice The HyperCore block stamp on Elysium's data, set by the test.
contract MockClock is IElysiumData {
    uint64 public height;
    uint64 public timeMs;

    function set(uint64 height_, uint64 timeMs_) external {
        height = height_;
        timeMs = timeMs_;
    }

    function coreBlock() external view returns (uint64, uint64) {
        return (height, timeMs);
    }
}
