// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title ERC-8004 Identity Registry (Draft, as published at eips.ethereum.org/EIPS/eip-8004, read 2026-12-03)
/// @notice Each agent is an ERC-721 token: agentId = tokenId, agentURI = tokenURI (the registration file).
/// Written for this project from the spec text; not the authors' reference code. Unaudited.
/// Choices the spec leaves open: agentIds start at 1; the EIP-712 type for agentWallet is
/// AgentWallet(uint256 agentId,address newWallet,uint256 deadline).
contract IdentityRegistry is ERC721URIStorage, EIP712 {
    struct MetadataEntry {
        string metadataKey;
        bytes metadataValue;
    }

    bytes32 public constant AGENT_WALLET_TYPEHASH = keccak256("AgentWallet(uint256 agentId,address newWallet,uint256 deadline)");
    bytes32 private constant AGENT_WALLET_KEY = keccak256("agentWallet");

    uint256 private _next = 1;
    mapping(uint256 => mapping(string => bytes)) private _metadata;
    mapping(uint256 => address) private _agentWallet;

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue);
    event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy);

    error NotOwnerOrOperator();
    error ReservedKey();
    error Expired();
    error BadSignature();

    constructor() ERC721("ERC-8004 Agent", "AGENT") EIP712("ERC8004IdentityRegistry", "1") {}

    // ------------------------------------------------------------------ registration

    function register(string calldata agentURI, MetadataEntry[] calldata metadata) external returns (uint256 agentId) {
        agentId = _register(agentURI);
        for (uint256 i; i < metadata.length; i++) _setMetadata(agentId, metadata[i].metadataKey, metadata[i].metadataValue);
    }

    function register(string calldata agentURI) external returns (uint256 agentId) {
        agentId = _register(agentURI);
    }

    function register() external returns (uint256 agentId) {
        agentId = _register("");
    }

    function _register(string memory agentURI) internal returns (uint256 agentId) {
        agentId = _next++;
        _mint(msg.sender, agentId);
        if (bytes(agentURI).length > 0) _setTokenURI(agentId, agentURI);
        _agentWallet[agentId] = msg.sender;
        emit MetadataSet(agentId, "agentWallet", "agentWallet", abi.encodePacked(msg.sender));
        emit Registered(agentId, agentURI, msg.sender);
    }

    // ------------------------------------------------------------------ URI and metadata (owner or operator)

    modifier onlyOwnerOrOperator(uint256 agentId) {
        if (!_isAuthorized(_requireOwned(agentId), msg.sender, agentId)) revert NotOwnerOrOperator();
        _;
    }

    function setAgentURI(uint256 agentId, string calldata newURI) external onlyOwnerOrOperator(agentId) {
        _setTokenURI(agentId, newURI);
        emit URIUpdated(agentId, newURI, msg.sender);
    }

    function setMetadata(uint256 agentId, string memory metadataKey, bytes memory metadataValue) external onlyOwnerOrOperator(agentId) {
        _setMetadata(agentId, metadataKey, metadataValue);
    }

    function getMetadata(uint256 agentId, string memory metadataKey) external view returns (bytes memory) {
        if (keccak256(bytes(metadataKey)) == AGENT_WALLET_KEY) return abi.encodePacked(_agentWallet[agentId]);
        return _metadata[agentId][metadataKey];
    }

    function _setMetadata(uint256 agentId, string memory metadataKey, bytes memory metadataValue) internal {
        if (keccak256(bytes(metadataKey)) == AGENT_WALLET_KEY) revert ReservedKey();
        _metadata[agentId][metadataKey] = metadataValue;
        emit MetadataSet(agentId, metadataKey, metadataKey, metadataValue);
    }

    // ------------------------------------------------------------------ agentWallet: proven by the new wallet's signature

    function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes calldata signature) external onlyOwnerOrOperator(agentId) {
        if (block.timestamp > deadline) revert Expired();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(AGENT_WALLET_TYPEHASH, agentId, newWallet, deadline)));
        if (!SignatureChecker.isValidSignatureNow(newWallet, digest, signature)) revert BadSignature();
        _agentWallet[agentId] = newWallet;
        emit MetadataSet(agentId, "agentWallet", "agentWallet", abi.encodePacked(newWallet));
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _agentWallet[agentId];
    }

    function unsetAgentWallet(uint256 agentId) external onlyOwnerOrOperator(agentId) {
        delete _agentWallet[agentId];
        emit MetadataSet(agentId, "agentWallet", "agentWallet", "");
    }

    /// @dev A transfer clears agentWallet; the new owner must prove a wallet again.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = super._update(to, tokenId, auth);
        if (from != address(0) && to != address(0) && _agentWallet[tokenId] != address(0)) {
            delete _agentWallet[tokenId];
            emit MetadataSet(tokenId, "agentWallet", "agentWallet", "");
        }
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
