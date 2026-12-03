// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DemoSetup} from "../script/DemoSetup.sol";
import {TestToken} from "../src/demo/TestToken.sol";
import {PushOracle} from "../src/demo/PushOracle.sol";
import {RescueRight} from "../src/RescueRight.sol";
import {MorphoLiquidator, MarketParams} from "../src/vendor/MorphoLiquidator.sol";
import {LiquidatorBase, PoolKey} from "../src/vendor/LiquidatorBase.sol";

interface IMorphoUser {
    function supplyCollateral(MarketParams memory, uint256 assets, address onBehalf, bytes calldata data) external;
    function borrow(MarketParams memory, uint256 assets, uint256 shares, address onBehalf, address receiver)
        external
        returns (uint256, uint256);
    function setAuthorization(address authorized, bool newIsAuthorized) external;
    function position(bytes32 id, address user) external view returns (uint256, uint128 borrowShares, uint128 collateral);
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct TestSettings {
    bool takeClaims;
    bool settleUsingBurn;
}

interface ISwapRouterTest {
    function swap(PoolKey memory key, SwapParams memory params, TestSettings memory s, bytes memory hookData)
        external
        payable
        returns (int256);
}

/// Line 1 on a local chain: Morpho Blue and Uniswap v4 deployed from source, the demo market, one covered borrower.
contract RescueRightTest is Test, DemoSetup {
    uint256 constant P0 = 53_068e8; // BTC close on 2026-12-03 (Binance), the replay's start
    Roles r;
    Deployed d;
    address borrower = makeAddr("borrower");

    function setUp() public {
        r = Roles(makeAddr("deployer"), makeAddr("lender"), makeAddr("agent"), makeAddr("keeper"), makeAddr("outsider"));
        vm.startPrank(r.deployer);
        d = _deployDemo(r, Inputs(address(0), address(0), address(0), address(0), P0, 200, 5_000_000e6));
        TestToken(d.tBTC).approve(d.swapRouter, type(uint256).max);
        TestToken(d.tUSDC).approve(d.swapRouter, type(uint256).max);
        vm.stopPrank();
        _open(borrower, 1e8, 36_000e6); // 1 tBTC, 36,000 tUSDC: LTV 67.8%
    }

    // ------------------------------------------------------------ helpers

    function _open(address who, uint256 coll, uint256 debt) internal {
        TestToken(d.tBTC).mint(who, coll);
        vm.startPrank(who);
        TestToken(d.tBTC).approve(d.morpho, coll);
        IMorphoUser(d.morpho).supplyCollateral(d.market, coll, who, "");
        IMorphoUser(d.morpho).borrow(d.market, debt, 0, who, who);
        IMorphoUser(d.morpho).setAuthorization(d.rescue, true);
        vm.stopPrank();
    }

    function _cover(address who) internal {
        vm.prank(r.agent);
        RescueRight(payable(d.rescue)).setCover(d.market, who, RescueRight.Cover(8000, 7200, 6500, 50, 300, uint64(block.timestamp + 7 days), 1));
    }

    /// Oracle and pool move together: the feeder pushes, an arbitrageur trades the pool to the same price.
    function _moveTo(uint256 priceUsd8) internal {
        vm.startPrank(r.deployer);
        PushOracle(d.oracle).push(priceUsd8);
        uint160 target = sqrtPriceX96(d.tBTC, d.tUSDC, priceUsd8);
        (, bytes memory ret) = d.poolManager.staticcall(abi.encodeWithSignature("extsload(bytes32)", _slot0()));
        uint160 cur = uint160(uint256(abi.decode(ret, (bytes32))));
        bool zeroForOne = target < cur;
        ISwapRouterTest(d.swapRouter).swap(d.poolKey, SwapParams(zeroForOne, -int256(1e30), target), TestSettings(false, false), "");
        vm.stopPrank();
    }

    /// StateLibrary: pools mapping at slot 6, slot0 is the first word of the pool's state.
    function _slot0() internal view returns (bytes32) {
        return keccak256(abi.encode(keccak256(abi.encode(d.poolKey)), uint256(6)));
    }

    function _hops() internal view returns (LiquidatorBase.Hop[] memory h) {
        h = new LiquidatorBase.Hop[](1);
        h[0] = LiquidatorBase.Hop(LiquidatorBase.Venue.UniV4, d.tUSDC, TICK_SPACING, POOL_FEE, address(0));
    }

    function _sale(uint256 amount) internal view returns (RescueRight.Sale[] memory s) {
        s = new RescueRight.Sale[](1);
        s[0] = RescueRight.Sale(amount, _hops());
    }

    /// The keeper's sizing: repay R so the loan lands at `targetBps`, assuming the sale loses `lossBps` to fee and impact.
    function _size(address who, uint256 priceUsd8, uint256 targetBps, uint256 lossBps, uint256 feeBps)
        internal
        view
        returns (uint256 repay, uint256 coll)
    {
        (, uint128 shares, uint128 c) = IMorphoUser(d.morpho).position(d.marketId, who);
        uint256 debt = uint256(shares) / 1e6 + 1; // no interest (IRM 0): 1 asset = 1e6 shares at start
        uint256 value = uint256(c) * priceUsd8 / 1e10; // tUSDC raw
        // R = (D - t C p) / (1 - t k), k = (1 + fee) / (1 - loss)
        uint256 k = (10_000 + feeBps) * 1e18 / (10_000 - lossBps);
        repay = (debt - value * targetBps / 10_000) * 1e18 / (1e18 - targetBps * k / 10_000);
        coll = repay * k / 1e18 * 1e10 / priceUsd8 + 1;
    }

    // ------------------------------------------------------------ the rescue

    function test_rescue_brings_loan_back_and_pays_fee() public {
        _cover(borrower);
        _moveTo(44_000e8); // LTV 81.8%
        uint256 before = RescueRight(payable(d.rescue)).ltvBps(d.market, borrower);
        assertGt(before, 8000);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        uint256 usdcBefore = TestToken(d.tUSDC).balanceOf(borrower);

        vm.prank(r.keeper);
        uint256 fee = RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));

        uint256 afterLtv = RescueRight(payable(d.rescue)).ltvBps(d.market, borrower);
        assertLe(afterLtv, 7200, "ltv after");
        assertGe(afterLtv, 6500, "not over-sold");
        assertEq(fee, repay * 50 / 10_000, "fee");
        assertEq(TestToken(d.tUSDC).balanceOf(r.agent), fee, "agent got the fee");
        assertGe(TestToken(d.tUSDC).balanceOf(borrower), usdcBefore, "surplus, if any, to the borrower");
        assertEq(TestToken(d.tBTC).balanceOf(d.rescue), 0, "holds no collateral");
        assertEq(TestToken(d.tUSDC).balanceOf(d.rescue), 0, "holds no loan token");
        // the position survives the rest of the 2026-12-03 path (low 50,855): liquidation needs LTV 86%
        _moveTo(50_855e8);
        assertLt(RescueRight(payable(d.rescue)).ltvBps(d.market, borrower), 8600);
    }

    function test_rescue_reverts_below_trigger() public {
        _cover(borrower);
        _moveTo(47_000e8); // LTV 76.6%
        (uint256 repay, uint256 coll) = _size(borrower, 47_000e8, 7000, 100, 50);
        vm.prank(r.keeper);
        vm.expectRevert(abi.encodeWithSelector(RescueRight.BelowTrigger.selector, 7659, 8000));
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_needs_a_cover() public {
        _moveTo(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        vm.prank(r.keeper);
        vm.expectRevert(RescueRight.NoCover.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_is_keeper_only() public {
        _cover(borrower);
        _moveTo(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        vm.prank(r.outsider);
        vm.expectRevert(LiquidatorBase.Unauthorized.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_stops_when_borrower_revokes() public {
        _cover(borrower);
        vm.prank(borrower);
        IMorphoUser(d.morpho).setAuthorization(d.rescue, false);
        _moveTo(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        vm.prank(r.keeper);
        vm.expectRevert(RescueRight.NotAuthorized.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_expires() public {
        _cover(borrower);
        _moveTo(44_000e8);
        vm.warp(block.timestamp + 7 days + 1);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        vm.prank(r.keeper);
        vm.expectRevert(RescueRight.CoverExpired.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_refuses_to_sell_cheap() public {
        _cover(borrower);
        // the oracle falls, the pool falls 6% further (a thin or manipulated pool): the sale would lose more than 3%
        vm.prank(r.deployer);
        PushOracle(d.oracle).push(44_000e8);
        _moveTo(41_360e8);
        vm.prank(r.deployer);
        PushOracle(d.oracle).push(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        vm.prank(r.keeper);
        vm.expectPartialRevert(RescueRight.SoldTooCheap.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    function test_rescue_cannot_oversell() public {
        _cover(borrower);
        _moveTo(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 7000, 100, 50);
        // 10% more collateral than the repayment needs: the loan would end over the cover's ceiling, so the right refuses
        vm.prank(r.keeper);
        vm.expectPartialRevert(RescueRight.StillTooHigh.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll * 11 / 10));
        // twice as much: Morpho itself refuses the withdrawal (the position would be unhealthy)
        vm.prank(r.keeper);
        vm.expectRevert(bytes("insufficient collateral"));
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll * 2));
    }

    /// Regression (round-4 review): repaying nearly all the debt and selling the matching collateral used to pass every check (the
    /// loan ends far under the ceiling) while the borrower ate up to 3% slippage on everything and the agent's fee grew with it.
    function test_rescue_cannot_over_deleverage() public {
        _cover(borrower);
        _moveTo(44_000e8);
        (uint256 repay, uint256 coll) = _size(borrower, 44_000e8, 1000, 100, 50); // aim for 10% LTV instead of 70%
        vm.prank(r.keeper);
        vm.expectPartialRevert(RescueRight.OverSold.selector);
        RescueRight(payable(d.rescue)).deleverage(d.market, borrower, repay, _sale(coll));
    }

    // ------------------------------------------------------------ fuzz: any sizing the keeper sends, any pool vs oracle gap

    struct Snap {
        uint256 price;
        uint256 before;
        uint256 repay;
        uint256 coll;
        uint256 collBefore;
        uint256 usdcB;
        uint256 btcB;
        uint256 agentB;
    }

    /// forge-config: default.fuzz.runs = 256
    function testFuzz_rescue_stays_in_band_and_price(uint256 priceSeed, uint256 targetSeed, uint256 lossSeed, uint256 extraSeed, uint256 gapSeed)
        public
    {
        _cover(borrower);
        Snap memory s;
        s.price = bound(priceSeed, 41_500e8, 44_800e8); // LTV ~80.4% to ~86.8%: at or past the trigger
        uint256 gap = bound(gapSeed, 0, 800); // the pool sits up to 8% under the oracle
        _moveTo(s.price * (10_000 - gap) / 10_000);
        vm.prank(r.deployer);
        PushOracle(d.oracle).push(s.price);
        s.before = RescueRight(payable(d.rescue)).ltvBps(d.market, borrower);
        if (s.before < 8000) return;
        // the keeper's aim (absurd ones included), its assumed sale cost, and 90%..120% of the collateral its own sizing says
        (s.repay, s.coll) = _size(borrower, s.price, bound(targetSeed, 0, 7600), bound(lossSeed, 0, 900), 50);
        s.coll = s.coll * bound(extraSeed, 9000, 12_000) / 10_000;
        if (s.coll == 0 || s.repay == 0) return;
        s.collBefore = _collateral();
        s.usdcB = TestToken(d.tUSDC).balanceOf(borrower);
        s.btcB = TestToken(d.tBTC).balanceOf(borrower);
        s.agentB = TestToken(d.tUSDC).balanceOf(r.agent);
        vm.prank(r.keeper);
        try RescueRight(payable(d.rescue)).deleverage(d.market, borrower, s.repay, _sale(s.coll)) returns (uint256 fee) {
            _checkRescued(s, fee);
        } catch {
            assertEq(_collateral(), s.collBefore, "a refused rescue changes nothing");
        }
    }

    /// The same properties on realistic sizing (pool within 2.5% of the oracle, aim inside the band, collateral within ±2% of the
    /// sizing), so most runs are real rescues rather than refusals.
    /// forge-config: default.fuzz.runs = 256
    function testFuzz_rescue_realistic_sizing(uint256 priceSeed, uint256 targetSeed, uint256 gapSeed, uint256 extraSeed) public {
        _cover(borrower);
        Snap memory s;
        s.price = bound(priceSeed, 41_500e8, 44_800e8);
        uint256 gap = bound(gapSeed, 0, 250);
        _moveTo(s.price * (10_000 - gap) / 10_000);
        vm.prank(r.deployer);
        PushOracle(d.oracle).push(s.price);
        s.before = RescueRight(payable(d.rescue)).ltvBps(d.market, borrower);
        if (s.before < 8000) return;
        (s.repay, s.coll) = _size(borrower, s.price, bound(targetSeed, 6600, 7000), gap + 100, 50);
        s.coll = s.coll * bound(extraSeed, 9800, 10_200) / 10_000;
        s.collBefore = _collateral();
        s.usdcB = TestToken(d.tUSDC).balanceOf(borrower);
        s.btcB = TestToken(d.tBTC).balanceOf(borrower);
        s.agentB = TestToken(d.tUSDC).balanceOf(r.agent);
        vm.prank(r.keeper);
        try RescueRight(payable(d.rescue)).deleverage(d.market, borrower, s.repay, _sale(s.coll)) returns (uint256 fee) {
            _checkRescued(s, fee);
        } catch {
            assertEq(_collateral(), s.collBefore, "a refused rescue changes nothing");
        }
    }

    function _collateral() internal view returns (uint256) {
        (,, uint128 c) = IMorphoUser(d.morpho).position(d.marketId, borrower);
        return c;
    }

    function _checkRescued(Snap memory s, uint256 fee) internal view {
        uint256 afterLtv = RescueRight(payable(d.rescue)).ltvBps(d.market, borrower);
        assertLe(afterLtv, 7200, "ends at or under the ceiling");
        assertGe(afterLtv, 6500, "never sells more than the band needs");
        assertLt(afterLtv, s.before, "always lowers the LTV");
        assertEq(fee, s.repay * 50 / 10_000, "fee is exactly its rate on the debt repaid");
        assertEq(TestToken(d.tUSDC).balanceOf(r.agent) - s.agentB, fee, "the agent gets the fee and nothing else");
        // what the collateral fetched = debt repaid + fee + surplus to the borrower; it must clear the oracle floor
        uint256 sold = (s.collBefore - _collateral()) - (TestToken(d.tBTC).balanceOf(borrower) - s.btcB);
        uint256 got = s.repay + fee + (TestToken(d.tUSDC).balanceOf(borrower) - s.usdcB);
        assertGe(got, sold * s.price / 1e10 * 9700 / 10_000, "never sold under 97% of the oracle");
        assertEq(TestToken(d.tBTC).balanceOf(d.rescue), 0, "holds no collateral");
        assertEq(TestToken(d.tUSDC).balanceOf(d.rescue), 0, "holds no loan token");
    }

    function test_bad_cover_terms_rejected() public {
        vm.startPrank(r.agent);
        uint64 exp = uint64(block.timestamp + 1 days);
        vm.expectRevert(RescueRight.BadCover.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8700, 7000, 6500, 50, 300, exp, 1)); // trigger past LLTV
        vm.expectRevert(RescueRight.BadCover.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8000, 7000, 6500, 500, 300, exp, 1)); // fee 5%
        vm.expectRevert(RescueRight.BadCover.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8000, 8100, 7500, 50, 300, exp, 1)); // ceiling over trigger
        vm.expectRevert(RescueRight.BadCover.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8000, 7200, 0, 50, 300, exp, 1)); // no floor
        vm.expectRevert(RescueRight.BadCover.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8000, 7200, 6000, 50, 300, exp, 1)); // band over 10 points
        vm.stopPrank();
        vm.prank(r.outsider);
        vm.expectRevert(LiquidatorBase.Unauthorized.selector);
        RescueRight(payable(d.rescue)).setCover(d.market, borrower, RescueRight.Cover(8000, 7200, 6500, 50, 300, exp, 1));
    }

    // ------------------------------------------------------------ the gap: an outsider liquidates first, the cover pays

    function test_gap_outside_liquidation_penalty_is_the_claim() public {
        address b = makeAddr("borrowerB");
        _open(b, 1e8, 40_000e6); // LTV 75.4%
        _cover(b);
        _moveTo(45_500e8); // a 14% gap in one update: LTV 87.9%, past the 86% LLTV before the keeper acts
        (, uint128 shares,) = IMorphoUser(d.morpho).position(d.marketId, b);
        uint256 outsiderBefore = TestToken(d.tUSDC).balanceOf(r.outsider);

        vm.recordLogs();
        vm.prank(r.outsider);
        MorphoLiquidator(payable(d.outsideLiquidator)).liquidate(
            MorphoLiquidator.Params(d.market, b, 0, shares, 0, _hops())
        );
        // Liquidate(id, caller, borrower, repaidAssets, repaidShares, seizedAssets, badDebtAssets, badDebtShares)
        bytes32 sig = keccak256("Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 repaid;
        uint256 seized;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == sig) (repaid,, seized,,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256));
        }
        uint256 seizedValue = seized * 45_500e8 / 1e10;
        uint256 penalty = seizedValue - repaid;
        // Morpho LIF at 86% = 1 / (0.3 x 0.86 + 0.7) = 1.0438
        assertApproxEqRel(penalty, repaid * 438 / 10_000, 0.01e18, "penalty = 4.38% of debt closed");
        assertGt(TestToken(d.tUSDC).balanceOf(r.outsider), outsiderBefore, "the outsider profited");
    }
}

import {Vm} from "forge-std/Vm.sol";
