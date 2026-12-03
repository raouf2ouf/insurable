// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IdentityRegistry} from "../src/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../src/erc8004/ReputationRegistry.sol";

/// Random approvals, operator grants, transfers of the agent and feedback attempts by five actors. After every feedback call the
/// handler checks the rule: it succeeds exactly when the caller is neither the agent's owner nor an approved address or operator.
contract FeedbackHandler is Test {
    IdentityRegistry public id;
    ReputationRegistry public rep;
    uint256 public agentId;
    address[5] public actors;
    uint256 public violations;
    uint256 public accepted;
    uint256 public refused;

    constructor() {
        id = new IdentityRegistry();
        rep = new ReputationRegistry(address(id));
        for (uint256 i; i < 5; i++) actors[i] = address(uint160(0xA000 + i));
        vm.prank(actors[0]);
        agentId = id.register("data:application/json;base64,e30=");
    }

    function approve(uint256 j) external {
        vm.prank(id.ownerOf(agentId));
        id.approve(actors[j % 5], agentId);
    }

    function setOperator(uint256 j, bool on) external {
        vm.prank(id.ownerOf(agentId));
        id.setApprovalForAll(actors[j % 5], on);
    }

    function transfer(uint256 j) external {
        address owner = id.ownerOf(agentId);
        vm.prank(owner);
        id.transferFrom(owner, actors[j % 5], agentId);
    }

    function feedback(uint256 j, int128 value, uint8 decimals) external {
        address who = actors[j % 5];
        decimals = uint8(bound(decimals, 0, 18));
        address owner = id.ownerOf(agentId);
        bool privileged = who == owner || id.getApproved(agentId) == who || id.isApprovedForAll(owner, who);
        uint64 before = rep.getLastIndex(agentId, who);
        vm.prank(who);
        try rep.giveFeedback(agentId, value, decimals, "claim-paid", "", "", "", bytes32(0)) {
            accepted++;
            if (privileged) violations++; // the agent's side rated itself
            if (rep.getLastIndex(agentId, who) != before + 1) violations++;
        } catch {
            refused++;
            if (!privileged) violations++; // an outsider was wrongly refused
        }
    }
}

contract ERC8004InvariantsTest is StdInvariant, Test {
    FeedbackHandler h;

    function setUp() public {
        h = new FeedbackHandler();
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 50
    function invariant_selfFeedbackImpossible() public view {
        assertEq(h.violations(), 0, "feedback accepted iff the caller is not the owner, an approved address or an operator");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 50
    function invariant_summaryMatchesStoredFeedback() public view {
        address[] memory clients = h.rep().getClients(h.agentId());
        if (clients.length == 0) return;
        (uint64 n,,) = h.rep().getSummary(h.agentId(), clients, "", "");
        uint256 total;
        for (uint256 i; i < clients.length; i++) total += h.rep().getLastIndex(h.agentId(), clients[i]);
        assertEq(n, total, "every stored feedback is counted once");
    }

    /// Fuzz: whoever the caller and whatever approvals exist, the current owner can never rate its own agent.
    function testFuzz_ownerNeverRatesItself(address newOwner, int128 value, uint8 decimals) public {
        vm.assume(newOwner != address(0) && newOwner.code.length == 0);
        IdentityRegistry id = new IdentityRegistry();
        ReputationRegistry rep = new ReputationRegistry(address(id));
        address first = makeAddr("first");
        vm.prank(first);
        uint256 a = id.register("x");
        vm.prank(first);
        id.transferFrom(first, newOwner, a);
        vm.prank(newOwner);
        vm.expectRevert(ReputationRegistry.SelfFeedback.selector);
        rep.giveFeedback(a, value, uint8(bound(decimals, 0, 18)), "", "", "", "", bytes32(0));
        if (newOwner != first) {
            vm.prank(first); // the previous owner is an outsider now
            rep.giveFeedback(a, value, uint8(bound(decimals, 0, 18)), "", "", "", "", bytes32(0));
        }
    }
}
