// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {DemoVenue} from "../src/demo/DemoVenue.sol";

contract DemoVenueTest is Test {
    address constant FEEDER = address(0xFEED);
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    uint32 constant HYPE = 159;
    uint32 constant BTC = 0;

    DemoVenue venue;
    Skyfloor sky;

    function setUp() public {
        vm.warp(1_800_000_000);
        venue = new DemoVenue(FEEDER, 0.00045e18);
        sky = new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 60, 3, 10_000e18);
        post(HYPE, 40e18);
    }

    function post(uint32 asset, uint256 px) internal {
        uint32[] memory a = new uint32[](1);
        uint256[] memory p = new uint256[](1);
        (a[0], p[0]) = (asset, px);
        vm.prank(FEEDER);
        venue.setMarks(a, p);
    }

    function balanced() internal pure returns (SkyfloorMath.Plan memory) {
        return SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: false});
    }

    function test_OnlyTheFeederPostsPrices() public {
        uint32[] memory a = new uint32[](1);
        uint256[] memory p = new uint256[](1);
        (a[0], p[0]) = (HYPE, 1e18);
        vm.prank(ALICE);
        vm.expectRevert(DemoVenue.NotFeeder.selector);
        venue.setMarks(a, p);
        p[0] = 0;
        vm.prank(FEEDER);
        vm.expectRevert(DemoVenue.BadPrices.selector);
        venue.setMarks(a, p);
        vm.warp(block.timestamp + 7);
        post(HYPE, 41e18);
        assertEq(venue.mark(HYPE), 41e18);
        assertEq(venue.time(), block.timestamp);
    }

    function test_TheFaucetGivesYourOwnAccountTestMoneyUpToALimit() public {
        vm.prank(BOB);
        vm.expectRevert(DemoVenue.NotYours.selector);
        venue.fund(ALICE, HYPE, 1000e18);
        vm.startPrank(ALICE);
        vm.expectRevert(DemoVenue.NotListed.selector);
        venue.fund(ALICE, BTC, 1000e18);
        vm.expectRevert(DemoVenue.FaucetLimit.selector);
        venue.fund(ALICE, HYPE, 1001e18);
        for (uint256 i = 0; i < 10; i++) venue.fund(ALICE, HYPE, 1000e18);
        vm.expectRevert(DemoVenue.FaucetLimit.selector);
        venue.fund(ALICE, HYPE, 1e18);
        vm.stopPrank();
        assertEq(venue.accountView(ALICE, HYPE).equity, 10_000e18);
    }

    function test_OnlyYouLetSkyfloorTradeYourAccount() public {
        vm.prank(BOB);
        vm.expectRevert(DemoVenue.NotYours.selector);
        venue.setAgent(ALICE, address(sky), true);
        vm.prank(ALICE);
        venue.fund(ALICE, HYPE, 1000e18);
        vm.prank(ALICE);
        vm.expectRevert(); // Skyfloor isn't her agent
        sky.open(HYPE, 1, balanced());
        vm.expectRevert(DemoVenue.NotAgent.selector);
        venue.placeOrder(ALICE, HYPE, true, 1e18, 41e18, false, 1);
    }

    function test_APlanRunsOnTestMoneyAndPaysTheFee() public {
        vm.startPrank(ALICE);
        venue.fund(ALICE, HYPE, 1000e18);
        venue.setAgent(ALICE, address(sky), true);
        sky.open(HYPE, 1, balanced());
        vm.stopPrank();
        IVenue.AccountView memory a = venue.accountView(ALICE, HYPE);
        assertEq(a.size, 50e18, "$2,000 of HYPE at $40");
        assertEq(a.equity, 1000e18 - 0.9e18, "less 0.045% of $2,000");

        vm.warp(block.timestamp + 5);
        post(HYPE, 36e18); // -10%: the cushion shrinks, Skyfloor sells
        (bool due,,,) = sky.check(ALICE);
        assertTrue(due);
        assertTrue(sky.rebalance(ALICE));
        a = venue.accountView(ALICE, HYPE);
        assertLt(a.size, 50e18);
        assertGt(a.equity, 750e18, "above the floor");

        vm.prank(ALICE);
        sky.close(true);
        assertEq(venue.accountView(ALICE, HYPE).size, 0, "stop and sell: nothing left");
    }

    function test_AMarketWithoutPricesCanNotOpen() public {
        vm.prank(ALICE);
        venue.setAgent(ALICE, address(sky), true);
        vm.prank(ALICE);
        vm.expectRevert(Skyfloor.NoPrice.selector);
        sky.open(BTC, 1, balanced());
    }
}
