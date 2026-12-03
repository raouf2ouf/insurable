// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {TestToken} from "../src/demo/TestToken.sol";
import {PushOracle} from "../src/demo/PushOracle.sol";
import {RescueRight} from "../src/RescueRight.sol";
import {MorphoLiquidator, MarketParams} from "../src/vendor/MorphoLiquidator.sol";
import {LiquidatorBase, PoolKey} from "../src/vendor/LiquidatorBase.sol";

interface IMorphoAdmin {
    function enableIrm(address irm) external;
    function enableLltv(uint256 lltv) external;
    function createMarket(MarketParams memory marketParams) external;
    function supply(MarketParams memory marketParams, uint256 assets, uint256 shares, address onBehalf, bytes calldata data)
        external
        returns (uint256, uint256);
    function isIrmEnabled(address irm) external view returns (bool);
    function isLltvEnabled(uint256 lltv) external view returns (bool);
    function market(bytes32 id)
        external
        view
        returns (uint128, uint128, uint128, uint128, uint128 lastUpdate, uint128);
}

struct ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPoolManagerInit {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
}

interface IModifyLiquidityRouter {
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes memory hookData)
        external
        payable
        returns (int256 delta);
}

/// Deploys the demo's line-1 market: test tokens, a push oracle, a Morpho Blue market, a Uniswap v4 pool with deep liquidity, the
/// rescue contract and an outside liquidator. On the local chain it also deploys Morpho Blue and the v4 PoolManager from source;
/// on Base Sepolia it uses the official deployments (addresses passed in).
abstract contract DemoSetup is CommonBase {
    uint256 internal constant LLTV = 0.86e18;
    uint24 internal constant POOL_FEE = 500;
    int24 internal constant TICK_SPACING = 10;

    struct Roles {
        address deployer; // also the oracle feeder and the liquidity provider
        address lender;
        address agent; // RescueRight owner: receives fees
        address keeper; // RescueRight executor
        address outsider; // the outside liquidator's owner and executor
    }

    struct Deployed {
        address morpho;
        address poolManager;
        address liquidityRouter;
        address swapRouter;
        address tBTC;
        address tUSDC;
        address oracle;
        address rescue;
        address outsideLiquidator;
        MarketParams market;
        bytes32 marketId;
        PoolKey poolKey;
    }

    struct Inputs {
        address morpho; // address(0) on the local chain: deployed here from source (same for the three below)
        address poolManager;
        address liquidityRouter;
        address swapRouter;
        uint256 priceUsd8; // BTC/USD with 8 decimals at the start of the replay
        uint256 depthBtc; // whole tBTC in the pool
        uint256 lenderUsdc; // tUSDC raw supplied by the lender
    }

    function _deployDemo(Roles memory r, Inputs memory i) internal returns (Deployed memory d) {
        _deployVenues(r, i, d);
        d.tBTC = address(new TestToken("Test BTC (no value)", "tBTC", 8));
        d.tUSDC = address(new TestToken("Test USDC (no value)", "tUSDC", 6));
        d.oracle = address(new PushOracle(r.deployer, 6, 8, i.priceUsd8));
        d.market = MarketParams(d.tUSDC, d.tBTC, d.oracle, address(0), LLTV);
        d.marketId = keccak256(abi.encode(d.market));
        IMorphoAdmin(d.morpho).createMarket(d.market);
        _seedPool(d, r.deployer, i.priceUsd8, i.depthBtc);
        // the lenders' side of the market (minted to the deployer, supplied on the lender's behalf)
        TestToken(d.tUSDC).mint(r.deployer, i.lenderUsdc);
        TestToken(d.tUSDC).approve(d.morpho, i.lenderUsdc);
        IMorphoAdmin(d.morpho).supply(d.market, i.lenderUsdc, 0, r.lender, "");
        LiquidatorBase.Routers memory routers =
            LiquidatorBase.Routers(address(0), address(0), address(0), address(0), d.poolManager, address(0));
        d.rescue = address(new RescueRight(r.agent, r.keeper, d.morpho, routers));
        d.outsideLiquidator = address(new MorphoLiquidator(r.outsider, r.outsider, d.morpho, routers));
    }

    function _deployVenues(Roles memory r, Inputs memory i, Deployed memory d) internal {
        d.morpho = i.morpho;
        d.poolManager = i.poolManager;
        d.liquidityRouter = i.liquidityRouter;
        d.swapRouter = i.swapRouter;
        if (d.morpho == address(0)) {
            d.morpho = _create("Morpho.sol:Morpho", abi.encode(r.deployer));
            IMorphoAdmin(d.morpho).enableIrm(address(0));
            IMorphoAdmin(d.morpho).enableLltv(LLTV);
        }
        if (d.poolManager == address(0)) {
            d.poolManager = _create("PoolManager.sol:PoolManager", abi.encode(r.deployer));
            d.liquidityRouter = _create("PoolModifyLiquidityTest.sol:PoolModifyLiquidityTest", abi.encode(d.poolManager));
            d.swapRouter = _create("PoolSwapTest.sol:PoolSwapTest", abi.encode(d.poolManager));
        }
    }

    /// The pool, at the oracle's price, full range, `depthBtc` tBTC deep.
    function _seedPool(Deployed memory d, address deployer, uint256 priceUsd8, uint256 depthBtc) internal {
        (address c0, address c1) = d.tBTC < d.tUSDC ? (d.tBTC, d.tUSDC) : (d.tUSDC, d.tBTC);
        d.poolKey = PoolKey(c0, c1, POOL_FEE, TICK_SPACING, address(0));
        IPoolManagerInit(d.poolManager).initialize(d.poolKey, sqrtPriceX96(d.tBTC, d.tUSDC, priceUsd8));
        uint256 btcRaw = depthBtc * 1e8;
        uint256 usdcRaw = btcRaw * priceUsd8 / 1e10;
        TestToken(d.tBTC).mint(deployer, btcRaw * 2);
        TestToken(d.tUSDC).mint(deployer, usdcRaw * 2);
        TestToken(d.tBTC).approve(d.liquidityRouter, type(uint256).max);
        TestToken(d.tUSDC).approve(d.liquidityRouter, type(uint256).max);
        IModifyLiquidityRouter(d.liquidityRouter).modifyLiquidity(
            d.poolKey, ModifyLiquidityParams(-887270, 887270, int256(sqrt(btcRaw * usdcRaw)), bytes32(0)), ""
        );
    }

    /// sqrt(token1/token0) x 2^96 for tBTC (8 dec) / tUSDC (6 dec) at a USD price with 8 decimals.
    function sqrtPriceX96(address tBTC, address tUSDC, uint256 priceUsd8) internal pure returns (uint160) {
        // raw tUSDC per raw tBTC = priceUsd8 / 1e10
        if (tBTC < tUSDC) return uint160(sqrt((priceUsd8 << 192) / 1e10));
        return uint160(sqrt((uint256(1e10) << 192) / priceUsd8));
    }

    function sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = x / 2 + 1;
        while (y < z) {
            z = y;
            y = (x / y + y) / 2;
        }
    }

    function _create(string memory what, bytes memory args) internal returns (address addr) {
        bytes memory code = abi.encodePacked(vm.getCode(what), args);
        assembly {
            addr := create(0, add(code, 0x20), mload(code))
        }
        require(addr != address(0), what);
    }
}
