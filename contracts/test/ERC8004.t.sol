// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IdentityRegistry} from "../src/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../src/erc8004/ReputationRegistry.sol";

contract ERC8004Test is Test {
    IdentityRegistry id;
    ReputationRegistry rep;
    address agentOwner = makeAddr("underwriter");
    address buyer = makeAddr("buyer");
    address buyer2 = makeAddr("buyer2");
    uint256 agentId;

    function setUp() public {
        id = new IdentityRegistry();
        rep = new ReputationRegistry(address(id));
        vm.prank(agentOwner);
        agentId = id.register("data:application/json;base64,e30=");
    }

    // ---------------------------------------------------------------- identity

    function test_register_mintsToCaller_setsUriAndWallet() public view {
        assertEq(agentId, 1);
        assertEq(id.ownerOf(agentId), agentOwner);
        assertEq(id.tokenURI(agentId), "data:application/json;base64,e30=");
        assertEq(id.getAgentWallet(agentId), agentOwner);
        assertEq(id.getMetadata(agentId, "agentWallet"), abi.encodePacked(agentOwner));
    }

    function test_register_withMetadata_rejectsReservedKey() public {
        IdentityRegistry.MetadataEntry[] memory m = new IdentityRegistry.MetadataEntry[](1);
        m[0] = IdentityRegistry.MetadataEntry("agentWallet", abi.encodePacked(buyer));
        vm.expectRevert(IdentityRegistry.ReservedKey.selector);
        id.register("x", m);
        m[0] = IdentityRegistry.MetadataEntry("hcsTopic", bytes("0.0.1032"));
        uint256 a = id.register("x", m);
        assertEq(id.getMetadata(a, "hcsTopic"), bytes("0.0.1032"));
    }

    function test_setAgentURI_onlyOwnerOrOperator() public {
        vm.prank(buyer);
        vm.expectRevert(IdentityRegistry.NotOwnerOrOperator.selector);
        id.setAgentURI(agentId, "evil");
        vm.prank(agentOwner);
        id.setAgentURI(agentId, "ipfs://new");
        assertEq(id.tokenURI(agentId), "ipfs://new");
    }

    function test_setAgentWallet_needsNewWalletSignature() public {
        (address w, uint256 pk) = makeAddrAndKey("wallet");
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(id.AGENT_WALLET_TYPEHASH(), agentId, w, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", id.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);

        // signed by someone else: rejected
        (, uint256 otherPk) = makeAddrAndKey("other");
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(otherPk, digest);
        vm.prank(agentOwner);
        vm.expectRevert(IdentityRegistry.BadSignature.selector);
        id.setAgentWallet(agentId, w, deadline, abi.encodePacked(r2, s2, v2));

        vm.prank(agentOwner);
        id.setAgentWallet(agentId, w, deadline, abi.encodePacked(r, s, v));
        assertEq(id.getAgentWallet(agentId), w);

        vm.warp(deadline + 1);
        vm.prank(agentOwner);
        vm.expectRevert(IdentityRegistry.Expired.selector);
        id.setAgentWallet(agentId, w, deadline, abi.encodePacked(r, s, v));
    }

    function test_transfer_clearsAgentWallet() public {
        vm.prank(agentOwner);
        id.transferFrom(agentOwner, buyer2, agentId);
        assertEq(id.getAgentWallet(agentId), address(0));
    }

    // ---------------------------------------------------------------- reputation

    function test_feedback_ownerAndOperatorCannotRateThemselves() public {
        vm.prank(agentOwner);
        vm.expectRevert(ReputationRegistry.SelfFeedback.selector);
        rep.giveFeedback(agentId, 100, 0, "claim-paid", "", "", "", bytes32(0));

        vm.prank(agentOwner);
        id.setApprovalForAll(buyer2, true);
        vm.prank(buyer2);
        vm.expectRevert(ReputationRegistry.SelfFeedback.selector);
        rep.giveFeedback(agentId, 100, 0, "claim-paid", "", "", "", bytes32(0));
    }

    function test_feedback_unregisteredAgentReverts() public {
        vm.prank(buyer);
        vm.expectRevert();
        rep.giveFeedback(99, 100, 0, "claim-paid", "", "", "", bytes32(0));
    }

    function test_feedback_decimalsCapped() public {
        vm.prank(buyer);
        vm.expectRevert(ReputationRegistry.BadDecimals.selector);
        rep.giveFeedback(agentId, 1, 19, "", "", "", "", bytes32(0));
    }

    function test_feedback_storeReadSummaryRevoke() public {
        vm.prank(buyer);
        rep.giveFeedback(agentId, 21096, 0, "net-saving-usd", "morpho-loan", "", "data:x", keccak256("x"));
        vm.prank(buyer2);
        rep.giveFeedback(agentId, 100, 0, "claim-paid", "USDC/USD", "", "", bytes32(0));
        vm.prank(buyer2);
        rep.giveFeedback(agentId, 5050, 2, "claim-paid", "USDC/USD", "", "", bytes32(0)); // 50.50

        assertEq(rep.getLastIndex(agentId, buyer2), 2);
        (int128 v, uint8 d, string memory t1, string memory t2, bool revoked) = rep.readFeedback(agentId, buyer, 1);
        assertEq(v, 21096);
        assertEq(d, 0);
        assertEq(t1, "net-saving-usd");
        assertEq(t2, "morpho-loan");
        assertFalse(revoked);

        address[] memory clients = rep.getClients(agentId);
        assertEq(clients.length, 2);
        (uint64 n, int128 avg, uint8 dec) = rep.getSummary(agentId, clients, "claim-paid", "");
        assertEq(n, 2);
        assertEq(dec, 18);
        assertEq(avg, int128(75.25e18)); // mean of 100 and 50.50

        vm.prank(buyer2);
        rep.revokeFeedback(agentId, 2);
        (n, avg,) = rep.getSummary(agentId, clients, "claim-paid", "");
        assertEq(n, 1);
        assertEq(avg, int128(100e18));

        vm.prank(buyer2);
        vm.expectRevert(ReputationRegistry.AlreadyRevoked.selector);
        rep.revokeFeedback(agentId, 2);
        vm.prank(buyer);
        vm.expectRevert(ReputationRegistry.NoSuchFeedback.selector);
        rep.revokeFeedback(agentId, 2);
    }

    function test_summary_needsClients() public {
        vm.expectRevert(ReputationRegistry.NoClients.selector);
        rep.getSummary(agentId, new address[](0), "", "");
    }

    function test_responses_countedPerResponder() public {
        vm.prank(buyer);
        rep.giveFeedback(agentId, 100, 0, "claim-paid", "", "", "", bytes32(0));
        vm.prank(agentOwner);
        rep.appendResponse(agentId, buyer, 1, "hcs://0.0.1032/23", bytes32(0));
        vm.prank(buyer2);
        rep.appendResponse(agentId, buyer, 1, "", bytes32(0));
        assertEq(rep.getResponseCount(agentId, buyer, 1, new address[](0)), 2);
        address[] memory r = new address[](1);
        r[0] = agentOwner;
        assertEq(rep.getResponseCount(agentId, buyer, 1, r), 1);
        vm.expectRevert(ReputationRegistry.NoSuchFeedback.selector);
        rep.appendResponse(agentId, buyer, 2, "", bytes32(0));
    }
}
