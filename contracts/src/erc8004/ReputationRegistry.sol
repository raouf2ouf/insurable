// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";

/// @title ERC-8004 Reputation Registry (Draft, as published at eips.ethereum.org/EIPS/eip-8004, read 2026-12-03)
/// @notice Any address may leave feedback on a registered agent, except the agent's owner and its approved operators.
/// Written for this project from the spec text; not the authors' reference code. Unaudited.
/// Choices the spec leaves open: the identity registry is set in the constructor (no proxy, so no initialize());
/// feedback indexes start at 1 per (agent, client); getSummary returns the mean of matching, unrevoked feedback scaled
/// to 18 decimals; an empty tag filter matches any tag. readAllFeedback is not implemented.
contract ReputationRegistry {
    struct Feedback {
        int128 value;
        uint8 valueDecimals;
        string tag1;
        string tag2;
        bool isRevoked;
    }

    address private immutable _identity;
    mapping(uint256 => mapping(address => Feedback[])) private _feedback; // index i+1 at position i
    mapping(uint256 => address[]) private _clients;
    mapping(uint256 => mapping(address => bool)) private _isClient;
    mapping(uint256 => mapping(address => mapping(uint64 => uint64))) private _responseTotal;
    mapping(uint256 => mapping(address => mapping(uint64 => mapping(address => uint64)))) private _responseBy;

    event NewFeedback(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        int128 value,
        uint8 valueDecimals,
        string indexed indexedTag1,
        string tag1,
        string tag2,
        string endpoint,
        string feedbackURI,
        bytes32 feedbackHash
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex);
    event ResponseAppended(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, address indexed responder, string responseURI, bytes32 responseHash);

    error SelfFeedback();
    error BadDecimals();
    error NoSuchFeedback();
    error AlreadyRevoked();
    error NoClients();

    constructor(address identityRegistry_) {
        _identity = identityRegistry_;
    }

    function getIdentityRegistry() external view returns (address identityRegistry) {
        return _identity;
    }

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string memory tag1,
        string memory tag2,
        string memory endpoint,
        string memory feedbackURI,
        bytes32 feedbackHash
    ) external {
        if (valueDecimals > 18) revert BadDecimals();
        _checkNotSelf(agentId);
        uint64 index = _store(agentId, value, valueDecimals, tag1, tag2);
        emit NewFeedback(agentId, msg.sender, index, value, valueDecimals, tag1, tag1, tag2, endpoint, feedbackURI, feedbackHash);
    }

    function _checkNotSelf(uint256 agentId) private view {
        IERC721 id = IERC721(_identity);
        address owner = id.ownerOf(agentId); // reverts for an unregistered agent
        if (msg.sender == owner || id.getApproved(agentId) == msg.sender || id.isApprovedForAll(owner, msg.sender)) revert SelfFeedback();
    }

    function _store(uint256 agentId, int128 value, uint8 valueDecimals, string memory tag1, string memory tag2) private returns (uint64) {
        _feedback[agentId][msg.sender].push(Feedback(value, valueDecimals, tag1, tag2, false));
        if (!_isClient[agentId][msg.sender]) {
            _isClient[agentId][msg.sender] = true;
            _clients[agentId].push(msg.sender);
        }
        return uint64(_feedback[agentId][msg.sender].length);
    }

    function revokeFeedback(uint256 agentId, uint64 feedbackIndex) external {
        Feedback storage f = _get(agentId, msg.sender, feedbackIndex);
        if (f.isRevoked) revert AlreadyRevoked();
        f.isRevoked = true;
        emit FeedbackRevoked(agentId, msg.sender, feedbackIndex);
    }

    function appendResponse(uint256 agentId, address clientAddress, uint64 feedbackIndex, string calldata responseURI, bytes32 responseHash) external {
        _get(agentId, clientAddress, feedbackIndex);
        _responseTotal[agentId][clientAddress][feedbackIndex]++;
        _responseBy[agentId][clientAddress][feedbackIndex][msg.sender]++;
        emit ResponseAppended(agentId, clientAddress, feedbackIndex, msg.sender, responseURI, responseHash);
    }

    function getSummary(uint256 agentId, address[] calldata clientAddresses, string memory tag1, string memory tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        if (clientAddresses.length == 0) revert NoClients();
        int256 sum;
        for (uint256 c; c < clientAddresses.length; c++) {
            (uint64 n, int256 s) = _sumClient(_feedback[agentId][clientAddresses[c]], tag1, tag2);
            count += n;
            sum += s;
        }
        summaryValueDecimals = 18;
        summaryValue = count == 0 ? int128(0) : int128(sum / int256(uint256(count)));
    }

    /// @dev Sum of one client's unrevoked feedback matching the tags (empty tag = any), scaled to 18 decimals.
    function _sumClient(Feedback[] storage fs, string memory tag1, string memory tag2) private view returns (uint64 n, int256 sum) {
        for (uint256 i; i < fs.length; i++) {
            Feedback storage f = fs[i];
            if (f.isRevoked || !_tagMatches(f.tag1, tag1) || !_tagMatches(f.tag2, tag2)) continue;
            sum += int256(f.value) * int256(10 ** (18 - f.valueDecimals));
            n++;
        }
    }

    function _tagMatches(string storage have, string memory want) private view returns (bool) {
        return bytes(want).length == 0 || keccak256(bytes(have)) == keccak256(bytes(want));
    }

    function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex)
        external
        view
        returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked)
    {
        Feedback storage f = _get(agentId, clientAddress, feedbackIndex);
        return (f.value, f.valueDecimals, f.tag1, f.tag2, f.isRevoked);
    }

    function getResponseCount(uint256 agentId, address clientAddress, uint64 feedbackIndex, address[] calldata responders) external view returns (uint64 count) {
        if (responders.length == 0) return _responseTotal[agentId][clientAddress][feedbackIndex];
        for (uint256 i; i < responders.length; i++) count += _responseBy[agentId][clientAddress][feedbackIndex][responders[i]];
    }

    function getClients(uint256 agentId) external view returns (address[] memory) {
        return _clients[agentId];
    }

    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64) {
        return uint64(_feedback[agentId][clientAddress].length);
    }

    function _get(uint256 agentId, address clientAddress, uint64 feedbackIndex) private view returns (Feedback storage) {
        Feedback[] storage fs = _feedback[agentId][clientAddress];
        if (feedbackIndex == 0 || feedbackIndex > fs.length) revert NoSuchFeedback();
        return fs[feedbackIndex - 1];
    }
}
