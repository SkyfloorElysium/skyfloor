// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {MockVenue} from "./mocks/MockVenue.sol";

/// Drives one plan through random sequences of market moves, slow and repeated order results,
/// lost results and keepers that call at any moment, the way Elysium's lane can behave.
contract Handler is Test {
    uint32 public constant ASSET = 159;
    address public constant USER = address(0xA11CE);
    MockVenue public venue;
    Skyfloor public sky;
    uint256 public px = 40e18;
    uint256 public settled; // queued orders already answered
    uint256 public maxFloor;
    uint128 public lastSettled; // the last order the lane answered
    uint256 public moves;

    constructor(MockVenue venue_, Skyfloor sky_) {
        venue = venue_;
        sky = sky_;
        maxFloor = sky.positionOf(USER).floor;
    }

    /// The fuzzer favours round numbers, so the direction comes from a hash, not the seed's parity.
    function _move(uint256 seed) internal {
        _step(uint256(keccak256(abi.encode(seed, ++moves))) % 2 == 0);
    }

    function _step(bool up) internal {
        px = up ? px * 1002 / 1000 : px * 998 / 1000;
        vm.warp(vm.getBlockTimestamp() + 1);
        venue.setMark(ASSET, px);
    }

    function _settleAll() internal {
        uint256 n = venue.queued();
        for (; settled < n; settled++) {
            venue.settle(settled);
            (,,,,,,, uint128 cloid) = venue.queue(settled);
            lastSettled = cloid;
        }
    }

    function _keeper() internal {
        (bool due,,,) = sky.check(USER);
        if (due) sky.rebalance(USER);
    }

    /// The market moves; results of earlier orders arrive; a keeper acts.
    function tick(uint256 seed) external {
        _move(seed);
        _settleAll();
        _keeper();
        _track();
    }

    /// A sell-off: the market falls 0.2% a step for up to 40 steps, with a keeper at every step.
    function fall(uint8 steps) external {
        for (uint256 i = 0; i <= steps % 40; i++) {
            _step(false);
            _settleAll();
            _keeper();
        }
        _track();
    }

    /// The market moves and a keeper acts before any result arrives.
    function slowTick(uint256 seed) external {
        _move(seed);
        _keeper();
        _settleAll();
        _track();
    }

    /// The market moves and the waiting orders fill, but their results are lost on the way back.
    function lostResult(uint256 seed) external {
        _move(seed);
        uint256 n = venue.queued();
        for (; settled < n; settled++) {
            venue.settleSilently(settled);
        }
        _keeper();
        _track();
    }

    /// The owner starts the plan again from today's account value, which may lower the floor.
    function ownerReset(uint256 seed) external {
        _move(seed);
        _settleAll();
        vm.prank(USER);
        try sky.reset(SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: true})) {
            maxFloor = sky.positionOf(USER).floor; // a reset sets a new baseline
        } catch {}
        _track();
    }

    /// The lane delivers the result of an order it already answered once more.
    function repeatResult() external {
        if (lastSettled == 0) return;
        vm.prank(address(venue));
        sky.onOrderResult(lastSettled, true, 0);
        _track();
    }

    /// A keeper calls at a random moment, due or not.
    function anyCaller(address who) external {
        vm.prank(who);
        try sky.rebalance(USER) {} catch {}
        _track();
    }

    function _track() internal {
        uint256 f = sky.positionOf(USER).floor;
        if (f > maxFloor) maxFloor = f;
    }

    function equity() external view returns (int256) {
        return venue.accountView(USER, ASSET).equity;
    }

    function leverage() external view returns (uint256) {
        IVenue.AccountView memory a = venue.accountView(USER, ASSET);
        if (a.equity <= 0) return 0;
        uint256 exposure = uint256(a.size < 0 ? -a.size : a.size) * a.markPx / 1e18;
        return exposure * 1e18 / uint256(a.equity);
    }
}

contract InvariantsTest is Test {
    Handler h;
    Skyfloor sky;
    MockVenue venue;

    function setUp() public {
        vm.warp(1_760_000_000);
        venue = new MockVenue();
        sky = new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 5, 3, 0);
        venue.fund(address(0xA11CE), 159, 1000e18);
        venue.setAgent(address(0xA11CE), address(sky), true);
        venue.setMark(159, 40e18);
        venue.setFeeRate(0.0008e18);
        venue.setAsync(true);
        vm.prank(address(0xA11CE));
        sky.open(159, 1, SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: true}));
        h = new Handler(venue, sky);
        targetContract(address(h));
    }

    /// Lock in gains only ever lifts the floor; only the owner's reset can set it lower.
    function invariant_TheFloorNeverFalls() public view {
        assertEq(sky.positionOf(address(0xA11CE)).floor, h.maxFloor());
    }

    /// With the market moving 0.2% at a time and results arriving within a tick, the account stays
    /// above its floor, give or take trading costs.
    function invariant_TheAccountStaysAboveTheFloor() public view {
        assertGe(h.equity(), int256(sky.positionOf(address(0xA11CE)).floor) - 2e18);
    }

    /// Leverage never runs far past the cap.
    function invariant_LeverageStaysNearTheCap() public view {
        assertLe(h.leverage(), 3.8e18);
    }

    /// Repeated or stray results never leave the plan waiting on an order that already settled.
    function invariant_NoOrderWaitsForever() public view {
        Skyfloor.Position memory p = sky.positionOf(address(0xA11CE));
        if (p.pending != 0) assertEq(sky.orderAccount(p.pending), address(0xA11CE));
    }
}
