// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
}

interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface ISlipstreamRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IAerodromeRouter {
    struct Route {
        address from;
        address to;
        bool stable;
        address factory;
    }
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, Route[] calldata routes, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
}

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IWETH {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface ICurveStable {
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external;
}

interface ICurveCrypto {
    function exchange(uint256 i, uint256 j, uint256 dx, uint256 minDy) external;
}

/**
 * What every liquidator shares (docs/design-live-bot.md). Never deployed alone: each protocol's liquidator inherits it.
 *
 * Invariants: only the executor starts a liquidation, only the owner changes anything or moves funds; the contract holds nothing
 * between transactions (profit leaves for the owner in the same transaction, approvals end at zero); a liquidation that does not
 * leave `minProfit` reverts; callbacks are accepted only from the expected protocol and only during our own call; no delegatecall,
 * no upgrade, no arbitrary call: swaps are built here, on routers fixed at construction, for the amount actually seized.
 */
abstract contract LiquidatorBase {
    /// How to call each kind of venue is fixed here; which pool, fee or tick spacing is the bot's choice per hop (docs/design-live-bot.md).
    ///   UniV3       param = fee tier
    ///   Slipstream  param = tick spacing
    ///   AeroV2      param = 1 stable, 0 volatile
    ///   UniV4       param = tick spacing, param2 = fee, target = hooks (address(0) for none); the key's currencies are the two tokens
    ///   UniV4Native as UniV4, but the pool trades native ETH where we hold WETH (its currency is address(0)): WETH is unwrapped
    ///               before paying and native output is wrapped back, so the contract never ends a swap holding ETH
    ///   CurveStable target = pool, param = i, param2 = j (int128 indices: stable-ng, plain)
    ///   CurveCrypto target = pool, param = i, param2 = j (uint256 indices: twocrypto, tricrypto)
    enum Venue {
        UniV3,
        Slipstream,
        AeroV2,
        UniV4,
        UniV4Native,
        CurveStable,
        CurveCrypto
    }

    struct Hop {
        Venue venue;
        address tokenOut;
        int24 param;
        uint24 param2;
        address target;
    }

    /// The fixed venues of one chain (address(0) where a venue does not exist there).
    struct Routers {
        address uni; // Uniswap v3 SwapRouter02
        address slip; // Aerodrome Slipstream SwapRouter
        address aero; // Aerodrome v2 Router
        address aeroFactory;
        address v4; // Uniswap v4 PoolManager
        address weth; // the chain's WETH (native ETH v4 pools)
    }

    address public immutable owner;
    address public immutable uniRouter;
    address public immutable slipRouter;
    address public immutable aeroRouter;
    address public immutable aeroFactory;
    address public immutable v4PoolManager;
    address public immutable weth;

    address public executor;
    bool public paused;

    bool internal transient _inCall; // set by the entry function: callbacks are only ours while it runs
    bool private transient _inV4; // set around our own PoolManager.unlock: its callback is only ours while it runs
    uint256 internal transient _profit; // what the entry returns, for the bot's eth_call

    event ExecutorSet(address executor);
    event Paused(bool paused);
    event Rescued(address token, uint256 amount);

    error Unauthorized();
    error IsPaused();
    error NoRoute();
    error SwapFailed(uint8 hop);
    error NotProfitable(uint256 balance, uint256 required);
    error TokenCallFailed(address token);
    error V4Overcharged(uint256 owed, uint256 amountIn);

    constructor(address owner_, address executor_, Routers memory r) {
        owner = owner_;
        executor = executor_;
        uniRouter = r.uni;
        slipRouter = r.slip;
        aeroRouter = r.aero;
        aeroFactory = r.aeroFactory;
        v4PoolManager = r.v4;
        weth = r.weth;
        emit ExecutorSet(executor_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    /// The entry: executor only, not paused; marks the call so the protocol's callback is accepted.
    modifier entry() {
        if (msg.sender != executor) revert Unauthorized();
        if (paused) revert IsPaused();
        _inCall = true;
        _;
        _inCall = false;
    }

    function setExecutor(address executor_) external onlyOwner {
        executor = executor_;
        emit ExecutorSet(executor_);
    }

    function pause(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    /// Anything stranded (the invariant says nothing should be), to the owner.
    function rescue(address token, uint256 amount) external onlyOwner {
        _transfer(token, owner, amount);
        emit Rescued(token, amount);
    }

    /// Sells `amountIn` of `tokenIn` through `hops` (one or two), each on its venue, exact approval set and cleared. Returns the last
    /// hop's output, measured as a balance change (a venue that pays elsewhere leaves nothing to settle).
    function _sell(address tokenIn, uint256 amountIn, Hop[] memory hops) internal returns (uint256 out) {
        if (hops.length == 0 || hops.length > 2) revert NoRoute();
        for (uint256 i = 0; i < hops.length; i++) {
            Hop memory h = hops[i];
            uint256 before = IERC20Min(h.tokenOut).balanceOf(address(this));
            bool ok = h.venue == Venue.UniV4 || h.venue == Venue.UniV4Native
                ? _swapV4(h, tokenIn, amountIn, h.venue == Venue.UniV4Native)
                : _swapRouter(h, tokenIn, amountIn);
            // forge-lint: disable-next-line(unsafe-typecast) -- i < hops.length <= 2
            if (!ok) revert SwapFailed(uint8(i));
            out = IERC20Min(h.tokenOut).balanceOf(address(this)) - before;
            // a pool that fills less than the whole input (liquidity exhausted) leaves the rest here: it goes to the owner now, so the
            // contract still ends the transaction empty (it held nothing before: its whole balance is this liquidation's)
            _sweep(tokenIn);
            tokenIn = h.tokenOut;
            amountIn = out;
        }
    }

    function _sweep(address token) internal virtual {
        uint256 left = IERC20Min(token).balanceOf(address(this));
        if (left > 0) _transfer(token, owner, left);
    }

    /// The venues reached through an approval and one call: Uniswap v3, Slipstream, Aerodrome v2, Curve.
    function _swapRouter(Hop memory h, address tokenIn, uint256 amountIn) private returns (bool ok) {
        address target = h.venue == Venue.UniV3
            ? uniRouter
            : h.venue == Venue.Slipstream ? slipRouter : h.venue == Venue.AeroV2 ? aeroRouter : h.target;
        if (target == address(0)) revert NoRoute();
        _approve(tokenIn, target, amountIn);
        bytes memory data;
        if (h.venue == Venue.UniV3) {
            // forge-lint: disable-next-line(unsafe-typecast) -- a Uniswap v3 fee tier (100..10000), positive
            data = abi.encodeCall(ISwapRouter02.exactInputSingle, (ISwapRouter02.ExactInputSingleParams(tokenIn, h.tokenOut, uint24(h.param), address(this), amountIn, 0, 0)));
        } else if (h.venue == Venue.Slipstream) {
            data = abi.encodeCall(
                ISlipstreamRouter.exactInputSingle,
                (ISlipstreamRouter.ExactInputSingleParams(tokenIn, h.tokenOut, h.param, address(this), block.timestamp, amountIn, 0, 0))
            );
        } else if (h.venue == Venue.AeroV2) {
            IAerodromeRouter.Route[] memory r = new IAerodromeRouter.Route[](1);
            r[0] = IAerodromeRouter.Route(tokenIn, h.tokenOut, h.param == 1, aeroFactory);
            data = abi.encodeCall(IAerodromeRouter.swapExactTokensForTokens, (amountIn, 0, r, address(this), block.timestamp));
        } else if (h.venue == Venue.CurveStable) {
            // forge-lint: disable-next-line(unsafe-typecast) -- a coin index (0..7)
            data = abi.encodeCall(ICurveStable.exchange, (int128(h.param), int128(uint128(h.param2)), amountIn, 0));
        } else {
            // forge-lint: disable-next-line(unsafe-typecast) -- a coin index (0..7)
            data = abi.encodeCall(ICurveCrypto.exchange, (uint256(uint24(h.param)), uint256(h.param2), amountIn, 0));
        }
        (ok,) = target.call(data);
        _approve(tokenIn, target, 0);
    }

    /// Uniswap v4: one exact-input swap inside our own PoolManager.unlock, paid by transfer and settle (no approval). With `native`,
    /// the WETH side trades as native ETH: unwrapped before, and whatever ETH is left after (unspent input or native output) wrapped.
    function _swapV4(Hop memory h, address tokenIn, uint256 amountIn, bool native) private returns (bool) {
        if (v4PoolManager == address(0)) revert NoRoute();
        address cIn = tokenIn;
        address cOut = h.tokenOut;
        if (native) {
            if (weth == address(0)) revert NoRoute();
            if (tokenIn == weth) {
                cIn = address(0);
                IWETH(weth).withdraw(amountIn);
            } else if (h.tokenOut == weth) {
                cOut = address(0);
            } else {
                revert NoRoute();
            }
        }
        (address c0, address c1) = cIn < cOut ? (cIn, cOut) : (cOut, cIn);
        uint256 ethBefore = address(this).balance - (cIn == address(0) ? amountIn : 0);
        _inV4 = true;
        IPoolManager(v4PoolManager).unlock(abi.encode(PoolKey(c0, c1, h.param2, h.param, h.target), cIn, amountIn));
        _inV4 = false;
        // only the ETH this swap left (unspent input or native output), never a balance that was here before
        if (native && address(this).balance > ethBefore) IWETH(weth).deposit{value: address(this).balance - ethBefore}();
        return true;
    }

    /// ETH arrives only from WETH (an unwrap) or the PoolManager (a native output), and is wrapped back before the swap ends.
    receive() external payable {
        if (msg.sender != weth && msg.sender != v4PoolManager) revert Unauthorized();
    }

    uint160 private constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != v4PoolManager || !_inV4) revert Unauthorized();
        (PoolKey memory key, address tokenIn, uint256 amountIn) = abi.decode(data, (PoolKey, address, uint256));
        bool zeroForOne = tokenIn == key.currency0;
        int256 delta = IPoolManager(v4PoolManager).swap(
            key, SwapParams(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE), ""
        );
        // BalanceDelta: amount0 in the upper 128 bits, amount1 in the lower; negative = owed by us
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        int128 dIn = zeroForOne ? d0 : d1;
        int128 dOut = zeroForOne ? d1 : d0;
        uint256 owed = dIn < 0 ? uint256(uint128(-dIn)) : 0;
        // a hook can move the deltas: never pay more than the amount we chose to sell
        if (owed > amountIn) revert V4Overcharged(owed, amountIn);
        if (owed > 0) {
            if (tokenIn == address(0)) {
                IPoolManager(v4PoolManager).settle{value: owed}();
            } else {
                IPoolManager(v4PoolManager).sync(tokenIn);
                _transfer(tokenIn, v4PoolManager, owed);
                IPoolManager(v4PoolManager).settle();
            }
        }
        if (dOut > 0) IPoolManager(v4PoolManager).take(zeroForOne ? key.currency1 : key.currency0, address(this), uint256(uint128(dOut)));
        return "";
    }

    /// The end of every liquidation: the balance of `token` above `owed` (what the flash loan or the callback still pulls) must be at
    /// least `minProfit`; it all goes to the owner, and `spender` is approved for exactly `owed`.
    function _settle(address token, uint256 owed, uint256 minProfit, address spender) internal returns (uint256 profit) {
        uint256 bal = IERC20Min(token).balanceOf(address(this));
        if (bal < owed + minProfit) revert NotProfitable(bal, owed + minProfit);
        profit = bal - owed;
        if (profit > 0) _transfer(token, owner, profit);
        if (owed > 0) _approve(token, spender, owed);
        _profit = profit;
    }

    // ERC20 calls that tolerate tokens returning nothing (USDT-style); approvals always go through zero.
    function _approve(address token, address spender, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    function _transfer(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TokenCallFailed(token);
    }
}
