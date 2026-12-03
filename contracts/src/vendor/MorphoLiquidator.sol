// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LiquidatorBase, IERC20Min} from "./LiquidatorBase.sol";

struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IMorphoBlue {
    function liquidate(MarketParams memory marketParams, address borrower, uint256 seizedAssets, uint256 repaidShares, bytes calldata data)
        external
        returns (uint256, uint256);
}

/**
 * Morpho Blue liquidations, no flash loan: Morpho sends the seized collateral first and calls onMorphoLiquidate before pulling the
 * repay, so the collateral is sold inside the callback and the repay comes from the proceeds. One per chain.
 */
contract MorphoLiquidator is LiquidatorBase {
    address public immutable morpho;

    struct Params {
        MarketParams market;
        address borrower;
        uint256 seizedAssets; // exactly one of seizedAssets / repaidShares is non-zero (src/engine/sizing.ts morphoLiquidateArgs)
        uint256 repaidShares;
        uint256 minProfit; // in loan units: the bot's gas estimate x margin
        Hop[] hops; // collateral -> loan
    }

    /// Repaid and seized are in Morpho's own Liquidate event of the same transaction.
    event Liquidated(address indexed borrower, address indexed collateral, address indexed loan, uint256 profit);

    constructor(address owner_, address executor_, address morpho_, Routers memory routers_) LiquidatorBase(owner_, executor_, routers_) {
        morpho = morpho_;
    }

    /// Executor only. Returns the profit sent to the owner (what the bot's eth_call reads).
    function liquidate(Params calldata p) external entry returns (uint256) {
        if (p.hops.length == 0 || p.hops[p.hops.length - 1].tokenOut != p.market.loanToken) revert NoRoute();
        IMorphoBlue(morpho).liquidate(p.market, p.borrower, p.seizedAssets, p.repaidShares, abi.encode(p));
        return _profit;
    }

    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata data) external {
        if (msg.sender != morpho || !_inCall) revert Unauthorized();
        Params memory p = abi.decode(data, (Params));
        // the contract holds nothing between transactions: its whole collateral balance is what Morpho just seized
        _sell(p.market.collateralToken, IERC20Min(p.market.collateralToken).balanceOf(address(this)), p.hops);
        uint256 profit = _settle(p.market.loanToken, repaidAssets, p.minProfit, morpho);
        emit Liquidated(p.borrower, p.market.collateralToken, p.market.loanToken, profit);
    }
}
