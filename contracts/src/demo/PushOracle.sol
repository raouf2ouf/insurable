// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// The demo market's oracle: a feeder pushes a USD price with 8 decimals (the real BTC path of a past day, replayed), and Morpho
/// reads it scaled to 1e36 x loan decimals / collateral decimals. It is a test oracle and says so: one key moves it.
contract PushOracle {
    address public immutable feeder;
    uint256 public immutable scale; // 10^(36 + loanDecimals - collateralDecimals - 8)
    uint256 public answer; // USD, 8 decimals
    uint256 public updatedAt;

    event Pushed(uint256 answer, uint256 updatedAt);

    error NotFeeder();

    constructor(address feeder_, uint8 loanDecimals, uint8 collateralDecimals, uint256 answer_) {
        feeder = feeder_;
        scale = 10 ** (36 + uint256(loanDecimals) - uint256(collateralDecimals) - 8);
        answer = answer_;
        updatedAt = block.timestamp;
        emit Pushed(answer_, block.timestamp);
    }

    function push(uint256 answer_) external {
        if (msg.sender != feeder) revert NotFeeder();
        answer = answer_;
        updatedAt = block.timestamp;
        emit Pushed(answer_, block.timestamp);
    }

    /// Morpho's IOracle.
    function price() external view returns (uint256) {
        return answer * scale;
    }
}
