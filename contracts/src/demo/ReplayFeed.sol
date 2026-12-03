// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Demo only, on an anvil fork of Base: installed (anvil_setCode) at the real Chainlink BTC/USD proxy address so the Morpho oracle
/// reads it. The keeper's replayer pushes the real rounds of 2026-12-03, saved from Base mainnet, in order. The values are real;
/// this contract is the mock that delivers them.
contract ReplayFeed {
    address internal constant REPLAYER = 0x000000000000000000000000000000000000dEaD;

    // high slots, so the proxy's own storage at slots 0..n is never read as ours
    struct Round {
        uint80 roundId;
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
    }

    bytes32 internal constant SLOT = keccak256("underwriter.replayfeed.round");

    function push(uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt) external {
        require(msg.sender == REPLAYER, "replayer only");
        Round storage r = _r();
        (r.roundId, r.answer, r.startedAt, r.updatedAt) = (roundId, answer, startedAt, updatedAt);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        Round storage r = _r();
        return (r.roundId, r.answer, r.startedAt, r.updatedAt, r.roundId);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function description() external pure returns (string memory) {
        return "BTC / USD (replay of real Chainlink rounds)";
    }

    function _r() private pure returns (Round storage r) {
        bytes32 s = SLOT;
        assembly {
            r.slot := s
        }
    }
}
