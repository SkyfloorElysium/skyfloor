// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {Skyfloor} from "../src/Skyfloor.sol";
import {IVenue} from "../src/IVenue.sol";
import {ElysiumVenue} from "../src/elysium/ElysiumVenue.sol";
import {IElysiumLane, IElysiumData} from "../src/elysium/IElysiumLane.sol";

/// Deploys Skyfloor. Unless SKYFLOOR_VENUE names an existing adapter, an ElysiumVenue goes out first,
/// fixed to the Skyfloor deployed right after it. Settings come from the environment; the key comes
/// from forge's own options (--account or --ledger), never from this file:
///   SKYFLOOR_VENUE            an existing IVenue adapter (optional)
///   ELYSIUM_LANE              Elysium's trading lane, the ElysiumCoreWriter predeploy (without SKYFLOOR_VENUE)
///   ELYSIUM_DATA              what stamps HyperCore data with its block (without SKYFLOOR_VENUE)
///   ELYSIUM_REGISTRAR         who signs intents for new links: Kinetiq's signing service or your own (without SKYFLOOR_VENUE)
///   ELYSIUM_CORE              base address of the HyperCore read precompiles (default 0x...0800)
///   SKYFLOOR_MARKETS          HyperCore asset ids the venue may trade, comma-separated, deep markets only;
///                             on mainnet BTC 0, ETH 1, SOL 5, HYPE 159 (without SKYFLOOR_VENUE; no default)
///   SKYFLOOR_BUILDER          collects Skyfloor's fee on every fill, as a Hyperliquid builder code; it needs
///                             100 USDC on Hyperliquid to collect (optional: without it there is no fee;
///                             without SKYFLOOR_VENUE)
///   SKYFLOOR_BUILDER_FEE      that fee in tenths of a basis point (default 25: 0.025%; at most 100, Hyperliquid's
///                             cap on perps)
///   SKYFLOOR_MIN_ORDER        smallest order in USD, 18 decimals (default 11e18: Hyperliquid's $10
///                             minimum, plus room for rounding down to the lot)
///   SKYFLOOR_SLIPPAGE         limit distance for orders that add risk (default 0.01e18)
///   SKYFLOOR_PROTECT_SLIPPAGE limit distance for orders that cut risk (default 0.05e18)
///   SKYFLOOR_MAX_AGE          seconds a Hyperliquid reading may lag (default 5)
///   SKYFLOOR_ORDER_TIMEOUT    seconds an unanswered order blocks the next one (default 3)
///   SKYFLOOR_MAX_EXPOSURE     largest position for any account, USD, 18 decimals (default 10_000e18 for the
///                             beta; 0 for no limit)
/// forge script script/Deploy.s.sol --rpc-url $ELYSIUM_RPC_URL --account deployer --broadcast
contract Deploy is Script {
    function run() external returns (Skyfloor sky) {
        address venue = vm.envOr("SKYFLOOR_VENUE", address(0));
        uint256 minOrder = vm.envOr("SKYFLOOR_MIN_ORDER", uint256(11e18));
        uint256 slippage = vm.envOr("SKYFLOOR_SLIPPAGE", uint256(0.01e18));
        uint256 protect = vm.envOr("SKYFLOOR_PROTECT_SLIPPAGE", uint256(0.05e18));
        uint256 maxAge = vm.envOr("SKYFLOOR_MAX_AGE", uint256(5));
        uint256 timeout = vm.envOr("SKYFLOOR_ORDER_TIMEOUT", uint256(3));
        uint256 maxExposure = vm.envOr("SKYFLOOR_MAX_EXPOSURE", uint256(10_000e18));
        address builder = vm.envOr("SKYFLOOR_BUILDER", address(0));
        uint256 builderFee = builder == address(0) ? 0 : vm.envOr("SKYFLOOR_BUILDER_FEE", uint256(25));
        require(builderFee <= 100, "SKYFLOOR_BUILDER_FEE: at most 100, 0.1%");

        vm.startBroadcast();
        if (venue == address(0)) {
            (, address deployer,) = vm.readCallers();
            address next = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 1);
            uint256[] memory ids = vm.envUint("SKYFLOOR_MARKETS", ",");
            uint32[] memory markets = new uint32[](ids.length);
            for (uint256 i = 0; i < ids.length; i++) {
                markets[i] = uint32(ids[i]);
                require(markets[i] == ids[i], "SKYFLOOR_MARKETS: not an asset id");
            }
            venue = address(
                new ElysiumVenue(
                    IElysiumLane(vm.envAddress("ELYSIUM_LANE")),
                    IElysiumData(vm.envAddress("ELYSIUM_DATA")),
                    vm.envOr("ELYSIUM_CORE", address(0x800)),
                    next,
                    vm.envAddress("ELYSIUM_REGISTRAR"),
                    markets,
                    builder,
                    // forge-lint: disable-next-line(unsafe-typecast)
                    uint16(builderFee)
                )
            );
            console.log("ElysiumVenue deployed at", venue);
        }
        sky = new Skyfloor(IVenue(venue), minOrder, slippage, protect, maxAge, timeout, maxExposure);
        vm.stopBroadcast();
        console.log("Skyfloor deployed at", address(sky));
    }
}
