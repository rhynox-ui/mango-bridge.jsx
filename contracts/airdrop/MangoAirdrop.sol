// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
}

/// @title Mango airdrop
/// @notice Holds a token and lets each listed wallet claim its own amount once.
/// The owner keeps the list, chooses the token, and opens or closes claiming. While claiming is open the
/// contract always holds enough for everyone who has not claimed yet, and the owner can't take the token out.
contract MangoAirdrop {
    address public owner;
    address public pendingOwner;
    /// @notice The token being given out. Zero until the owner sets it.
    address public token;
    bool public isOpen;
    uint32 public claimedCount;
    /// @notice Sum of every amount not claimed yet.
    uint256 public unclaimed;
    uint256 public totalClaimed;

    struct Entry {
        uint192 amount;
        bool listed;
        bool claimed;
    }

    mapping(address => Entry) public entries;
    address[] internal _wallets;

    event TokenSet(address indexed token);
    event AllocationSet(address indexed wallet, uint256 amount);
    event OpenSet(bool open);
    event Claimed(address indexed wallet, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event OwnershipOffered(address indexed to);
    event OwnerChanged(address indexed owner);

    error NotOwner();
    error BadList();
    error BadAddress();
    error ClaimsAreOpen();
    error ClaimsAreClosed();
    error ClaimsStarted();
    error NoToken();
    error NotEnoughTokens();
    error NothingToClaim();
    error AlreadyClaimed();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_) {
        if (owner_ == address(0)) revert BadAddress();
        owner = owner_;
        emit OwnerChanged(owner_);
    }

    // ---- claiming

    /// @notice Sends the caller its whole amount.
    function claim() external {
        if (!isOpen) revert ClaimsAreClosed();
        Entry storage e = entries[msg.sender];
        if (e.claimed) revert AlreadyClaimed();
        uint256 amount = e.amount;
        if (amount == 0) revert NothingToClaim();
        e.claimed = true;
        unclaimed -= amount;
        totalClaimed += amount;
        ++claimedCount;
        emit Claimed(msg.sender, amount);
        _send(token, msg.sender, amount);
    }

    // ---- owner

    /// @notice Sets what each wallet gets: one amount per wallet, or a single amount for all of them. Zero removes a
    /// wallet. Wallets that already claimed are left as they are.
    function setAllocations(address[] calldata wallets, uint256[] calldata amounts) external onlyOwner {
        uint256 n = wallets.length;
        bool same = amounts.length == 1;
        if (n == 0 || (!same && amounts.length != n)) revert BadList();
        uint256 left = unclaimed;
        for (uint256 i; i < n; ++i) {
            address w = wallets[i];
            uint256 a = same ? amounts[0] : amounts[i];
            if (w == address(0) || a > type(uint128).max) revert BadList();
            Entry storage e = entries[w];
            if (e.claimed) continue;
            left = left - e.amount + a;
            if (!e.listed) {
                e.listed = true;
                _wallets.push(w);
            }
            e.amount = uint192(a);
            emit AllocationSet(w, a);
        }
        unclaimed = left;
        if (isOpen) _checkFunded();
    }

    /// @notice Chooses the token. Possible until the first claim, while claiming is closed.
    function setToken(address token_) external onlyOwner {
        if (isOpen) revert ClaimsAreOpen();
        if (claimedCount != 0) revert ClaimsStarted();
        if (token_.code.length == 0) revert BadAddress();
        token = token_;
        emit TokenSet(token_);
    }

    /// @notice Opens or closes claiming. It only opens when the tokens for everyone are in the contract.
    function setOpen(bool open) external onlyOwner {
        if (open) {
            if (token == address(0)) revert NoToken();
            _checkFunded();
        }
        isOpen = open;
        emit OpenSet(open);
    }

    /// @notice Takes tokens back to the owner. The airdrop token only while claiming is closed.
    function withdraw(address token_, uint256 amount) external onlyOwner {
        if (isOpen && token_ == token) revert ClaimsAreOpen();
        emit Withdrawn(token_, amount);
        _send(token_, owner, amount);
    }

    /// @notice Hands the contract to another wallet, which has to accept it.
    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipOffered(to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerChanged(msg.sender);
    }

    // ---- reading

    function walletCount() external view returns (uint256) {
        return _wallets.length;
    }

    /// @notice A part of the list, for the admin page.
    function list(uint256 from, uint256 count)
        external
        view
        returns (address[] memory wallets, uint256[] memory amounts, bool[] memory claimed)
    {
        uint256 end = from + count;
        if (end > _wallets.length) end = _wallets.length;
        uint256 n = end > from ? end - from : 0;
        wallets = new address[](n);
        amounts = new uint256[](n);
        claimed = new bool[](n);
        for (uint256 i; i < n; ++i) {
            address w = _wallets[from + i];
            wallets[i] = w;
            amounts[i] = entries[w].amount;
            claimed[i] = entries[w].claimed;
        }
    }

    function _checkFunded() internal view {
        if (IERC20(token).balanceOf(address(this)) < unclaimed) revert NotEnoughTokens();
    }

    function _send(address t, address to, uint256 amount) internal {
        if (t.code.length == 0) revert BadAddress();
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer(address,uint256)
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }
}
