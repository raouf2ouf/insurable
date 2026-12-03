// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPyth, PythStructs} from "./interfaces/IPythMin.sol";

/// The factory frees the policy's cap from its family's open exposure once the policy has paid or closed.
interface IFactoryRelease {
    function release() external;
}

/**
 * The one reviewed policy template. Every policy the agent writes, from any recipe, is an EIP-1167 clone of this contract with its
 * own parameters: the model chooses parameters, never code. Each policy holds its own maximum payout from the moment it exists
 * (fully collateralized), so a payout can never fail for lack of reserve.
 *
 * Two ways a trigger is proved:
 *   - PythPrice: anyone submits Pyth-signed price updates covering the averaging window; the contract verifies them through the
 *     Pyth contract, averages them and pays if the condition held. No one at the agent is the judge.
 *   - Attested: a named attester (fixed at creation, shown on the quote) reports the reading and points at public evidence (an
 *     event's transaction hash, logged on HCS). Used for on-chain events and protocol metrics on other chains. The recipe system
 *     refuses off-chain feeds unless the attester is independent of the agent, or caps them low.
 *
 * Payout formulas: Fixed (pay the cap), Linear (notional x distance past the reference, e.g. a depeg), Reported (the attested loss
 * amount, e.g. a liquidation penalty). Always capped. Native amounts are tinybars on Hedera.
 */
contract CoverPolicy {
    enum Kind {
        PythPrice,
        Attested
    }
    enum Cmp {
        Below,
        Above
    }
    enum Payout {
        Fixed,
        Linear,
        Reported
    }

    struct Terms {
        Kind kind;
        Cmp cmp;
        Payout payout;
        int32 expo; // the feed's exponent; threshold and reference use it
        int64 threshold; // the trigger: reading Below/Above this
        int64 ref; // Linear: the reference the distance is measured from (e.g. 1.00 for a stablecoin)
        uint32 windowSecs; // PythPrice: the average over at least this span (0 = one reading)
        uint32 minSamples; // PythPrice: at least this many signed readings in the window
        uint64 start;
        uint64 end;
        uint256 notional; // Linear: the insured amount, native units
        uint256 cap; // the most this policy can pay, native units (held here)
        bytes32 feedId; // PythPrice: the Pyth price id
        bytes32 recipeId; // which recipe the terms came from (hash of the recipe JSON, published on HCS)
        uint64 policySerial; // the HTS policy NFT serial
        address buyer; // receives the payout
        address attester; // Attested: the only address that may report
        address pyth; // PythPrice: the Pyth contract
    }

    uint256 public constant CLAIM_GRACE = 3 days; // after the term, the buyer still has this long to prove a trigger inside it

    address public factory;
    address public agent; // gets the reserve back after expiry
    bool public settled;
    Terms internal _t;

    event Initialized(bytes32 indexed recipeId, uint64 indexed policySerial, address buyer, uint256 cap);
    event Paid(address indexed buyer, uint256 amount, int256 reading, bytes32 evidence);
    event Closed(uint256 returned);

    error AlreadyInitialized();
    error NotAllowed();
    error AlreadySettled();
    error OutsideTerm();
    error BadSamples();
    error ConditionNotMet(int256 reading, int64 threshold);
    error StillOpen();
    error TransferFailed();

    constructor() {
        factory = address(1); // the template itself can never be initialized
    }

    function initialize(address agent_, Terms calldata t) external payable {
        if (factory != address(0)) revert AlreadyInitialized();
        factory = msg.sender;
        agent = agent_;
        _t = t;
        emit Initialized(t.recipeId, t.policySerial, t.buyer, t.cap);
    }

    function terms() external view returns (Terms memory) {
        return _t;
    }

    // ---------------------------------------------------------------- settlement

    /// PythPrice: `updates` are Pyth-signed readings of the policy's feed, oldest first, all inside the term. Anyone may call; the
    /// payout goes to the buyer. msg.value pays Pyth's fee; the rest is returned.
    function claimWithPyth(bytes[] calldata updates) external payable {
        Terms memory t = _t;
        if (t.kind != Kind.PythPrice) revert NotAllowed();
        if (settled) revert AlreadySettled();
        if (block.timestamp > t.end + CLAIM_GRACE) revert OutsideTerm(); // readings must still lie inside the term (Pyth checks)
        if (updates.length < t.minSamples || updates.length == 0) revert BadSamples();
        (int256 avg, uint256 feePaid) = _average(t, updates);
        if (!_met(t.cmp, avg, t.threshold)) revert ConditionNotMet(avg, t.threshold);
        uint256 change = msg.value - feePaid;
        _pay(t, avg, 0, bytes32(0), change);
        _send(msg.sender, change);
    }

    function _average(Terms memory t, bytes[] calldata updates) private returns (int256 avg, uint256 feePaid) {
        uint256 first;
        uint256 last;
        int256 sum;
        for (uint256 i; i < updates.length; i++) {
            (int64 price, uint256 at, uint256 fee) = _sample(updates[i]);
            feePaid += fee;
            if (i > 0 && at <= last) revert BadSamples();
            if (i == 0) first = at;
            last = at;
            sum += price;
        }
        if (feePaid > msg.value || last - first < t.windowSecs) revert BadSamples();
        avg = sum / int256(updates.length);
    }

    /// One Pyth-verified reading of the policy's feed inside the term.
    function _sample(bytes calldata update) private returns (int64 price, uint256 publishTime, uint256 fee) {
        bytes[] memory one = new bytes[](1);
        one[0] = update;
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = _t.feedId;
        address pyth = _t.pyth;
        fee = IPyth(pyth).getUpdateFee(one);
        PythStructs.Price memory p = IPyth(pyth).parsePriceFeedUpdates{value: fee}(one, ids, _t.start, _t.end)[0].price;
        if (p.expo != _t.expo) revert BadSamples();
        return (p.price, p.publishTime, fee);
    }

    /// Attested: the named attester reports the reading (feed units) and, for Reported payouts, the loss in native units; `evidence`
    /// is the hash of the public proof (e.g. the liquidation tx), also logged on HCS.
    function attest(int256 reading, uint256 lossAmount, bytes32 evidence) external {
        Terms memory t = _t;
        if (t.kind != Kind.Attested || msg.sender != t.attester) revert NotAllowed();
        if (settled) revert AlreadySettled();
        if (block.timestamp < t.start || block.timestamp > t.end + CLAIM_GRACE) revert OutsideTerm();
        if (!_met(t.cmp, reading, t.threshold)) revert ConditionNotMet(reading, t.threshold);
        _pay(t, reading, lossAmount, evidence, 0);
    }

    function _met(Cmp cmp, int256 reading, int64 threshold) private pure returns (bool) {
        return cmp == Cmp.Below ? reading < threshold : reading > threshold;
    }

    function payoutFor(int256 reading, uint256 lossAmount) public view returns (uint256 amount) {
        Terms memory t = _t;
        if (t.payout == Payout.Fixed) {
            amount = t.cap;
        } else if (t.payout == Payout.Linear) {
            int256 dist = t.cmp == Cmp.Below ? int256(t.ref) - reading : reading - int256(t.ref);
            amount = dist <= 0 ? 0 : t.notional * uint256(dist) / uint256(int256(t.ref));
        } else {
            amount = lossAmount;
        }
        if (amount > t.cap) amount = t.cap;
    }

    /// Pays the buyer, then returns the unused reserve to the agent at once. `change` is the caller's unspent fee money, still held.
    function _pay(Terms memory t, int256 reading, uint256 lossAmount, bytes32 evidence, uint256 change) private {
        settled = true;
        uint256 amount = payoutFor(reading, lossAmount);
        _send(t.buyer, amount);
        emit Paid(t.buyer, amount, reading, evidence);
        _send(agent, address(this).balance - change);
        IFactoryRelease(factory).release();
    }

    /// After the term plus the claim grace, the reserve returns to the agent. Same grace for every kind: a Pyth claim with readings
    /// from the term's last hours must not be front-run by a close at end + 1 second.
    function close() external {
        Terms memory t = _t;
        if (settled) revert AlreadySettled();
        if (block.timestamp <= t.end + CLAIM_GRACE) revert StillOpen();
        settled = true;
        uint256 bal = address(this).balance;
        _send(agent, bal);
        emit Closed(bal);
        IFactoryRelease(factory).release();
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
