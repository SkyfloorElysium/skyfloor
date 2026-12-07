// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {DemoVenue} from "../src/demo/DemoVenue.sol";

/// Deploys the public demo: a DemoVenue (test money, prices posted by a feeder) and a Skyfloor on it,
/// with the same rule and limits as the real one. Readings may be a minute old, since the feeder posts
/// on a move or every 20 seconds rather than every block. The key comes from forge's own options, or
/// from DEPLOYER_KEY when ops/setup.sh deploys from a server:
///   DEMO_FEEDER   the address the price feeder signs with (keeper/src/feeder-main.js)
///   DEMO_FEE      fee per dollar traded (default 0.0007e18: Hyperliquid's 0.045% base taker fee and
///                 Skyfloor's own 0.025%, what a trade on the real thing pays)
///   DEPLOYER_KEY  optional: the key to deploy with, instead of --account or --private-key
/// forge script script/DeployDemo.s.sol --rpc-url $ELYSIUM_RPC_URL --account deployer --broadcast
contract DeployDemo is Script {
    function run() external returns (Skyfloor sky) {
        address feeder = vm.envAddress("DEMO_FEEDER");
        uint256 fee = vm.envOr("DEMO_FEE", uint256(0.0007e18));
        uint256 key = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (key != 0) vm.startBroadcast(key);
        else vm.startBroadcast();
        DemoVenue venue = new DemoVenue(feeder, fee);
        sky = new Skyfloor(venue, 11e18, 0.01e18, 0.05e18, 60, 3, 10_000e18);
        vm.stopBroadcast();
        console.log("DemoVenue deployed at", address(venue));
        console.log("Skyfloor (demo) deployed at", address(sky));
    }
}
