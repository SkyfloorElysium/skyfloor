// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {ElysiumVenue} from "../src/elysium/ElysiumVenue.sol";
import {ElysiumLink} from "../src/elysium/ElysiumLink.sol";
import {CoreActions} from "../src/elysium/CoreActions.sol";
import {CoreRead} from "../src/elysium/CoreRead.sol";
import {MockHyperCore, PrecompileStub, MockLane, MockClock} from "./mocks/MockHyperCore.sol";

contract ElysiumVenueTest is Test {
    address constant CORE = address(0x800);
    uint32 constant BTC = 0; // szDecimals 5: prices carry 1 decimal on HyperCore
    uint32 constant HYPE = 159; // szDecimals 2: prices carry 4 decimals
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    address constant REGISTRAR = address(0x5161);
    address constant BUILDER = address(0xB1D); // collects Skyfloor's fee
    uint16 constant FEE = 25; // 0.025%, in tenths of a basis point

    MockHyperCore hc;
    MockLane lane;
    MockClock clock;
    ElysiumVenue venue;
    Skyfloor sky;
    uint64 height;

    function setUp() public {
        vm.warp(1_760_000_000);
        hc = new MockHyperCore();
        uint8[4] memory kinds = [0x06, 0x0a, 0x0f, 0x13];
        for (uint256 i = 0; i < kinds.length; i++) {
            vm.etch(address(uint160(CORE) + kinds[i]), address(new PrecompileStub(hc, kinds[i])).code);
        }
        lane = new MockLane(hc);
        clock = new MockClock();
        // The venue serves one trader, fixed at deployment, and the trader takes the venue: deploy the
        // venue for the address Skyfloor will get next.
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        venue = new ElysiumVenue(lane, clock, CORE, next, REGISTRAR, markets(), BUILDER, FEE);
        sky = new Skyfloor(venue, 10e18, 0.01e18, 0.05e18, 5, 3, 0);
        assertEq(address(sky), next);

        hc.list(BTC, 5, 987_654); // $98,765.4
        hc.list(HYPE, 2, 400_000); // $40
        hc.fund(ALICE, 1000e6);
        hc.approveBuilderFee(ALICE, BUILDER, FEE); // as the app asks every account to, on Hyperliquid
        hc.approveBuilderFee(BOB, BUILDER, FEE);
        tick();
    }

    // ---- helpers

    function markets() internal pure returns (uint32[] memory m) {
        m = new uint32[](2);
        (m[0], m[1]) = (BTC, HYPE);
    }

    function tick() internal {
        clock.set(++height, uint64(vm.getBlockTimestamp()) * 1000 + 250);
    }

    function move(uint64 raw) internal {
        vm.warp(vm.getBlockTimestamp() + 1);
        hc.setMark(HYPE, raw);
        tick();
    }

    function balanced() internal pure returns (SkyfloorMath.Plan memory) {
        return SkyfloorMath.Plan({maxLoss: 0.25e18, startLev: 2e18, cap: 3e18, band: 0.2e18, lock: false});
    }

    function linkAlice() internal returns (ElysiumLink) {
        vm.prank(ALICE);
        return venue.link();
    }

    function openAlice() internal {
        linkAlice();
        vm.prank(ALICE);
        sky.open(HYPE, 1, balanced());
    }

    function intent(uint64 nonce) internal view returns (MockLane.Intent memory it) {
        (it.app, it.user, it.asset, it.isBuy, it.limitPx, it.sz, it.reduceOnly, it.tif, it.cloid) = lane.intents(nonce);
    }

    function acct(address account) internal view returns (IVenue.AccountView memory) {
        return venue.accountView(account, HYPE);
    }

    // ---- encoding and units

    function test_LimitOrderBytesMatchCoreWriterLayout() public pure {
        // version 1, action 1, then (asset, isBuy, limitPx, sz, reduceOnly, tif, cloid), each a full word
        bytes memory expected =
            hex"01000001000000000000000000000000000000000000000000000000000000000000009f000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000e33b14e0000000000000000000000000000000000000000000000000000000000754d4c0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000007";
        assertEq(CoreActions.limitOrder(159, true, 38.123e8, 1.23e8, false, CoreActions.TIF_IOC, 7), expected);
    }

    function test_ReadsTheAccountIn18Decimals() public {
        hc.setPosition(BOB, BTC, 150_000); // 1.5 BTC
        hc.fund(BOB, 12_345_678_901 - 150_000 * 987_654); // account value $12,345.678901
        clock.set(7, 1_760_000_000_789);
        IVenue.AccountView memory a = venue.accountView(BOB, BTC);
        assertEq(a.equity, 12_345.678901e18);
        assertEq(a.size, 1.5e18);
        assertEq(a.markPx, 98_765.4e18);
        assertEq(a.time, 1_760_000_000);
    }

    function test_AShortReadsAsANegativeSize() public {
        hc.setPosition(BOB, HYPE, -2_550); // -25.5 HYPE
        assertEq(acct(BOB).size, -25.5e18);
        assertEq(acct(BOB).markPx, 40e18);
    }

    function test_OrdersGoOutInLotsTicksAndCoreUnits() public {
        ElysiumLink l = linkAlice();
        vm.startPrank(address(sky));
        venue.placeOrder(ALICE, HYPE, true, 1.234567891e18, 38.1234567e18, false, 5);
        venue.placeOrder(ALICE, HYPE, false, 1.234567891e18, 38.1234567e18, true, 6);
        venue.placeOrder(ALICE, BTC, true, 0.0123456789e18, 98_765.43e18, false, 9);
        vm.stopPrank();

        MockLane.Intent memory buy = intent(1);
        assertEq(buy.user, ALICE);
        assertEq(buy.asset, HYPE);
        assertTrue(buy.isBuy);
        assertEq(buy.sz, 1.23e8, "down to the 0.01 HYPE lot");
        assertEq(buy.limitPx, 38.123e8, "5 significant figures, rounded down for a buy");
        assertFalse(buy.reduceOnly);
        assertEq(buy.tif, CoreActions.TIF_IOC);
        assertEq(buy.cloid, venue.coreCloid(5));

        MockLane.Intent memory sell = intent(2);
        assertFalse(sell.isBuy);
        assertEq(sell.limitPx, 38.124e8, "rounded up for a sell");
        assertTrue(sell.reduceOnly);

        MockLane.Intent memory btc = intent(3);
        assertEq(btc.sz, 0.01234e8, "down to the 0.00001 BTC lot");
        assertEq(btc.limitPx, 98_765e8, "a whole dollar above $10,000");
        assertEq(btc.app, address(l), "sent by Alice's own link");
        (uint128 cloid, uint8 szDecimals) = venue.orders(address(l), 3);
        assertEq(cloid, 9);
        assertEq(szDecimals, 5);
    }

    function test_AnOrderUnderOneLotIsRefused() public {
        linkAlice();
        vm.prank(address(sky));
        vm.expectRevert(ElysiumVenue.OrderTooSmall.selector);
        venue.placeOrder(ALICE, HYPE, true, 0.009e18, 40e18, false, 1);
    }

    // ---- who may do what

    function test_OnlyTheTraderPlacesOrders() public {
        linkAlice();
        vm.expectRevert(ElysiumVenue.NotTrader.selector);
        venue.placeOrder(ALICE, HYPE, true, 1e18, 40e18, false, 1);
    }

    function test_ALinkIsWhereTheVenueSaysAndBindsOnlyItsOwner() public {
        address expected = venue.linkAddress(ALICE);
        vm.deal(ALICE, 1 ether);
        vm.prank(ALICE);
        ElysiumLink l = venue.link{value: 0.1 ether}();
        assertEq(address(l), expected);
        assertEq(address(venue.linkOf(ALICE)), expected);
        assertEq(l.account(), ALICE);
        assertEq(l.venue(), address(venue));
        assertEq(lane.boundAccount(address(l)), ALICE);
        assertEq(lane.registrarOf(address(l)), REGISTRAR);
        assertEq(lane.escrow(address(l)), 0.1 ether, "HYPE sent along pays for results");
        assertTrue(l.bound());

        vm.prank(ALICE);
        vm.expectRevert(ElysiumVenue.AlreadyLinked.selector);
        venue.link();
        assertTrue(venue.linkAddress(BOB) != expected, "every account gets its own");
    }

    function test_TheAccountMustBeLinked() public {
        assertFalse(venue.isAgent(ALICE, address(sky)));
        vm.prank(address(sky));
        vm.expectRevert(ElysiumVenue.NotLinked.selector);
        venue.placeOrder(ALICE, HYPE, true, 1e18, 40e18, false, 1);

        linkAlice();
        assertTrue(venue.isAgent(ALICE, address(sky)));
        assertFalse(venue.isAgent(ALICE, address(0xBAD)), "only the trader");
        assertFalse(venue.isAgent(BOB, address(sky)), "Bob has no link");
    }

    function test_ALapsedBindingStopsOrdersButNotTheExit() public {
        openAlice();
        lane.settle(1);
        lane.unbind(address(venue.linkOf(ALICE)));
        assertFalse(venue.isAgent(ALICE, address(sky)));
        move(380_000);
        vm.expectRevert(ElysiumVenue.NotBound.selector);
        sky.rebalance(ALICE);
        vm.prank(ALICE);
        sky.close(false); // the plan can always be stopped; the position is then the owner's to manage
        assertFalse(sky.positionOf(ALICE).active);
    }

    function test_OnlyTheOwnerSwitchesTheRegistrar() public {
        ElysiumLink l = linkAlice();
        vm.expectRevert(ElysiumLink.NotAccount.selector);
        l.rebind(address(0xE5E));
        vm.prank(ALICE);
        l.rebind(address(0x0A7));
        assertEq(lane.registrarOf(address(l)), address(0x0A7));
        assertEq(lane.boundAccount(address(l)), ALICE, "still Alice's account");
    }

    function test_OnlyTheVenueSendsThroughALink() public {
        ElysiumLink l = linkAlice();
        vm.expectRevert(ElysiumLink.NotVenue.selector);
        l.send(CoreActions.limitOrder(HYPE, true, 40e8, 1e8, false, CoreActions.TIF_IOC, 0), address(0), 0);
        vm.prank(ALICE);
        vm.expectRevert(ElysiumLink.NotVenue.selector);
        l.send(CoreActions.limitOrder(HYPE, true, 40e8, 1e8, false, CoreActions.TIF_IOC, 0), address(0), 0);
    }

    function test_OnlyTheLaneReportsToALinkAndOnlyTheLinkToTheVenue() public {
        ElysiumLink l = linkAlice();
        vm.expectRevert(ElysiumLink.NotLane.selector);
        l.onIntentResult(1, true, 100);

        vm.expectRevert(ElysiumVenue.NotLink.selector);
        venue.onLinkResult(ALICE, 1, true, 100);
        vm.prank(ALICE);
        vm.expectRevert(ElysiumVenue.NotLink.selector);
        venue.onLinkResult(ALICE, 1, true, 100);

        vm.prank(BOB);
        ElysiumLink bobs = venue.link();
        vm.prank(address(bobs));
        vm.expectRevert(ElysiumVenue.NotLink.selector);
        venue.onLinkResult(ALICE, 1, true, 100); // Bob's link can't report for Alice
    }

    // ---- reads that must fail

    function test_CheckManyAnswersForEveryAccountAndSurvivesOneThatFails() public {
        openAlice();
        lane.settle(1); // Alice's opening order fills
        hc.fund(BOB, 1000e6);
        vm.prank(BOB);
        venue.link();
        vm.prank(BOB);
        sky.open(HYPE, 1, balanced());
        hc.setIsolated(BOB, HYPE, true); // his reading reverts from now on
        move(380_000); // -5%: Alice is due for a trim

        address[] memory list = new address[](3);
        (list[0], list[1], list[2]) = (ALICE, BOB, address(0xCAFE));
        Skyfloor.Check[] memory c = sky.checkMany(list);
        (bool due, uint256 floor, int256 exposure, uint256 target) = sky.check(ALICE);
        assertTrue(c[0].ok && c[0].due && due);
        assertEq(c[0].floor, floor);
        assertEq(c[0].exposure, exposure);
        assertEq(c[0].target, target);
        assertFalse(c[1].ok, "Bob's reading fails, and only his");
        vm.expectRevert(ElysiumVenue.IsolatedMargin.selector);
        sky.check(BOB);
        assertTrue(c[2].ok && !c[2].due, "no plan: ok, nothing to do");
    }

    function test_IsolatedMarginIsRefused() public {
        hc.setIsolated(ALICE, HYPE, true);
        vm.expectRevert(ElysiumVenue.IsolatedMargin.selector);
        venue.accountView(ALICE, HYPE);
    }

    function test_AnUnknownMarketFailsWithoutBurningTheTransaction() public {
        uint32[] memory odd = new uint32[](1);
        odd[0] = 77; // listed here, but HyperCore has no such market
        ElysiumVenue v = new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, odd, address(0), 0);
        vm.expectRevert(abi.encodeWithSelector(CoreRead.ReadFailed.selector, address(uint160(CORE) + 0x0a)));
        v.accountView(ALICE, 77);

        uint256 before = gasleft();
        try v.accountView(ALICE, 77) {} catch {}
        assertLt(before - gasleft(), 150_000, "a bad read costs at most its gas cap");
    }

    function test_OnlyListedMarketsTrade() public {
        hc.list(5, 2, 1_500_000); // SOL at $150: a real market, but not one this venue lists
        assertTrue(venue.listed(HYPE) && venue.listed(BTC) && !venue.listed(5));
        assertEq(venue.markets().length, 2);
        vm.expectRevert(ElysiumVenue.UnsupportedAsset.selector);
        venue.accountView(ALICE, 5);
        linkAlice();
        vm.prank(ALICE);
        vm.expectRevert(ElysiumVenue.UnsupportedAsset.selector);
        sky.open(5, 1, balanced());

        uint32[] memory none = new uint32[](0);
        vm.expectRevert();
        new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, none, address(0), 0);
        uint32[] memory spot = new uint32[](1);
        spot[0] = 10_000; // spot pairs and builder perps start here
        vm.expectRevert(ElysiumVenue.UnsupportedAsset.selector);
        new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, spot, address(0), 0);
    }

    // ---- results

    function test_ResultsReachTheTraderOnce() public {
        openAlice();
        MockLane.Intent memory first = intent(1);
        assertEq(first.sz, 50e8, "$2,000 of HYPE at $40");
        assertEq(first.limitPx, 40.4e8, "1% past the mark");
        assertEq(sky.positionOf(ALICE).pending, 1);

        vm.expectEmit(true, true, false, true, address(sky));
        emit Skyfloor.OrderSettled(ALICE, 1, true, 50e18);
        lane.settle(1);
        assertEq(sky.positionOf(ALICE).pending, 0);
        assertEq(acct(ALICE).size, 50e18);
        assertEq(acct(ALICE).equity, 999.5e18, "less Skyfloor's 0.025% of the $2,000 bought");

        vm.recordLogs();
        lane.report(1, true, 5_000); // the lane repeats itself
        assertEq(vm.getRecordedLogs().length, 0, "a repeated result is ignored");
    }

    function test_ARejectedOrderIsReportedAsNotOk() public {
        openAlice();
        hc.setMark(HYPE, 410_000); // $41: past the $40.40 buy limit before the order lands
        vm.expectEmit(true, true, false, true, address(sky));
        emit Skyfloor.OrderSettled(ALICE, 1, false, 0);
        lane.settle(1);
        assertEq(acct(ALICE).size, 0);
    }

    // ---- Skyfloor's fee: a Hyperliquid builder code on every order

    function test_EveryOrderCarriesSkyfloorsBuilderCode() public {
        openAlice();
        assertEq(lane.builderOf(1), BUILDER);
        assertEq(lane.builderFeeOf(1), FEE);
        int256 before = hc.cash(ALICE);
        lane.settle(1);
        // the plan's first order buys $2,000 of HYPE at $40: 0.025% of it is $0.50
        assertEq(hc.builderEarned(BUILDER), 0.5e6);
        assertEq(before - hc.cash(ALICE), 2000.5e6, "the position, and the fee on top");
    }

    function test_AnOrderWhoseFeeTheAccountHasNotApprovedIsRefused() public {
        hc.approveBuilderFee(ALICE, BUILDER, FEE - 1); // less than Skyfloor charges, or revoked
        openAlice();
        vm.expectEmit(true, true, false, true, address(sky));
        emit Skyfloor.OrderSettled(ALICE, 1, false, 0);
        lane.settle(1);
        assertEq(acct(ALICE).size, 0);
        assertEq(hc.builderEarned(BUILDER), 0);
    }

    function test_WithoutABuilderOrdersGoOutPlain() public {
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        ElysiumVenue plain = new ElysiumVenue(lane, clock, CORE, next, REGISTRAR, markets(), address(0), 0);
        Skyfloor s = new Skyfloor(plain, 10e18, 0.01e18, 0.05e18, 5, 3, 0);
        hc.approveBuilderFee(ALICE, BUILDER, 0);
        vm.startPrank(ALICE);
        plain.link();
        s.open(HYPE, 1, balanced());
        vm.stopPrank();
        uint64 n = lane.lastNonce();
        assertEq(lane.builderOf(n), address(0));
        lane.settle(n);
        assertGt(plain.accountView(ALICE, HYPE).size, 0, "filled with no approval needed");
        assertEq(hc.builderEarned(BUILDER), 0);
    }

    function test_ABuilderAndItsFeeComeTogetherUpToHyperliquidsCap() public {
        assertEq(venue.builder(), BUILDER);
        assertEq(venue.builderFee(), FEE);
        vm.expectRevert(ElysiumVenue.BadBuilderFee.selector);
        new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, markets(), BUILDER, 101);
        vm.expectRevert(ElysiumVenue.BadBuilderFee.selector);
        new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, markets(), BUILDER, 0);
        vm.expectRevert(ElysiumVenue.BadBuilderFee.selector);
        new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, markets(), address(0), FEE);
        assertEq(new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, markets(), BUILDER, 100).builderFee(), 100);
    }

    function test_AReadingFromTheSameSecondAsTheFillIsRefused() public {
        openAlice();
        lane.settle(1);
        hc.setMark(HYPE, 380_000);
        tick(); // a new HyperCore block, but still the second the fill was reported in
        vm.expectRevert(Skyfloor.ReadingBeforeLastOrder.selector);
        sky.rebalance(ALICE);
        move(380_000);
        assertTrue(sky.rebalance(ALICE));
    }

    function test_ALostResultFallsBackOnTheTimeout() public {
        openAlice();
        lane.settleSilently(1);
        move(380_000);
        (bool due,,,) = sky.check(ALICE);
        assertFalse(due, "still waiting for the first result");
        vm.warp(vm.getBlockTimestamp() + 3);
        tick();
        assertTrue(sky.rebalance(ALICE), "trims from the filled position");
        lane.settle(2);
        lane.report(1, true, 5_000); // the lost result turns up late
        assertEq(sky.positionOf(ALICE).pending, 0);
        // 8 times the cushion: $999.50 after the fee, less $100 lost, over the $750 floor
        assertApproxEqAbs(uint256(acct(ALICE).size) * 38, 1196e18, 0.38e18, "$1,196, within one lot");
    }

    function test_AnyoneCanTopUpALinksResults() public {
        ElysiumLink l = linkAlice();
        l.fundResults{value: 1 ether}();
        assertEq(lane.escrow(address(l)), 1 ether);
    }

    function test_CoreCloidsAreUniquePerVenue() public {
        ElysiumVenue other = new ElysiumVenue(lane, clock, CORE, address(1), REGISTRAR, markets(), BUILDER, FEE);
        assertTrue(venue.coreCloid(1) != other.coreCloid(1));
        assertTrue(venue.coreCloid(1) != venue.coreCloid(2));
        assertEq(venue.coreCloid(1), venue.coreCloid(1));
    }

    // ---- the whole loop

    function test_APlanHoldsItsFloorThroughTheLane() public {
        hc.setFeeRate(0.00045e18); // Hyperliquid's base taker fee
        openAlice();
        lane.settle(1);
        uint64 raw = 400_000;
        uint256 orders = 1;
        for (uint256 i = 0; i < 400 && raw > 150_000; i++) {
            raw = raw * 998 / 1000; // -0.2% a step
            move(raw);
            (bool due,,,) = sky.check(ALICE);
            if (!due) continue;
            sky.rebalance(ALICE);
            lane.settle(lane.lastNonce());
            orders++;
        }
        assertEq(acct(ALICE).size, 0, "the position is closed");
        assertGe(acct(ALICE).equity, 750e18, "never below the floor, fees included");
        assertLt(acct(ALICE).equity, 760e18);
        assertEq(orders, lane.lastNonce());

        vm.prank(ALICE);
        sky.close(false);
        assertFalse(sky.positionOf(ALICE).active);
    }

    function test_StopAndSellClosesThroughTheLane() public {
        openAlice();
        lane.settle(1);
        move(420_000);
        vm.prank(ALICE);
        sky.close(true);
        MockLane.Intent memory flat = intent(2);
        assertFalse(flat.isBuy);
        assertTrue(flat.reduceOnly);
        assertEq(flat.sz, 50e8);
        assertEq(flat.limitPx, 39.9e8, "5% under $42, so it fills in a fall");
        lane.settle(2);
        assertEq(acct(ALICE).size, 0);
        assertEq(acct(ALICE).equity, 1098.975e18, "$100 made, less the fee on $2,000 in and $2,100 out");
    }
}
