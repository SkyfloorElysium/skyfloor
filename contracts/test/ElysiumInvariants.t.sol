// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {ElysiumVenue} from "../src/elysium/ElysiumVenue.sol";
import {MockHyperCore, PrecompileStub, MockLane, MockClock} from "./mocks/MockHyperCore.sol";

/// The same random sequences as the invariant suite on MockVenue, run through ElysiumVenue: orders go
/// out in CoreWriter's encoding rounded to Hyperliquid's lots and ticks, and the lane answers late,
/// twice or never.
contract ElysiumHandler is Test {
    uint32 public constant HYPE = 159;
    address public constant USER = address(0xA11CE);
    MockHyperCore public hc;
    MockLane public lane;
    MockClock public clock;
    ElysiumVenue public venue;
    Skyfloor public sky;
    uint64 public raw = 400_000; // $40
    uint64 public height;
    uint64 public answered; // intents that already reached HyperCore
    uint64 public lastReported;
    uint256 public maxFloor;
    uint256 public moves;

    constructor(MockHyperCore hc_, MockLane lane_, MockClock clock_, ElysiumVenue venue_, Skyfloor sky_) {
        (hc, lane, clock, venue, sky) = (hc_, lane_, clock_, venue_, sky_);
        maxFloor = sky.positionOf(USER).floor;
    }

    /// The fuzzer favours round numbers, so the direction comes from a hash, not the seed's parity.
    function _move(uint256 seed) internal {
        _step(uint256(keccak256(abi.encode(seed, ++moves))) % 2 == 0);
    }

    function _step(bool up) internal {
        raw = up ? raw * 1002 / 1000 : raw * 998 / 1000;
        vm.warp(vm.getBlockTimestamp() + 1);
        hc.setMark(HYPE, raw);
        clock.set(++height, uint64(vm.getBlockTimestamp()) * 1000 + 250);
    }

    function _settleAll() internal {
        for (uint64 n = lane.lastNonce(); answered < n;) {
            lane.settle(++answered);
            lastReported = answered;
        }
    }

    function _keeper() internal {
        (bool due,,,) = sky.check(USER);
        if (due) sky.rebalance(USER);
    }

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

    function slowTick(uint256 seed) external {
        _move(seed);
        _keeper();
        _settleAll();
        _track();
    }

    function lostResult(uint256 seed) external {
        _move(seed);
        for (uint64 n = lane.lastNonce(); answered < n;) {
            lane.settleSilently(++answered);
        }
        _keeper();
        _track();
    }

    function ownerReset(uint256 seed) external {
        _move(seed);
        _settleAll();
        vm.prank(USER);
        try sky.reset(SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: true})) {
            maxFloor = sky.positionOf(USER).floor;
        } catch {}
        _track();
    }

    /// The lane delivers a result it already delivered.
    function repeatResult() external {
        if (lastReported == 0) return;
        lane.report(lastReported, true, 0);
        _track();
    }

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
        return venue.accountView(USER, HYPE).equity;
    }

    function leverage() external view returns (uint256) {
        IVenue.AccountView memory a = venue.accountView(USER, HYPE);
        if (a.equity <= 0) return 0;
        uint256 exposure = uint256(a.size < 0 ? -a.size : a.size) * a.markPx / 1e18;
        return exposure * 1e18 / uint256(a.equity);
    }
}

contract ElysiumInvariantsTest is Test {
    address constant USER = address(0xA11CE);
    ElysiumHandler h;
    Skyfloor sky;
    ElysiumVenue venue;

    function setUp() public {
        vm.warp(1_760_000_000);
        MockHyperCore hc = new MockHyperCore();
        uint8[4] memory kinds = [0x06, 0x0a, 0x0f, 0x13];
        for (uint256 i = 0; i < kinds.length; i++) {
            vm.etch(address(uint160(0x800) + kinds[i]), address(new PrecompileStub(hc, kinds[i])).code);
        }
        MockLane lane = new MockLane(hc);
        MockClock clock = new MockClock();
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        uint32[] memory listed = new uint32[](1);
        listed[0] = 159; // HYPE
        venue = new ElysiumVenue(lane, clock, address(0x800), next, address(0x5161), listed, address(0), 0);
        sky = new Skyfloor(venue, 11e18, 0.01e18, 0.05e18, 5, 3, 0);
        hc.list(159, 2, 400_000);
        hc.fund(USER, 1000e6);
        hc.setFeeRate(0.0008e18);
        clock.set(1, uint64(vm.getBlockTimestamp()) * 1000);
        vm.prank(USER);
        venue.link();
        vm.prank(USER);
        sky.open(159, 1, SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: true}));
        h = new ElysiumHandler(hc, lane, clock, venue, sky);
        targetContract(address(h));
    }

    function invariant_TheFloorNeverFalls() public view {
        assertEq(sky.positionOf(USER).floor, h.maxFloor());
    }

    function invariant_TheAccountStaysAboveTheFloor() public view {
        assertGe(h.equity(), int256(sky.positionOf(USER).floor) - 2e18);
    }

    function invariant_LeverageStaysNearTheCap() public view {
        assertLe(h.leverage(), 3.8e18);
    }

    function invariant_NoOrderWaitsForever() public view {
        Skyfloor.Position memory p = sky.positionOf(USER);
        if (p.pending != 0) assertEq(sky.orderAccount(p.pending), USER);
    }
}
