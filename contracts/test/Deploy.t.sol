// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {DeployDemo} from "../script/DeployDemo.s.sol";
import {DemoVenue} from "../src/demo/DemoVenue.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {ElysiumVenue} from "../src/elysium/ElysiumVenue.sol";

contract DeployTest is Test {
    function test_DeploysAVenueFixedToTheSkyfloorAfterIt() public {
        vm.setEnv("ELYSIUM_LANE", vm.toString(address(0x1A1E)));
        vm.setEnv("ELYSIUM_DATA", vm.toString(address(0xDA7A)));
        vm.setEnv("ELYSIUM_REGISTRAR", vm.toString(address(0x5161)));
        vm.setEnv("SKYFLOOR_MARKETS", "0,1,5,159");
        Skyfloor sky = new Deploy().run();
        ElysiumVenue venue = ElysiumVenue(address(sky.venue()));
        assertEq(venue.trader(), address(sky));
        assertEq(address(venue.lane()), address(0x1A1E));
        assertEq(address(venue.data()), address(0xDA7A));
        assertEq(venue.core(), address(0x800));
        assertEq(venue.registrar(), address(0x5161));
        assertTrue(venue.listed(159) && venue.listed(0) && !venue.listed(2));
        assertEq(venue.markets().length, 4);
        assertEq(sky.minOrder(), 11e18);
        assertEq(sky.orderTimeout(), 3);
        assertEq(sky.maxExposure(), 10_000e18, "the beta's position limit");
        assertEq(venue.builder(), address(0), "no builder named, no fee");
        assertEq(venue.builderFee(), 0);

        // Skyfloor's fee: a builder code at 0.025% unless the fee is given (one test, as tests share the environment)
        vm.setEnv("SKYFLOOR_BUILDER", vm.toString(address(0xB1D)));
        venue = ElysiumVenue(address(new Deploy().run().venue()));
        assertEq(venue.builder(), address(0xB1D));
        assertEq(venue.builderFee(), 25);
        vm.setEnv("SKYFLOOR_BUILDER_FEE", "101");
        Deploy d = new Deploy();
        vm.expectRevert("SKYFLOOR_BUILDER_FEE: at most 100, 0.1%");
        d.run();
        vm.setEnv("SKYFLOOR_BUILDER_FEE", "10");
        assertEq(ElysiumVenue(address(new Deploy().run().venue())).builderFee(), 10);
    }

    function test_DeploysTheDemoOnTestMoneyWithTheRealRule() public {
        vm.setEnv("DEMO_FEEDER", vm.toString(address(0xFEED)));
        Skyfloor sky = new DeployDemo().run();
        DemoVenue venue = DemoVenue(address(sky.venue()));
        assertEq(venue.feeder(), address(0xFEED));
        assertEq(venue.feeRate(), 0.0007e18, "Hyperliquid's taker fee and Skyfloor's");
        assertEq(sky.maxAge(), 60);
        assertEq(sky.maxExposure(), 10_000e18);
        assertEq(sky.minOrder(), 11e18);
    }
}
