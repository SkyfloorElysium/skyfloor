// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HLFormat} from "../src/HLFormat.sol";

contract HLFormatTest is Test {
    function px(uint256 p, uint8 sz, bool up) internal pure returns (uint256) {
        return HLFormat.price(p, sz, up);
    }

    function test_PricesKeepFiveSignificantFigures() public pure {
        // HYPE and SOL trade with 2 size decimals, so prices may have up to 4 decimals
        assertEq(px(38.12345e18, 2, false), 38.123e18);
        assertEq(px(38.12345e18, 2, true), 38.124e18);
        assertEq(px(142.3456e18, 2, false), 142.34e18);
        assertEq(px(142.3456e18, 2, true), 142.35e18);
        // ETH: 4 size decimals, so at most 2 price decimals
        assertEq(px(3123.456e18, 4, false), 3123.4e18);
        assertEq(px(3123.456e18, 4, true), 3123.5e18);
    }

    function test_IntegerPricesAreAlwaysAllowed() public pure {
        // BTC: 5 size decimals allow 1 price decimal, but 5 significant figures already reach the units
        assertEq(px(97123.456e18, 5, false), 97123e18);
        assertEq(px(97123.456e18, 5, true), 97124e18);
        assertEq(px(123456.7e18, 2, false), 123456e18);
        assertEq(px(123456.7e18, 2, true), 123457e18);
    }

    function test_SmallPricesCountFiguresFromTheFirstDigit() public pure {
        assertEq(px(0.0123456e18, 0, false), 0.012345e18);
        assertEq(px(0.0123456e18, 0, true), 0.012346e18);
        // ...but never more than 6 - szDecimals decimals
        assertEq(px(0.0123456e18, 2, false), 0.0123e18);
    }

    function test_PricesAlreadyOnTheTickStay() public pure {
        assertEq(px(38.12e18, 2, true), 38.12e18);
        assertEq(px(40e18, 2, false), 40e18);
    }

    function test_SizesRoundDownToTheLot() public pure {
        assertEq(HLFormat.size(31.578947368e18, 2), 31.57e18);
        assertEq(HLFormat.size(0.123456789e18, 5), 0.12345e18);
        assertEq(HLFormat.size(5.9e18, 0), 5e18);
    }

    /// Whatever the input, the result has at most 5 significant figures or is an integer, at most
    /// 6 - szDecimals decimals, and sits on the right side of the input.
    function testFuzz_PricesAreValidAndOnTheSafeSide(uint256 p, uint8 sz, bool up) public pure {
        p = bound(p, 1e12, 1e24); // $0.000001 to $1,000,000
        sz = uint8(bound(sz, 0, 6));
        uint256 r = HLFormat.price(p, sz, up);
        if (up) assertGe(r, p);
        else assertLe(r, p);
        uint256 maxDec = 6 - sz;
        assertEq(r % 10 ** (18 - maxDec), 0, "too many decimals");
        if (r % 1e18 != 0) {
            uint256 x = r;
            while (x % 10 == 0) x /= 10;
            uint256 figures;
            while (x != 0) { figures++; x /= 10; }
            assertLe(figures, 5, "too many significant figures");
        }
    }
}
