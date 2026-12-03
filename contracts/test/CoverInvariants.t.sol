// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {CoverFactory} from "../src/CoverFactory.sol";
import {CoverPolicy} from "../src/CoverPolicy.sol";
import {MockPyth} from "../src/demo/MockPyth.sol";

/// Drives the factory and its policies with random writes, claims, attestations, closes and time jumps. It is the agent (the
/// factory's owner, so it receives every refund) and keeps ghost accounts of what each policy paid to whom.
contract CoverHandler is Test {
    bytes32 constant FEED = keccak256("feed");
    bytes32 constant FAM_A = keccak256("family A");
    bytes32 constant FAM_B = keccak256("family B");
    bytes32[3] RECIPES = [keccak256("attested reported"), keccak256("attested fixed"), keccak256("pyth linear")];

    CoverFactory public factory;
    MockPyth public pyth;
    address public attester = makeAddr("attester");
    CoverPolicy[] public policies;
    mapping(address => uint256) public capOf;
    mapping(address => uint256) public refunded; // to the agent, per policy
    mapping(address => uint256) public payouts; // how many times the policy paid its buyer
    mapping(address => address) public buyerOf;
    uint256 public violations; // a write that passed a cap, or a payout to a settled policy
    uint256 public writes;
    uint256 public refusedWrites;
    uint256 public paidCount;

    constructor() {
        factory = new CoverFactory(address(this));
        pyth = new MockPyth(1);
        factory.setRecipeCap(RECIPES[0], 60 ether, "");
        factory.setRecipeCap(RECIPES[1], 30 ether, "");
        factory.setRecipeCap(RECIPES[2], 50 ether, "");
        factory.setFamily(RECIPES[0], FAM_A, 100 ether);
        factory.setFamily(RECIPES[1], FAM_A, 100 ether);
        factory.setFamily(RECIPES[2], FAM_B, 80 ether);
        vm.deal(address(this), 100_000 ether);
    }

    receive() external payable {}

    function count() external view returns (uint256) {
        return policies.length;
    }

    // ---------------------------------------------------------------- actions

    function write(uint256 recipeSeed, uint256 capSeed, uint256 termSeed) external {
        uint256 k = recipeSeed % 3;
        CoverPolicy.Terms memory t;
        t.recipeId = RECIPES[k];
        t.cap = bound(capSeed, 1, 70 ether); // sometimes over the recipe cap, often over the family room
        t.start = uint64(block.timestamp);
        t.end = uint64(block.timestamp + bound(termSeed, 1 hours, 30 days));
        t.policySerial = uint64(policies.length + 1);
        t.buyer = address(uint160(0xB000 + policies.length + 1));
        if (k == 2) {
            t.kind = CoverPolicy.Kind.PythPrice;
            t.cmp = CoverPolicy.Cmp.Below;
            t.payout = CoverPolicy.Payout.Linear;
            t.expo = -8;
            t.threshold = 0.97e8;
            t.ref = 1e8;
            t.windowSecs = 900;
            t.minSamples = 2;
            t.notional = t.cap * 5;
            t.feedId = FEED;
            t.pyth = address(pyth);
        } else {
            t.kind = CoverPolicy.Kind.Attested;
            t.cmp = CoverPolicy.Cmp.Above;
            t.payout = k == 0 ? CoverPolicy.Payout.Reported : CoverPolicy.Payout.Fixed;
            t.threshold = 8600;
            t.attester = attester;
        }
        bytes32 fam = factory.recipeFamily(t.recipeId);
        uint256 openBefore = factory.familyOpen(fam);
        try factory.write{value: t.cap}(t) returns (address p) {
            writes++;
            if (t.cap > factory.recipeCap(t.recipeId) || openBefore + t.cap > factory.familyCap(fam)) violations++;
            policies.push(CoverPolicy(p));
            capOf[p] = t.cap;
            buyerOf[p] = t.buyer;
        } catch {
            refusedWrites++;
        }
    }

    function attest(uint256 idx, int256 reading, uint256 loss) external {
        if (policies.length == 0) return;
        CoverPolicy p = policies[idx % policies.length];
        reading = bound(reading, 0, 20_000);
        loss = bound(loss, 0, 200 ether);
        _settle(p, abi.encodeCall(CoverPolicy.attest, (reading, loss, bytes32(0))), attester, 0);
    }

    function claim(uint256 idx, int64 priceSeed, uint256 atSeed) external {
        if (policies.length == 0) return;
        CoverPolicy p = policies[idx % policies.length];
        CoverPolicy.Terms memory t = p.terms();
        if (t.kind != CoverPolicy.Kind.PythPrice || t.end - t.start < 900) return;
        int64 price = int64(bound(priceSeed, 0.5e8, 1.05e8));
        uint64 from = uint64(bound(atSeed, t.start, t.end - 900));
        bytes[] memory u = new bytes[](2);
        u[0] = pyth.createPriceFeedUpdateData(FEED, price, 1e5, -8, from);
        u[1] = pyth.createPriceFeedUpdateData(FEED, price, 1e5, -8, from + 900);
        _settle(p, abi.encodeCall(CoverPolicy.claimWithPyth, (u)), address(this), 2);
    }

    function close(uint256 idx) external {
        if (policies.length == 0) return;
        CoverPolicy p = policies[idx % policies.length];
        _settle(p, abi.encodeCall(CoverPolicy.close, ()), address(this), 0);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 15 days));
    }

    /// Calls the policy, attributing what the buyer and the agent received to it.
    function _settle(CoverPolicy p, bytes memory data, address caller, uint256 value) private {
        address buyer = buyerOf[address(p)];
        bool wasSettled = p.settled();
        uint256 buyerB = buyer.balance;
        uint256 agentB = address(this).balance;
        vm.prank(caller);
        (bool ok,) = address(p).call{value: value}(data);
        if (!ok) return;
        uint256 toBuyer = buyer.balance - buyerB;
        // the agent's balance moved by: refund received, minus the Pyth fee it sent (the caller is this handler then)
        uint256 agentA = address(this).balance + (caller == address(this) ? value : 0);
        refunded[address(p)] += agentA - agentB;
        if (toBuyer > 0) {
            if (wasSettled) violations++;
            payouts[address(p)]++;
            paidCount++;
        }
    }
}

contract CoverInvariantsTest is StdInvariant, Test {
    CoverHandler h;

    function setUp() public {
        vm.warp(1_700_000_000);
        h = new CoverHandler();
        targetContract(address(h));
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 60
    function invariant_writesRespectRecipeAndFamilyCaps() public view {
        assertEq(h.violations(), 0, "no write above a cap, no payout from a settled policy");
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 60
    function invariant_paysAtMostOnceNeverAboveCover_andConservesTheReserve() public view {
        for (uint256 i; i < h.count(); i++) {
            CoverPolicy p = h.policies(i);
            uint256 cap = h.capOf(address(p));
            uint256 toBuyer = h.buyerOf(address(p)).balance;
            assertLe(h.payouts(address(p)), 1, "pays at most once");
            assertLe(toBuyer, cap, "never pays above cover");
            // every unit of the cap is in exactly one place: still held, paid to the buyer, or back with the agent
            assertEq(address(p).balance + toBuyer + h.refunded(address(p)), cap, "reserve conserved");
            if (p.settled()) assertEq(address(p).balance, 0, "a settled policy holds nothing");
        }
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 60
    function invariant_familyOpenIsTheSumOfUnsettledCaps() public view {
        CoverFactory f = h.factory();
        uint256 a;
        uint256 b;
        for (uint256 i; i < h.count(); i++) {
            CoverPolicy p = h.policies(i);
            if (p.settled()) {
                assertEq(f.openCap(address(p)), 0, "released when settled");
                continue;
            }
            if (f.policyFamily(address(p)) == keccak256("family A")) a += h.capOf(address(p));
            else b += h.capOf(address(p));
        }
        assertEq(f.familyOpen(keccak256("family A")), a, "family A open = its unsettled caps");
        assertEq(f.familyOpen(keccak256("family B")), b, "family B open = its unsettled caps");
        assertLe(a, f.familyCap(keccak256("family A")));
        assertLe(b, f.familyCap(keccak256("family B")));
    }

    /// The fuzz counterpart for single payouts: any terms, any reading, any reported loss, the payout never exceeds the cap.
    function testFuzz_payoutNeverAboveCap(uint8 payoutSeed, uint8 cmpSeed, int64 ref, int256 reading, uint256 loss, uint256 notional, uint256 cap)
        public
    {
        CoverFactory f = new CoverFactory(address(this));
        bytes32 rid = keccak256("r");
        cap = bound(cap, 1, 1e30);
        f.setRecipeCap(rid, cap, "");
        f.setFamily(rid, keccak256("f"), cap);
        CoverPolicy.Terms memory t;
        t.kind = CoverPolicy.Kind.Attested;
        t.attester = address(1);
        t.cmp = CoverPolicy.Cmp(cmpSeed % 2);
        t.payout = CoverPolicy.Payout(payoutSeed % 3);
        t.ref = int64(bound(ref, 1, type(int64).max));
        t.notional = bound(notional, 0, 1e40);
        t.cap = cap;
        t.recipeId = rid;
        t.start = uint64(block.timestamp);
        t.end = uint64(block.timestamp + 1 days);
        t.buyer = address(2);
        vm.deal(address(this), cap);
        CoverPolicy p = CoverPolicy(f.write{value: cap}(t));
        reading = bound(reading, -1e30, 1e30);
        assertLe(p.payoutFor(reading, loss), cap);
    }
}
