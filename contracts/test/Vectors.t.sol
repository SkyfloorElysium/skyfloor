// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {SkyfloorMath} from "../src/SkyfloorMath.sol";
import {IVenue} from "../src/IVenue.sol";
import {MockVenue} from "./mocks/MockVenue.sol";

/// Holds the contracts to the simulator: the vectors come from site/sim.js (tools/vectors.mjs).
contract VectorsTest is Test {
    using stdJson for string;

    uint32 constant ASSET = 1;

    function test_DecideMatchesTheSimulator() public view {
        string memory j = vm.readFile("test/vectors/decide.json");
        uint256[] memory equity = j.readUintArray(".equity");
        uint256[] memory floor = j.readUintArray(".floor");
        uint256[] memory top = j.readUintArray(".top");
        int256[] memory exposure = j.readIntArray(".exposure");
        uint256[] memory maxLoss = j.readUintArray(".maxLoss");
        uint256[] memory startLev = j.readUintArray(".startLev");
        uint256[] memory cap = j.readUintArray(".cap");
        uint256[] memory band = j.readUintArray(".band");
        bool[] memory lock = j.readBoolArray(".lock");
        uint256[] memory maxTarget = j.readUintArray(".maxTarget");
        uint256[] memory newFloor = j.readUintArray(".newFloor");
        uint256[] memory newTop = j.readUintArray(".newTop");
        uint256[] memory target = j.readUintArray(".target");
        bool[] memory trade = j.readBoolArray(".trade");
        bool[] memory edge = j.readBoolArray(".edge");
        assertEq(equity.length, 400);

        for (uint256 i = 0; i < equity.length; i++) {
            SkyfloorMath.Plan memory p = SkyfloorMath.Plan(
                uint64(maxLoss[i]), uint64(startLev[i]), uint64(cap[i]), uint64(band[i]), lock[i]
            );
            (uint256 f, uint256 t, uint256 tg, bool tr) =
                SkyfloorMath.decide(int256(equity[i]), floor[i], top[i], exposure[i], p, 10e18, maxTarget[i]);
            string memory at = vm.toString(i);
            assertApproxEqAbs(f, newFloor[i], 1e9, string.concat("floor #", at));
            assertApproxEqAbs(t, newTop[i], 1e9, string.concat("top #", at));
            assertApproxEqAbs(tg, target[i], 1e9 + target[i] / 1e12, string.concat("target #", at));
            if (!edge[i]) assertEq(tr, trade[i], string.concat("trade #", at));
        }
    }

    function test_ReplaysMatchTheSimulator() public {
        string memory j = vm.readFile("test/vectors/replay.json");
        string[] memory cases = j.readStringArray(".cases");
        assertEq(cases.length, 4);
        for (uint256 c = 0; c < cases.length; c++) {
            replay(j, cases[c]);
        }
    }

    function replay(string memory j, string memory id) internal {
        string memory k = string.concat(".", id);
        MockVenue venue = new MockVenue();
        Skyfloor sky = new Skyfloor(venue, j.readUint(".minOrder"), 0.01e18, 0.05e18, 5, 3, 0);
        address user = makeAddr(id);
        venue.fund(user, ASSET, 1000e18);
        venue.setAgent(user, address(sky), true);
        venue.setFeeRate(j.readUint(".feeRate"));

        uint256[] memory prices = j.readUintArray(string.concat(k, ".prices"));
        SkyfloorMath.Plan memory plan = SkyfloorMath.Plan({
            maxLoss: uint64(j.readUint(string.concat(k, ".maxLoss"))),
            startLev: uint64(j.readUint(string.concat(k, ".startLev"))),
            cap: uint64(j.readUint(string.concat(k, ".cap"))),
            band: uint64(j.readUint(".band")),
            lock: j.readBool(string.concat(k, ".lock"))
        });
        venue.setMark(ASSET, prices[0]);
        vm.prank(user);
        sky.open(ASSET, int8(j.readInt(string.concat(k, ".dir"))), plan);

        for (uint256 i = 1; i < prices.length; i++) {
            vm.warp(vm.getBlockTimestamp() + 1);
            venue.setMark(ASSET, prices[i]);
            (bool due,,,) = sky.check(user);
            if (due) sky.rebalance(user);
        }

        IVenue.AccountView memory a = venue.accountView(user, ASSET);
        assertApproxEqRel(uint256(a.equity), j.readUint(string.concat(k, ".end")), 1e9, string.concat(id, ": end"));
        assertApproxEqRel(sky.positionOf(user).floor, j.readUint(string.concat(k, ".floor")), 1e9, string.concat(id, ": floor"));
        assertEq(venue.orders(), j.readUint(string.concat(k, ".trades")), string.concat(id, ": trades"));
    }
}
