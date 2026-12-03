// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {RescueRight} from "../src/RescueRight.sol";
import {MarketParams} from "../src/vendor/MorphoLiquidator.sol";
import {LiquidatorBase} from "../src/vendor/LiquidatorBase.sol";

interface IMorphoFork {
    function setAuthorization(address authorized, bool newIsAuthorized) external;
    function accrueInterest(MarketParams memory) external;
    function position(bytes32 id, address user) external view returns (uint256, uint128 borrowShares, uint128 collateral);
    function market(bytes32 id) external view returns (uint128, uint128, uint128 tba, uint128 tbs, uint128, uint128);
    function liquidate(MarketParams memory, address borrower, uint256 seizedAssets, uint256 repaidShares, bytes calldata data)
        external
        returns (uint256, uint256);
}

interface IERC20Bal {
    function balanceOf(address) external view returns (uint256);
}

interface IOracleFork {
    function price() external view returns (uint256);
}

/// A real borrower, replayed. On 2026-12-03 Base Morpho cbBTC/USDC (LLTV 86%) borrower 0x72e5...6139 held 17.32 cbBTC against
/// 758,773 USDC. The oracle took the loan past 80% LTV at block 65,502,076 (09:39:50 UTC, LTV 81.16%); it was liquidated at
/// block 65,560,762 (12:55:28 UTC, tx 0x43ee...ad53) and lost $33,234. This test forks Base 50 blocks (10 s) after the crossing,
/// gives the agent the rescue right the cover would have sold, rescues through the real Uniswap v3 pool, then checks the loan
/// against the 12:55 oracle price. Needs BASE_RPC_URL (an archive endpoint); skipped without it.
contract ForkReplayTest is Test {
    address constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant ORACLE = 0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9;
    address constant IRM = 0x46415998764C29aB2a25CbeA6254146D50D22687;
    address constant UNI_V3 = 0x2626664c2603336E57B271c5C0b26F421741e481; // SwapRouter02
    address constant V4_PM = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    bytes32 constant ID = 0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836;
    address constant BORROWER = 0x72E57aa96E4F22d36C49C015632A166FAD3D6139;
    uint256 constant CROSSED = 65_502_076;
    uint256 constant PRICE_AT_LIQUIDATION = 510186163474400000000000000000000000000; // oracle at block 65,560,761

    MarketParams mp = MarketParams(USDC, CBBTC, ORACLE, IRM, 0.86e18);
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    RescueRight rescue;

    function setUp() public {
        string memory url = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url, CROSSED + 50);
        rescue = new RescueRight(agent, keeper, MORPHO, LiquidatorBase.Routers(UNI_V3, address(0), address(0), address(0), V4_PM, WETH));
        vm.prank(BORROWER);
        IMorphoFork(MORPHO).setAuthorization(address(rescue), true);
        vm.prank(agent);
        rescue.setCover(mp, BORROWER, RescueRight.Cover(8000, 7600, 6800, 50, 300, uint64(block.timestamp + 7 days), 1));
    }

    function _debtAndColl() internal view returns (uint256 debt, uint256 coll) {
        (, uint128 shares, uint128 c) = IMorphoFork(MORPHO).position(ID, BORROWER);
        (,, uint128 tba, uint128 tbs,,) = IMorphoFork(MORPHO).market(ID);
        debt = (uint256(shares) * (uint256(tba) + 1) + uint256(tbs) + 1e6 - 1) / (uint256(tbs) + 1e6);
        coll = c;
    }

    function test_real_borrower_rescued_survives_the_liquidation_price() public {
        IMorphoFork(MORPHO).accrueInterest(mp);
        (uint256 debt, uint256 coll) = _debtAndColl();
        uint256 price = IOracleFork(ORACLE).price();
        uint256 value = coll * price / 1e36;
        uint256 before = rescue.ltvBps(mp, BORROWER);
        assertGe(before, 8000, "past the trigger");

        // keeper sizing to 70%, assuming 2.5% lost to pool fees and impact: R = (D - t C p) / (1 - t k), k = (1 + fee) / (1 - loss)
        uint256 k = uint256(10_050) * 1e18 / 9_750; // 2.5% lost to fees and impact, from a quote of the two pools
        uint256 repay = (debt - value * 7000 / 10_000) * 1e18 / (1e18 - 7000 * k / 10_000);
        uint256 sell = repay * k / 1e18 * 1e36 / price + 1;

        // one pool alone would cost 3.7% on this size (the 3% guard refuses it): split 60/40 across the 0.05% and 0.3% pools
        RescueRight.Sale[] memory sales = new RescueRight.Sale[](2);
        sales[0].amount = sell * 60 / 100;
        sales[0].hops = new LiquidatorBase.Hop[](1);
        sales[0].hops[0] = LiquidatorBase.Hop(LiquidatorBase.Venue.UniV3, USDC, 500, 0, address(0));
        sales[1].amount = sell - sales[0].amount;
        sales[1].hops = new LiquidatorBase.Hop[](1);
        sales[1].hops[0] = LiquidatorBase.Hop(LiquidatorBase.Venue.UniV3, USDC, 3000, 0, address(0));
        uint256 usdcBefore = IERC20Bal(USDC).balanceOf(BORROWER);
        vm.prank(keeper);
        uint256 fee = rescue.deleverage(mp, BORROWER, repay, sales);
        uint256 surplus = IERC20Bal(USDC).balanceOf(BORROWER) - usdcBefore;

        uint256 afterLtv = rescue.ltvBps(mp, BORROWER);
        (uint256 debtAfter, uint256 collAfter) = _debtAndColl();
        uint256 saleValue = sell * price / 1e36;
        console2.log("LTV before (bps)", before);
        console2.log("LTV after  (bps)", afterLtv);
        console2.log("debt repaid (USDC)", repay / 1e6);
        console2.log("cbBTC sold (1e-4)", sell / 1e4);
        console2.log("agent fee (USDC)", fee / 1e6);
        console2.log("sold at oracle value (USDC)", saleValue / 1e6);
        console2.log("surplus to borrower (USDC)", surplus / 1e6);
        // what the rescue cost the borrower: collateral value given up minus debt cleared and cash returned (fee included)
        console2.log("borrower's all-in cost (USDC)", (saleValue - repay - surplus) / 1e6);
        console2.log("vs the real liquidation penalty (USDC)", uint256(33_234));
        assertLt(saleValue - repay - surplus, 33_234e6, "cheaper than the penalty");
        assertLe(afterLtv, 7600);

        // 3h15m later the oracle read 51,019 and the real loan was liquidated. The rescued loan at that price:
        vm.mockCall(ORACLE, abi.encodeWithSignature("price()"), abi.encode(PRICE_AT_LIQUIDATION));
        uint256 at1255 = debtAfter * 10_000 / (collAfter * PRICE_AT_LIQUIDATION / 1e36);
        console2.log("LTV at the 12:55 price (bps)", at1255);
        assertLt(at1255, 8600, "not liquidatable at 12:55");
        vm.expectRevert(bytes("position is healthy"));
        IMorphoFork(MORPHO).liquidate(mp, BORROWER, 1e6, 0, "");
    }
}
