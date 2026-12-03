// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// The two Pyth calls the policy template needs, with Pyth's structs (from pyth-network/pyth-sdk-solidity, Apache-2.0).
library PythStructs {
    struct Price {
        int64 price;
        uint64 conf;
        int32 expo;
        uint256 publishTime;
    }

    struct PriceFeed {
        bytes32 id;
        Price price;
        Price emaPrice;
    }
}

interface IPyth {
    function getUpdateFee(bytes[] calldata updateData) external view returns (uint256 feeAmount);
    function parsePriceFeedUpdates(bytes[] calldata updateData, bytes32[] calldata priceIds, uint64 minPublishTime, uint64 maxPublishTime)
        external
        payable
        returns (PythStructs.PriceFeed[] memory priceFeeds);
}
