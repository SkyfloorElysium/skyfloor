// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {IVenue} from "../src/IVenue.sol";

/// Deploys Skyfloor against a venue adapter. Settings come from the environment; the key comes from
/// forge's own options (--account or --ledger), never from this file:
///   SKYFLOOR_VENUE            the IVenue adapter for Elysium's HyperCore lane (required)
///   SKYFLOOR_MIN_ORDER        smallest order in USD, 18 decimals (default 10e18, Hyperliquid's minimum)
///   SKYFLOOR_SLIPPAGE         limit distance for orders that add risk (default 0.01e18)
///   SKYFLOOR_PROTECT_SLIPPAGE limit distance for orders that cut risk (default 0.05e18)
///   SKYFLOOR_MAX_AGE          seconds a Hyperliquid reading may lag (default 5)
///   SKYFLOOR_ORDER_TIMEOUT    seconds an unanswered order blocks the next one (default 3)
/// forge script script/Deploy.s.sol --rpc-url $ELYSIUM_RPC_URL --account deployer --broadcast
contract Deploy is Script {
    function run() external returns (Skyfloor sky) {
        IVenue venue = IVenue(vm.envAddress("SKYFLOOR_VENUE"));
        uint256 minOrder = vm.envOr("SKYFLOOR_MIN_ORDER", uint256(10e18));
        uint256 slippage = vm.envOr("SKYFLOOR_SLIPPAGE", uint256(0.01e18));
        uint256 protect = vm.envOr("SKYFLOOR_PROTECT_SLIPPAGE", uint256(0.05e18));
        uint256 maxAge = vm.envOr("SKYFLOOR_MAX_AGE", uint256(5));
        uint256 timeout = vm.envOr("SKYFLOOR_ORDER_TIMEOUT", uint256(3));
        vm.startBroadcast();
        sky = new Skyfloor(venue, minOrder, slippage, protect, maxAge, timeout);
        vm.stopBroadcast();
        console.log("Skyfloor deployed at", address(sky));
    }
}
