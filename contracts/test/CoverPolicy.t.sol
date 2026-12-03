// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CoverFactory} from "../src/CoverFactory.sol";
import {CoverPolicy} from "../src/CoverPolicy.sol";
import {MockPyth} from "../src/demo/MockPyth.sol";

contract CoverPolicyTest is Test {
    bytes32 constant USDC_USD = 0xeaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a; // Pyth Crypto.USDC/USD
    bytes32 constant RECIPE = keccak256("depeg-avg-1h");
    address agent = makeAddr("agent");
    address buyer = makeAddr("buyer");
    address attester = makeAddr("attester");
    CoverFactory factory;
    MockPyth pyth;
    uint64 t0;

    function setUp() public {
        vm.warp(1_700_000_000);
        t0 = uint64(block.timestamp);
        factory = new CoverFactory(agent);
        pyth = new MockPyth(1);
        vm.deal(agent, 1000 ether);
        vm.prank(agent);
        factory.setRecipeCap(RECIPE, 100 ether, "seed capacity");
        vm.prank(agent);
        factory.setFamily(RECIPE, keccak256("USDC/USD"), 400 ether);
    }

    function _depegTerms() internal view returns (CoverPolicy.Terms memory t) {
        t.kind = CoverPolicy.Kind.PythPrice;
        t.cmp = CoverPolicy.Cmp.Below;
        t.payout = CoverPolicy.Payout.Linear;
        t.expo = -8;
        t.threshold = 0.97e8;
        t.ref = 1e8;
        t.windowSecs = 3600;
        t.minSamples = 4;
        t.start = t0;
        t.end = t0 + 30 days;
        t.notional = 1000 ether;
        t.cap = 50 ether;
        t.feedId = USDC_USD;
        t.recipeId = RECIPE;
        t.policySerial = 1;
        t.buyer = buyer;
        t.pyth = address(pyth);
    }

    function _write(CoverPolicy.Terms memory t) internal returns (CoverPolicy p) {
        vm.prank(agent);
        p = CoverPolicy(factory.write{value: t.cap}(t));
    }

    function _updates(int64[] memory prices, uint64 from, uint64 step) internal view returns (bytes[] memory u) {
        u = new bytes[](prices.length);
        for (uint256 i; i < prices.length; i++) {
            u[i] = pyth.createPriceFeedUpdateData(USDC_USD, prices[i], 1e5, -8, from + uint64(i) * step);
        }
    }

    function _prices(int64 a, int64 b, int64 c, int64 d, int64 e) internal pure returns (int64[] memory p) {
        p = new int64[](5);
        (p[0], p[1], p[2], p[3], p[4]) = (a, b, c, d, e);
    }

    function test_every_policy_is_a_clone_of_the_template() public {
        CoverPolicy p = _write(_depegTerms());
        bytes memory code = address(p).code;
        assertEq(code.length, 45);
        address impl;
        assembly {
            impl := shr(96, mload(add(code, 42)))
        }
        assertEq(impl, factory.template());
        assertEq(address(p).balance, 50 ether, "fully collateralized");
    }

    function test_depeg_pays_linear_on_a_verified_hourly_average() public {
        CoverPolicy p = _write(_depegTerms());
        vm.warp(t0 + 2 days);
        // March 2023 shape: USDC averaging 0.9420 over an hour
        bytes[] memory u = _updates(_prices(0.95e8, 0.94e8, 0.93e8, 0.94e8, 0.95e8), t0 + 1 days, 900);
        uint256 agentBefore = agent.balance;
        p.claimWithPyth{value: 5}(u);
        // payout = 1000 x (1 - 0.942) = 58, capped at 50
        assertEq(buyer.balance, 50 ether);
        assertEq(agent.balance - agentBefore, 0, "whole reserve used");
        assertTrue(p.settled());
    }

    function test_depeg_pays_less_than_cap_and_returns_the_rest() public {
        CoverPolicy.Terms memory t = _depegTerms();
        t.notional = 500 ether;
        CoverPolicy p = _write(t);
        bytes[] memory u = _updates(_prices(0.96e8, 0.96e8, 0.96e8, 0.96e8, 0.96e8), t0 + 1 days, 900);
        uint256 agentBefore = agent.balance;
        p.claimWithPyth{value: 5}(u);
        assertEq(buyer.balance, 20 ether, "500 x 4%");
        assertEq(agent.balance - agentBefore, 30 ether, "unused reserve back");
    }

    function test_depeg_refused_when_average_holds() public {
        CoverPolicy p = _write(_depegTerms());
        // one bad print does not move a one-hour average under 0.97
        bytes[] memory u = _updates(_prices(0.999e8, 0.90e8, 0.999e8, 0.999e8, 0.999e8), t0 + 1 days, 900);
        vm.expectRevert(abi.encodeWithSelector(CoverPolicy.ConditionNotMet.selector, int256(0.9792e8), int64(0.97e8)));
        p.claimWithPyth{value: 5}(u);
    }

    function test_depeg_needs_the_whole_window() public {
        CoverPolicy p = _write(_depegTerms());
        bytes[] memory u = _updates(_prices(0.9e8, 0.9e8, 0.9e8, 0.9e8, 0.9e8), t0 + 1 days, 60); // 4 minutes, not an hour
        vm.expectRevert(CoverPolicy.BadSamples.selector);
        p.claimWithPyth{value: 5}(u);
    }

    function test_depeg_readings_must_be_inside_the_term() public {
        CoverPolicy p = _write(_depegTerms());
        bytes[] memory u = _updates(_prices(0.9e8, 0.9e8, 0.9e8, 0.9e8, 0.9e8), t0 - 2 hours, 900);
        vm.expectRevert(MockPyth.PriceFeedNotFoundWithinRange.selector);
        p.claimWithPyth{value: 5}(u);
    }

    function test_pays_once() public {
        CoverPolicy p = _write(_depegTerms());
        bytes[] memory u = _updates(_prices(0.9e8, 0.9e8, 0.9e8, 0.9e8, 0.9e8), t0 + 1 days, 900);
        p.claimWithPyth{value: 5}(u);
        vm.expectRevert(CoverPolicy.AlreadySettled.selector);
        p.claimWithPyth{value: 5}(u);
    }

    function _gapTerms() internal view returns (CoverPolicy.Terms memory t) {
        t.kind = CoverPolicy.Kind.Attested;
        t.cmp = CoverPolicy.Cmp.Above; // LTV at liquidation, bps, above the 8000 trigger the rescue could not reach
        t.payout = CoverPolicy.Payout.Reported;
        t.threshold = 8000;
        t.start = t0;
        t.end = t0 + 7 days;
        t.cap = 40 ether;
        t.recipeId = RECIPE;
        t.policySerial = 2;
        t.buyer = buyer;
        t.attester = attester;
    }

    function test_attested_gap_pays_the_reported_penalty_capped() public {
        CoverPolicy p = _write(_gapTerms());
        vm.prank(attester);
        p.attest(8700, 33 ether, keccak256("liquidation tx"));
        assertEq(buyer.balance, 33 ether);
        assertEq(address(p).balance, 0);
    }

    function test_only_the_named_attester() public {
        CoverPolicy p = _write(_gapTerms());
        vm.prank(agent);
        vm.expectRevert(CoverPolicy.NotAllowed.selector);
        p.attest(8700, 33 ether, bytes32(0));
    }

    function test_capacity_is_enforced_per_recipe() public {
        CoverPolicy.Terms memory t = _depegTerms();
        t.cap = 101 ether;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(CoverFactory.OverCapacity.selector, 101 ether, 100 ether));
        factory.write{value: 101 ether}(t);
    }

    function test_unknown_recipe_has_no_capacity() public {
        CoverPolicy.Terms memory t = _depegTerms();
        t.recipeId = keccak256("never seen");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(CoverFactory.OverCapacity.selector, 50 ether, 0));
        factory.write{value: 50 ether}(t);
    }

    function test_reserve_returns_after_expiry() public {
        CoverPolicy p = _write(_depegTerms());
        vm.expectRevert(CoverPolicy.StillOpen.selector);
        p.close();
        vm.warp(t0 + 31 days); // a day after the term: still inside the claim grace
        vm.expectRevert(CoverPolicy.StillOpen.selector);
        p.close();
        vm.warp(t0 + 33 days + 1);
        uint256 before = agent.balance;
        p.close();
        assertEq(agent.balance - before, 50 ether);
        assertEq(factory.familyOpen(keccak256("USDC/USD")), 0, "closing frees the family's exposure");
        vm.expectRevert(CoverPolicy.AlreadySettled.selector);
        p.close();
    }

    /// Regression (found by the round-4 review): a depeg in the term's last hour used to be claimable only until a close at
    /// end + 1 second, which anyone, the agent included, could call first and take the reserve back.
    function test_pyth_claim_after_term_cannot_be_front_run_by_close() public {
        CoverPolicy p = _write(_depegTerms());
        uint64 end = t0 + 30 days;
        bytes[] memory u = _updates(_prices(0.95e8, 0.94e8, 0.93e8, 0.94e8, 0.95e8), end - 3600, 900); // the term's last hour
        vm.warp(end + 1);
        vm.expectRevert(CoverPolicy.StillOpen.selector);
        p.close();
        p.claimWithPyth{value: 5}(u);
        assertGt(buyer.balance, 0, "the buyer is paid");
        assertEq(factory.familyOpen(keccak256("USDC/USD")), 0, "paying frees the family's exposure");
        vm.warp(end + 3 days + 1);
        vm.expectRevert(CoverPolicy.AlreadySettled.selector);
        p.close();
    }

    function test_pyth_claim_closes_with_the_grace() public {
        CoverPolicy p = _write(_depegTerms());
        uint64 end = t0 + 30 days;
        bytes[] memory u = _updates(_prices(0.95e8, 0.94e8, 0.93e8, 0.94e8, 0.95e8), end - 3600, 900);
        vm.warp(end + 3 days + 1);
        vm.expectRevert(CoverPolicy.OutsideTerm.selector);
        p.claimWithPyth{value: 5}(u);
    }

    function test_family_cap_is_enforced_on_chain() public {
        vm.prank(agent);
        factory.setFamily(RECIPE, keccak256("USDC/USD"), 120 ether);
        _write(_depegTerms()); // 50 open
        CoverPolicy.Terms memory t = _depegTerms();
        t.policySerial = 2;
        _write(t); // 100 open
        t.policySerial = 3;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(CoverFactory.OverFamilyCapacity.selector, 100 ether, 50 ether, 120 ether));
        factory.write{value: 50 ether}(t);
    }

    function test_recipe_without_family_cannot_be_written() public {
        CoverPolicy.Terms memory t = _depegTerms();
        t.recipeId = keccak256("no family");
        vm.startPrank(agent);
        factory.setRecipeCap(t.recipeId, 100 ether, "seed");
        vm.expectRevert(CoverFactory.NoFamily.selector);
        factory.write{value: 50 ether}(t);
        vm.stopPrank();
    }

    function test_template_and_instances_cannot_be_reinitialized() public {
        CoverPolicy p = _write(_depegTerms());
        CoverPolicy.Terms memory t = _depegTerms();
        vm.expectRevert(CoverPolicy.AlreadyInitialized.selector);
        p.initialize(address(this), t);
        CoverPolicy template = CoverPolicy(factory.template());
        vm.expectRevert(CoverPolicy.AlreadyInitialized.selector);
        template.initialize(address(this), t);
    }
}
