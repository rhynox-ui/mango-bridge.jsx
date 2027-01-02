// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title Mango airdrop
/// @notice A standard Merkle airdrop: the contract keeps one fingerprint (root) of the list, and each wallet claims
/// its own amount once by proving it is on it. Leaves are OpenZeppelin's: keccak256(bytes.concat(keccak256(
/// abi.encode(account, amount)))).
/// The owner can replace the list, and opens or closes claiming. While claiming is open the contract always holds
/// enough for everyone who has not claimed yet, and the owner can't take the token out.
/// The list itself is published next to the root, so anyone can check it without a server.
contract MangoAirdrop is Ownable2Step {
    using SafeERC20 for IERC20;

    /// @notice The token being given out. Zero until the owner sets it.
    IERC20 public token;
    bool public isOpen;
    uint32 public claimedCount;
    bytes32 public merkleRoot;
    /// @notice Sum of every amount on the list, claimed or not.
    uint256 public total;
    uint256 public totalClaimed;
    mapping(address => bool) public hasClaimed;

    /// @dev Each part is a contract whose code is a zero byte, then 32 bytes per wallet: address (20), amount (12).
    address[] internal _parts;

    event TokenSet(address indexed token);
    event ListSet(bytes32 indexed root, uint256 total);
    event OpenSet(bool open);
    event Claimed(address indexed account, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);

    error BadList();
    error BadAddress();
    error BadProof();
    error ClaimsAreOpen();
    error ClaimsAreClosed();
    error ClaimsStarted();
    error NoToken();
    error NotEnoughTokens();
    error AlreadyClaimed();
    error NotSupported();

    constructor(address owner_) Ownable(owner_) {}

    // ---- claiming

    /// @notice Sends the caller its whole amount. `proof` shows that (caller, amount) is on the list.
    function claim(uint256 amount, bytes32[] calldata proof) external {
        if (!isOpen) revert ClaimsAreClosed();
        if (hasClaimed[msg.sender]) revert AlreadyClaimed();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, amount))));
        if (!MerkleProof.verifyCalldata(proof, merkleRoot, leaf)) revert BadProof();
        hasClaimed[msg.sender] = true;
        ++claimedCount;
        totalClaimed += amount;
        if (totalClaimed > total) revert BadList();
        emit Claimed(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    /// @notice What the wallets that have not claimed yet can still claim.
    function unclaimed() public view returns (uint256) {
        return total - totalClaimed;
    }

    // ---- owner

    /// @notice Replaces the list. `changes` publishes what is different from before, 32 bytes per wallet: a later
    /// amount replaces an earlier one and zero removes the wallet. `root` and `total_` are those of the whole new list.
    /// A wallet that already claimed can't claim again, whatever the new list says.
    function setList(bytes32 root, uint256 total_, bytes calldata changes) external onlyOwner {
        if (root == bytes32(0) || total_ < totalClaimed) revert BadList();
        if (changes.length == 0 || changes.length % 32 != 0) revert BadList();
        merkleRoot = root;
        total = total_;
        _parts.push(_store(changes));
        emit ListSet(root, total_);
        if (isOpen) _checkFunded();
    }

    /// @notice Chooses the token. Possible until the first claim, while claiming is closed.
    function setToken(address token_) external onlyOwner {
        if (isOpen) revert ClaimsAreOpen();
        if (claimedCount != 0) revert ClaimsStarted();
        if (token_.code.length == 0) revert BadAddress();
        token = IERC20(token_);
        emit TokenSet(token_);
    }

    /// @notice Opens or closes claiming. It only opens when the tokens for everyone are in the contract.
    function setOpen(bool open) external onlyOwner {
        if (open) {
            if (address(token) == address(0)) revert NoToken();
            if (merkleRoot == bytes32(0)) revert BadList();
            _checkFunded();
        }
        isOpen = open;
        emit OpenSet(open);
    }

    /// @notice Takes tokens back to the owner. The airdrop token only while claiming is closed.
    function withdraw(address token_, uint256 amount) external onlyOwner {
        if (isOpen && token_ == address(token)) revert ClaimsAreOpen();
        emit Withdrawn(token_, amount);
        IERC20(token_).safeTransfer(owner(), amount);
    }

    /// @dev Giving up ownership would lock the tokens in.
    function renounceOwnership() public pure override {
        revert NotSupported();
    }

    // ---- reading

    /// @notice Everything published by setList, oldest first.
    function listData() external view returns (bytes memory data) {
        for (uint256 i; i < _parts.length; ++i) {
            address part = _parts[i];
            bytes memory rest = new bytes(part.code.length - 1);
            assembly ("memory-safe") {
                extcodecopy(part, add(rest, 32), 1, mload(rest))
            }
            data = bytes.concat(data, rest);
        }
    }

    function claimedOf(address[] calldata accounts) external view returns (bool[] memory claimed) {
        claimed = new bool[](accounts.length);
        for (uint256 i; i < accounts.length; ++i) claimed[i] = hasClaimed[accounts[i]];
    }

    function _checkFunded() internal view {
        if (token.balanceOf(address(this)) < unclaimed()) revert NotEnoughTokens();
    }

    /// @dev Keeps `data` as the code of a new contract, far cheaper than storage. The leading zero byte stops it
    /// from ever running.
    function _store(bytes calldata data) internal returns (address at) {
        bytes memory init = abi.encodePacked(hex"63", uint32(data.length + 1), hex"80600e6000396000f300", data);
        assembly ("memory-safe") {
            at := create(0, add(init, 32), mload(init))
        }
        if (at == address(0)) revert BadList();
    }
}
