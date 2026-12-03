// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IPyth, PythStructs} from "../interfaces/IPythMin.sol";

/// Pyth's own MockPyth (pyth-sdk-solidity), cut to what the template calls. Used on anvil and the Hedera local node, where the
/// real Pyth contract does not exist. Updates are unsigned here; on Hedera testnet the template calls the real Pyth contract.
contract MockPyth is IPyth {
    uint256 public immutable fee;

    error InsufficientFee();
    error PriceFeedNotFoundWithinRange();

    constructor(uint256 fee_) {
        fee = fee_;
    }

    function getUpdateFee(bytes[] calldata updateData) public view returns (uint256) {
        return fee * updateData.length;
    }

    function parsePriceFeedUpdates(bytes[] calldata updateData, bytes32[] calldata priceIds, uint64 minPublishTime, uint64 maxPublishTime)
        external
        payable
        returns (PythStructs.PriceFeed[] memory feeds)
    {
        if (msg.value < getUpdateFee(updateData)) revert InsufficientFee();
        feeds = new PythStructs.PriceFeed[](priceIds.length);
        for (uint256 i; i < priceIds.length; i++) {
            bool found;
            for (uint256 j; j < updateData.length; j++) {
                PythStructs.PriceFeed memory f = abi.decode(updateData[j], (PythStructs.PriceFeed));
                if (f.id == priceIds[i] && f.price.publishTime >= minPublishTime && f.price.publishTime <= maxPublishTime) {
                    feeds[i] = f;
                    found = true;
                    break;
                }
            }
            if (!found) revert PriceFeedNotFoundWithinRange();
        }
    }

    function createPriceFeedUpdateData(bytes32 id, int64 price, uint64 conf, int32 expo, uint64 publishTime)
        external
        pure
        returns (bytes memory)
    {
        PythStructs.PriceFeed memory f;
        f.id = id;
        f.price = PythStructs.Price(price, conf, expo, publishTime);
        f.emaPrice = f.price;
        return abi.encode(f);
    }
}
