// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Compiles Uniswap v4 core and its test routers (unmodified, from lib/) so the local chain and tests can deploy them with deployCode.
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
