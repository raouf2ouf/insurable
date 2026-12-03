// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CoverPolicy} from "./CoverPolicy.sol";

/**
 * Writes policies as clones of the one reviewed template. The agent (owner) passes parameters and the reserve; the factory checks
 * them against the recipe's capacity. A recipe the agent composed for a new risk starts with a small capacity, raised only by the
 * agent's code schedule as that recipe builds a settled track record on HCS (the model never sets capacity).
 */
contract CoverFactory {
    address public immutable template;
    address public owner;
    mapping(bytes32 recipeId => uint256) public recipeCap; // the most one policy of this recipe may pay
    address[] public policies;

    event RecipeCapacity(bytes32 indexed recipeId, uint256 cap, string reason);
    event PolicyWritten(address indexed policy, bytes32 indexed recipeId, uint64 indexed policySerial, address buyer, uint256 cap);

    error NotOwner();
    error OverCapacity(uint256 cap, uint256 allowed);
    error WrongReserve();
    error BadTerms();

    constructor(address owner_) {
        owner = owner_;
        template = address(new CoverPolicy());
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function setRecipeCap(bytes32 recipeId, uint256 cap, string calldata reason) external onlyOwner {
        recipeCap[recipeId] = cap;
        emit RecipeCapacity(recipeId, cap, reason);
    }

    function write(CoverPolicy.Terms calldata t) external payable onlyOwner returns (address policy) {
        if (t.cap > recipeCap[t.recipeId]) revert OverCapacity(t.cap, recipeCap[t.recipeId]);
        if (msg.value != t.cap) revert WrongReserve();
        if (t.end <= t.start || t.buyer == address(0) || t.cap == 0) revert BadTerms();
        if (t.kind == CoverPolicy.Kind.Attested && t.attester == address(0)) revert BadTerms();
        if (t.kind == CoverPolicy.Kind.PythPrice && (t.pyth == address(0) || t.feedId == bytes32(0))) revert BadTerms();
        if (t.payout == CoverPolicy.Payout.Linear && t.ref <= 0) revert BadTerms();
        policy = _clone(template);
        CoverPolicy(policy).initialize{value: msg.value}(owner, t);
        policies.push(policy);
        emit PolicyWritten(policy, t.recipeId, t.policySerial, t.buyer, t.cap);
    }

    function policyCount() external view returns (uint256) {
        return policies.length;
    }

    /// EIP-1167 minimal proxy: every policy runs the template's code, byte for byte.
    function _clone(address impl) private returns (address instance) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000)
            mstore(add(ptr, 0x14), shl(0x60, impl))
            mstore(add(ptr, 0x28), 0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000)
            instance := create(0, ptr, 0x37)
        }
        if (instance == address(0)) revert BadTerms();
    }
}
