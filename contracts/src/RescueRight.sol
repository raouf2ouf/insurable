// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {LiquidatorBase, IERC20Min} from "./vendor/LiquidatorBase.sol";
import {MarketParams} from "./vendor/MorphoLiquidator.sol";

interface IMorphoRescue {
    function repay(MarketParams memory marketParams, uint256 assets, uint256 shares, address onBehalf, bytes calldata data)
        external
        returns (uint256, uint256);
    function withdrawCollateral(MarketParams memory marketParams, uint256 assets, address onBehalf, address receiver) external;
    function accrueInterest(MarketParams memory marketParams) external;
    function position(bytes32 id, address user) external view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral);
    function market(bytes32 id)
        external
        view
        returns (
            uint128 totalSupplyAssets,
            uint128 totalSupplyShares,
            uint128 totalBorrowAssets,
            uint128 totalBorrowShares,
            uint128 lastUpdate,
            uint128 fee
        );
    function isAuthorized(address authorizer, address authorized) external view returns (bool);
}

interface IOracleMin {
    function price() external view returns (uint256);
}

/**
 * The rescue right sold with a loan cover: on a covered Morpho Blue position, and only there, the agent's keeper may sell part of the
 * borrower's collateral and repay debt once the loan reaches the trigger LTV, bringing it back under the cover's ceiling. It is the
 * narrow contract the borrower authorizes in Morpho (Morpho's authorization is all-or-nothing, so the limits live here):
 *
 *   - only the keeper (executor) acts, only on a cover the agent (owner) registered, only before the cover expires;
 *   - only at or above the trigger LTV, and the loan must end lower, at or under `maxAfterBps` and at or above `minAfterBps`
 *     (the floor: the keeper cannot sell more than the band needs, nor close the loan, which would also inflate its fee);
 *   - the collateral must sell within `maxSlippageBps` of the oracle price, so the keeper cannot dump it cheaply;
 *   - the agent's fee is at most `feeBps` of the debt repaid; everything the sale raises above debt + fee goes to the borrower;
 *   - it never borrows, never withdraws without repaying in the same call, and holds nothing between transactions.
 *
 * Swaps and settlement reuse LiquidatorBase (Raouf's lw-platform, vendored). Unsold collateral returns to the borrower, never the owner.
 */
contract RescueRight is LiquidatorBase {
    struct Cover {
        uint16 triggerBps; // act at or above this LTV
        uint16 maxAfterBps; // the loan must end at or under this LTV
        uint16 minAfterBps; // ... and at or above this one: no selling beyond what the band needs
        uint16 feeBps; // agent's fee, in bps of the debt repaid (at most 100)
        uint16 maxSlippageBps; // the sale must fetch at least oracle value x (1 - this)
        uint64 expiry; // unix seconds
        uint64 policyId; // the Hedera policy serial this right belongs to
    }

    uint256 private constant ORACLE_SCALE = 1e36;

    address public immutable morpho;
    mapping(bytes32 key => Cover) public covers; // key = keccak256(borrower, market id)

    /// One slice of the collateral sale: `amount` sold through `hops`. A large rescue splits across pools to keep its price.
    struct Sale {
        uint256 amount;
        Hop[] hops;
    }

    address private transient _borrower; // the position being rescued, for the callback and the sweep
    bool private transient _selling; // between slices, the unsold collateral stays here
    uint256 private transient _fee;

    event CoverSet(address indexed borrower, bytes32 indexed marketId, uint64 indexed policyId, Cover cover);
    event CoverEnded(address indexed borrower, bytes32 indexed marketId, uint64 indexed policyId);
    event Deleveraged(
        address indexed borrower,
        bytes32 indexed marketId,
        uint64 indexed policyId,
        uint256 repaid,
        uint256 collateralSold,
        uint256 fee,
        uint256 ltvBeforeBps,
        uint256 ltvAfterBps
    );

    error NoCover();
    error CoverExpired();
    error NotAuthorized();
    error BelowTrigger(uint256 ltvBps, uint256 triggerBps);
    error StillTooHigh(uint256 ltvBps, uint256 maxAfterBps);
    error OverSold(uint256 ltvBps, uint256 minAfterBps);
    error BadCover();
    error SoldTooCheap(uint256 got, uint256 floor);

    constructor(address owner_, address executor_, address morpho_, Routers memory routers_) LiquidatorBase(owner_, executor_, routers_) {
        morpho = morpho_;
    }

    // ---------------------------------------------------------------- covers (agent)

    function marketId(MarketParams memory mp) public pure returns (bytes32) {
        return keccak256(abi.encode(mp));
    }

    function coverKey(address borrower, bytes32 id) public pure returns (bytes32) {
        return keccak256(abi.encode(borrower, id));
    }

    /// The agent registers the right when the policy binds. The trigger must sit under the market's liquidation LTV.
    function setCover(MarketParams calldata mp, address borrower, Cover calldata c) external onlyOwner {
        if (
            c.maxAfterBps >= c.triggerBps || c.minAfterBps == 0 || c.minAfterBps > c.maxAfterBps || c.maxAfterBps - c.minAfterBps > 1000
                || uint256(c.triggerBps) * 1e14 >= mp.lltv || c.feeBps > 100 || c.maxSlippageBps > 1000
                || c.expiry <= block.timestamp
        ) revert BadCover();
        bytes32 id = marketId(mp);
        covers[coverKey(borrower, id)] = c;
        emit CoverSet(borrower, id, c.policyId, c);
    }

    function endCover(MarketParams calldata mp, address borrower) external onlyOwner {
        bytes32 id = marketId(mp);
        bytes32 k = coverKey(borrower, id);
        uint64 pid = covers[k].policyId;
        delete covers[k];
        emit CoverEnded(borrower, id, pid);
    }

    // ---------------------------------------------------------------- views

    /// LTV in bps from Morpho's stored totals and the market's own oracle (call after accrueInterest for the exact figure).
    function ltvBps(MarketParams memory mp, address borrower) public view returns (uint256) {
        bytes32 id = marketId(mp);
        (, uint128 borrowShares, uint128 collateral) = IMorphoRescue(morpho).position(id, borrower);
        if (borrowShares == 0) return 0;
        if (collateral == 0) return type(uint256).max;
        (,, uint128 tba, uint128 tbs,,) = IMorphoRescue(morpho).market(id);
        uint256 debt = _toAssetsUp(borrowShares, tba, tbs);
        uint256 value = uint256(collateral) * IOracleMin(mp.oracle).price() / ORACLE_SCALE;
        if (value == 0) return type(uint256).max;
        return debt * 10_000 / value;
    }

    /// Morpho's SharesMathLib.toAssetsUp (virtual shares 1e6, virtual assets 1).
    function _toAssetsUp(uint256 shares, uint256 totalAssets, uint256 totalShares) private pure returns (uint256) {
        uint256 num = shares * (totalAssets + 1);
        uint256 den = totalShares + 1e6;
        return (num + den - 1) / den;
    }

    // ---------------------------------------------------------------- the rescue (keeper)

    /// Repays `repayAssets` of the borrower's debt with the proceeds of its collateral, sold in `sales` (one or more slices, each
    /// through its own route). The keeper sizes everything off-chain; this contract only checks the limits above. Returns the fee.
    function deleverage(MarketParams calldata mp, address borrower, uint256 repayAssets, Sale[] calldata sales)
        external
        entry
        returns (uint256 fee)
    {
        (bytes32 id, Cover memory c) = _activeCover(mp, borrower);
        IMorphoRescue(morpho).accrueInterest(mp);
        uint256 before = ltvBps(mp, borrower);
        if (before < c.triggerBps) revert BelowTrigger(before, c.triggerBps);

        _borrower = borrower;
        _repay(mp, borrower, repayAssets, abi.encode(mp, borrower, _total(mp.loanToken, sales), c, sales));

        uint256 afterLtv = ltvBps(mp, borrower);
        if (afterLtv > c.maxAfterBps || afterLtv >= before) revert StillTooHigh(afterLtv, c.maxAfterBps);
        if (afterLtv < c.minAfterBps) revert OverSold(afterLtv, c.minAfterBps); // a fully repaid loan reads 0 and lands here
        fee = _fee;
        emit Deleveraged(borrower, id, c.policyId, repayAssets, _total(mp.loanToken, sales), fee, before, afterLtv);
        _profit = fee;
    }

    function _repay(MarketParams calldata mp, address borrower, uint256 repayAssets, bytes memory data) private {
        IMorphoRescue(morpho).repay(mp, repayAssets, 0, borrower, data);
    }

    function _activeCover(MarketParams calldata mp, address borrower) private view returns (bytes32 id, Cover memory c) {
        id = marketId(mp);
        c = covers[coverKey(borrower, id)];
        if (c.expiry == 0) revert NoCover();
        if (block.timestamp > c.expiry) revert CoverExpired();
        if (!IMorphoRescue(morpho).isAuthorized(borrower, address(this))) revert NotAuthorized();
    }

    /// Every slice must end in the loan token; returns the collateral sold in all.
    function _total(address loanToken, Sale[] calldata sales) private pure returns (uint256 total) {
        for (uint256 i; i < sales.length; i++) {
            Hop[] calldata h = sales[i].hops;
            if (h.length == 0 || h[h.length - 1].tokenOut != loanToken) revert NoRoute();
            total += sales[i].amount;
        }
        if (total == 0) revert NoRoute();
    }

    /// Morpho calls this after booking the repayment and before pulling the loan tokens.
    function onMorphoRepay(uint256 assets, bytes calldata data) external {
        if (msg.sender != morpho || !_inCall) revert Unauthorized();
        (MarketParams memory mp, address borrower, uint256 collateralIn, Cover memory c, Sale[] memory sales) =
            abi.decode(data, (MarketParams, address, uint256, Cover, Sale[]));
        IMorphoRescue(morpho).withdrawCollateral(mp, collateralIn, borrower, address(this));
        uint256 got;
        _selling = true;
        for (uint256 i; i < sales.length; i++) {
            got += _sell(mp.collateralToken, sales[i].amount, sales[i].hops);
        }
        _selling = false;
        _sweep(mp.collateralToken); // whatever the pools could not fill goes back to the borrower
        _checkPrice(mp.oracle, collateralIn, got, c.maxSlippageBps);
        _fee = _pay(mp.loanToken, borrower, assets, c.feeBps);
    }

    function _checkPrice(address oracle, uint256 collateralIn, uint256 got, uint256 maxSlippageBps) private view {
        uint256 fair = collateralIn * IOracleMin(oracle).price() / ORACLE_SCALE;
        uint256 floor = fair * (10_000 - maxSlippageBps) / 10_000;
        if (got < floor) revert SoldTooCheap(got, floor);
    }

    /// Fee to the agent, the rest above the debt to the borrower, exactly the debt approved for Morpho's pull.
    function _pay(address loanToken, address borrower, uint256 assets, uint256 feeBps) private returns (uint256 fee) {
        fee = assets * feeBps / 10_000;
        uint256 bal = IERC20Min(loanToken).balanceOf(address(this));
        if (bal < assets + fee) revert NotProfitable(bal, assets + fee);
        if (fee > 0) _transfer(loanToken, owner, fee);
        uint256 surplus = bal - assets - fee;
        if (surplus > 0) _transfer(loanToken, borrower, surplus);
        _approve(loanToken, morpho, assets);
    }

    /// Collateral a pool could not fill belongs to the borrower being rescued, never to the owner.
    function _sweep(address token) internal override {
        if (_selling) return;
        uint256 left = IERC20Min(token).balanceOf(address(this));
        if (left > 0) _transfer(token, _borrower == address(0) ? owner : _borrower, left);
    }
}
