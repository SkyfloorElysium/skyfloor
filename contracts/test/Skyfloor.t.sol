// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {MockVenue} from "./mocks/MockVenue.sol";

contract SkyfloorTest is Test {
    uint32 constant HYPE = 159;
    address constant ALICE = address(0xA11CE);
    MockVenue venue;
    Skyfloor sky;

    function setUp() public {
        vm.warp(1_760_000_000);
        venue = new MockVenue();
        sky = new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 5, 3, 0);
        venue.fund(ALICE, HYPE, 1000e18);
        venue.setAgent(ALICE, address(sky), true);
        venue.setMark(HYPE, 40e18);
    }

    function balanced(bool lock) internal pure returns (SkyfloorMath.Plan memory) {
        return SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: lock});
    }

    function openAlice(int8 dir, bool lock) internal {
        vm.prank(ALICE);
        sky.open(HYPE, dir, balanced(lock));
    }

    function equity() internal view returns (int256) {
        return venue.accountView(ALICE, HYPE).equity;
    }

    function size() internal view returns (int256) {
        return venue.accountView(ALICE, HYPE).size;
    }

    function move(uint256 px) internal {
        vm.warp(vm.getBlockTimestamp() + 1);
        venue.setMark(HYPE, px);
    }

    function test_OpenEntersAtStartingLeverage() public {
        openAlice(1, false);
        assertEq(size(), 50e18); // $2,000 of HYPE at $40
        Skyfloor.Position memory p = sky.positionOf(ALICE);
        assertEq(p.floor, 750e18);
        assertEq(p.top, 1000e18);
        assertTrue(p.active);
        assertEq(p.pending, 0); // the mock answered at once
    }

    function test_DropTrimsThePositionToEightTimesTheCushion() public {
        openAlice(1, false);
        move(38e18); // -5%: the account is worth $900, the cushion $150
        (bool due,,, uint256 target) = sky.check(ALICE);
        assertTrue(due);
        assertEq(target, 1200e18);
        assertTrue(sky.rebalance(ALICE));
        assertApproxEqRel(uint256(size()) * 38, 1200e18, 1e9);
    }

    function test_TheBetaLimitCapsThePositionAndStillCutsRisk() public {
        Skyfloor capped = new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 5, 3, 1500e18);
        venue.setAgent(ALICE, address(capped), true);
        vm.prank(ALICE);
        capped.open(HYPE, 1, balanced(false)); // the rule wants $2,000; the deployment allows $1,500
        assertEq(size(), 37.5e18, "$1,500 of HYPE at $40");

        move(44e18); // +10%: the rule wants $3,000 or more, the limit still says $1,500
        (bool due,,, uint256 target) = capped.check(ALICE);
        assertEq(target, 1500e18);
        assertFalse(due, "at the limit, nothing to add, and no keeper is called for nothing");
        assertFalse(capped.rebalance(ALICE));

        move(36e18); // the cushion shrinks below what the limit allows: trims work as before
        (due,,, target) = capped.check(ALICE);
        assertTrue(due);
        assertLt(target, 1500e18);
        assertTrue(capped.rebalance(ALICE));
        assertApproxEqRel(uint256(size()) * 36, target, 1e9);
    }

    function test_TheBetaLimitCanNotSitBelowTheSmallestOrder() public {
        vm.expectRevert();
        new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 5, 3, 5e18);
    }

    function test_SmallMoveStaysInsideTheBand() public {
        openAlice(1, false);
        move(40.2e18);
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due);
        assertFalse(sky.rebalance(ALICE));
        assertEq(venue.orders(), 1);
    }

    function test_ACrashInSmallStepsEndsAboveTheFloor() public {
        openAlice(1, false);
        uint256 px = 40e18;
        for (uint256 i = 0; i < 400 && px > 15e18; i++) {
            px = px * 998 / 1000;
            move(px);
            (bool due,,,) = sky.check(ALICE);
            if (due) sky.rebalance(ALICE);
        }
        assertEq(size(), 0, "the position is closed");
        assertGe(equity(), 750e18, "never below the floor");
        assertLt(equity(), 760e18);
    }

    function test_AGapBetweenChecksCanBreakTheFloor() public {
        openAlice(1, false);
        move(28e18); // -30% before anyone reacts
        assertLt(equity(), 750e18);
        sky.rebalance(ALICE);
        assertEq(size(), 0);
    }

    function test_LockingGainsLiftsTheFloor() public {
        openAlice(1, true);
        move(44e18); // +10%: $1,200
        vm.expectEmit(true, false, false, true);
        emit Skyfloor.FloorRaised(ALICE, 900e18);
        sky.rebalance(ALICE);
        assertEq(sky.positionOf(ALICE).floor, 900e18);
        assertEq(sky.positionOf(ALICE).top, 1200e18);
    }

    function test_FloorStaysPutWithoutLock() public {
        openAlice(1, false);
        move(44e18);
        sky.rebalance(ALICE);
        assertEq(sky.positionOf(ALICE).floor, 750e18);
        assertApproxEqRel(uint256(size()) * 44, 3600e18, 1e9); // capped at 3x of $1,200
    }

    function test_AShortPlanSellsToOpenAndBuysBackWhenSqueezed() public {
        openAlice(-1, false);
        assertEq(size(), -50e18);
        move(42e18); // +5% hurts the short: $900, cushion $150
        assertTrue(sky.rebalance(ALICE));
        assertApproxEqRel(uint256(-size()) * 42, 1200e18, 1e9);
    }

    function test_APendingOrderBlocksUntilItSettlesOrTimesOut() public {
        venue.setAsync(true);
        openAlice(1, false);
        assertEq(size(), 0);
        venue.settle(0);
        assertEq(size(), 50e18);

        move(38e18);
        sky.rebalance(ALICE);
        move(36e18);
        vm.expectRevert(Skyfloor.OrderPending.selector);
        sky.rebalance(ALICE);
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due);

        vm.warp(vm.getBlockTimestamp() + 3);
        venue.setMark(HYPE, 36e18);
        sky.rebalance(ALICE); // the silent order no longer blocks
        assertEq(venue.queued(), 3);
    }

    function test_ALateResultDoesNotClearANewerOrder() public {
        venue.setAsync(true);
        openAlice(1, false);
        venue.settle(0);
        move(38e18);
        sky.rebalance(ALICE); // order 2, never answered in time
        vm.warp(vm.getBlockTimestamp() + 4);
        venue.setMark(HYPE, 37e18);
        sky.rebalance(ALICE); // order 3
        venue.settle(1); // order 2 answers late
        assertEq(sky.positionOf(ALICE).pending, 3);
    }

    function test_AReadingFromBeforeTheFillIsRefused() public {
        venue.setAsync(true);
        openAlice(1, false);
        vm.warp(vm.getBlockTimestamp() + 1);
        venue.settle(0); // the opening order fills at $40, and its result arrives now
        venue.setMark(HYPE, 38e18); // a reading stamped in the same second can't prove it is after the fill
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due, "the latest reading may predate the fill");
        vm.expectRevert(Skyfloor.ReadingBeforeLastOrder.selector);
        sky.rebalance(ALICE);
        move(38e18); // a reading from after the fill
        (due,,,) = sky.check(ALICE);
        assertTrue(due);
        assertTrue(sky.rebalance(ALICE));
    }

    function test_DuplicateOrUnknownResultsAreIgnored() public {
        venue.setAsync(true);
        openAlice(1, false);
        vm.startPrank(address(venue));
        sky.onOrderResult(1, true, 50e18);
        sky.onOrderResult(1, true, 50e18); // the same result twice
        sky.onOrderResult(77, true, 1e18); // an order Skyfloor never sent
        vm.stopPrank();
        assertEq(sky.positionOf(ALICE).pending, 0);
    }

    function test_OrdersThatCutRiskMayFillFurtherFromTheMark() public {
        venue.setAsync(true);
        openAlice(1, false);
        venue.settle(0);
        move(38e18);
        sky.rebalance(ALICE); // trims: a reduce-only sell priced from $38
        venue.setMark(HYPE, 36.86e18); // 3% lower by the time it lands
        venue.settle(1);
        assertApproxEqRel(uint256(size()), uint256(1200e18) * 1e18 / 38e18, 1e9, "the trim filled");

        move(41e18); // the price runs back up: now an add is due
        assertTrue(sky.rebalance(ALICE));
        venue.setMark(HYPE, 42.23e18); // 3% higher by the time it lands
        int256 before = size();
        venue.settle(2);
        assertEq(size(), before, "an add does not chase the price past 1%");
    }

    function test_ResetReArmsAPlanThatLanded() public {
        openAlice(1, false);
        uint256 px = 40e18;
        for (uint256 i = 0; i < 400 && size() != 0; i++) {
            px = px * 998 / 1000;
            move(px);
            (bool due,,,) = sky.check(ALICE);
            if (due) sky.rebalance(ALICE);
        }
        assertEq(size(), 0, "landed");
        int256 e = equity();
        move(px);
        vm.prank(ALICE);
        sky.reset(balanced(false));
        Skyfloor.Position memory p = sky.positionOf(ALICE);
        assertEq(p.floor, uint256(e) * 75 / 100);
        assertApproxEqRel(uint256(size()) * px / 1e18, uint256(e) * 2, 1e9, "back at 2x");
    }

    function test_ResetTakesNewSettingsFromTodaysValue() public {
        openAlice(1, false);
        move(44e18); // the account is now worth $1,200
        vm.prank(ALICE);
        sky.reset(SkyfloorMath.Plan({maxLoss: 0.35e18, startLev: 3e18, cap: 5e18, band: 0.2e18, lock: true}));
        Skyfloor.Position memory p = sky.positionOf(ALICE);
        assertEq(p.floor, 780e18);
        assertEq(p.top, 1200e18);
        assertTrue(p.plan.lock);
        assertApproxEqRel(uint256(size()) * 44, 3600e18, 1e9, "3x of $1,200");
    }

    function test_ResetFollowsADeposit() public {
        openAlice(1, false);
        venue.fund(ALICE, HYPE, 1000e18); // the owner adds $1,000
        move(40e18);
        vm.prank(ALICE);
        sky.reset(balanced(false));
        assertEq(sky.positionOf(ALICE).floor, 1500e18);
        assertApproxEqRel(uint256(size()) * 40, 4000e18, 1e9);
    }

    function test_ResetWaitsForAPendingOrderAndNeedsAPlan() public {
        venue.setAsync(true);
        openAlice(1, false);
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.OrderPending.selector);
        sky.reset(balanced(false));
        vm.prank(address(0xB0B));
        vm.expectRevert(Skyfloor.NotOpen.selector);
        sky.reset(balanced(false));
    }

    function test_StaleReadingsAreRefused() public {
        openAlice(1, false);
        vm.warp(vm.getBlockTimestamp() + 6);
        vm.expectRevert(Skyfloor.StaleReading.selector);
        sky.rebalance(ALICE);
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due);
    }

    function test_OnlyTheVenueReportsResults() public {
        vm.expectRevert(Skyfloor.NotVenue.selector);
        sky.onOrderResult(1, true, 1);
    }

    function test_OpeningNeedsTheAgentApproval() public {
        venue.setAgent(ALICE, address(sky), false);
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.NotAgent.selector);
        sky.open(HYPE, 1, balanced(false));
    }

    function test_OnePlanPerAccount() public {
        openAlice(1, false);
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.AlreadyOpen.selector);
        sky.open(HYPE, 1, balanced(false));
    }

    function test_OpeningNeedsAnEmptyPosition() public {
        venue.setAgent(ALICE, address(this), true);
        venue.placeOrder(ALICE, HYPE, true, 1e18, 41e18, false, 99);
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.PositionNotEmpty.selector);
        sky.open(HYPE, 1, balanced(false));
    }

    function onOrderResult(uint128, bool, int256) external {}

    function test_BadPlansAreRefused() public {
        SkyfloorMath.Plan[6] memory bad = [
            SkyfloorMath.Plan(0.005e18, 2e18, 3e18, 0.2e18, false), // floor too close
            SkyfloorMath.Plan(0.95e18, 2e18, 3e18, 0.2e18, false), // floor too low
            SkyfloorMath.Plan(0.25e18, 4e18, 3e18, 0.2e18, false), // cap below start
            SkyfloorMath.Plan(0.25e18, 2e18, 16e18, 0.2e18, false), // cap above 15x
            SkyfloorMath.Plan(0.05e18, 3e18, 3e18, 0.2e18, false), // multiplier 60
            SkyfloorMath.Plan(0.25e18, 2e18, 3e18, 0.6e18, false) // band too wide
        ];
        for (uint256 i = 0; i < bad.length; i++) {
            vm.prank(ALICE);
            vm.expectRevert(Skyfloor.BadPlan.selector);
            sky.open(HYPE, 1, bad[i]);
        }
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.BadPlan.selector);
        sky.open(HYPE, 0, balanced(false));
    }

    function test_ClosingWithFlattenSellsEverything() public {
        openAlice(1, false);
        vm.prank(ALICE);
        sky.close(true);
        assertEq(size(), 0);
        assertFalse(sky.positionOf(ALICE).active);
        vm.expectRevert(Skyfloor.NotOpen.selector);
        sky.rebalance(ALICE);
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due);
    }

    function test_ClosingWithoutFlattenLeavesThePosition() public {
        openAlice(1, false);
        vm.prank(ALICE);
        sky.close(false);
        assertEq(size(), 50e18);
    }

    function test_APositionOpenedByHandInTheWrongDirectionIsTurnedAround() public {
        openAlice(1, false);
        venue.setAgent(ALICE, address(this), true);
        venue.placeOrder(ALICE, HYPE, false, 80e18, 39e18, false, 99); // someone sells 80 by hand
        assertEq(size(), -30e18);
        move(40e18);
        assertTrue(sky.rebalance(ALICE));
        assertGt(size(), 0);
    }

    /// The floor holds on any path that moves at most 0.2% between two checks.
    function testFuzz_TheFloorHoldsWhenSkyfloorReactsToEveryMove(uint256 seed, bool lock, bool short) public {
        venue.setFeeRate(0.0008e18);
        openAlice(short ? int8(-1) : int8(1), lock);
        uint256 px = 40e18;
        for (uint256 i = 0; i < 300; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            px = seed % 2 == 0 ? px * 1002 / 1000 : px * 998 / 1000;
            move(px);
            (bool due,,,) = sky.check(ALICE);
            if (due) sky.rebalance(ALICE);
            assertGe(equity(), int256(sky.positionOf(ALICE).floor) - 1e18);
        }
    }
}
