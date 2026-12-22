// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Test-only mocks. Never deployed to QL1; the marketplace test
/// compiles a copy of CawNameMarketplace with the two hardcoded production
/// addresses replaced by these mocks' addresses.

/// @dev Minimal ERC-721 with the exact surface the marketplace uses, plus an
/// optional reentrancy hook fired inside transferFrom.
contract MockCawName {
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;

    address public reentryTarget;
    bytes public reentryData;
    bool public reentryAttempted;
    bool public reentrySucceeded;

    /// @dev 0 = normal, 1 = no-op (returns without moving the token),
    /// 2 = wrong recipient (token stays with `from`).
    uint256 public transferMode;

    function setTransferMode(uint256 mode) external {
        transferMode = mode;
    }

    function burn(uint256 tokenId) external {
        require(_owners[tokenId] != address(0), "nonexistent token");
        delete _tokenApprovals[tokenId];
        delete _owners[tokenId];
    }

    mapping(uint256 => uint256) public deposits;

    function setDeposit(uint256 tokenId, uint256 amount) external {
        deposits[tokenId] = amount;
    }

    /// @dev Answers the live CawName deposited-balance selector
    /// 0x532f3a34 the marketplace reads via staticcall.
    fallback(bytes calldata input) external returns (bytes memory) {
        require(
            input.length == 36 && bytes4(input[:4]) == 0x532f3a34,
            "unknown selector"
        );
        uint256 tokenId = abi.decode(input[4:], (uint256));
        return abi.encode(deposits[tokenId]);
    }

    function mint(address to, uint256 tokenId) external {
        require(_owners[tokenId] == address(0), "already minted");
        _owners[tokenId] = to;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        address owner = _owners[tokenId];
        require(owner != address(0), "nonexistent token");
        return owner;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        require(_owners[tokenId] != address(0), "nonexistent token");
        return _tokenApprovals[tokenId];
    }

    function isApprovedForAll(address owner, address operator)
        external
        view
        returns (bool)
    {
        return _operatorApprovals[owner][operator];
    }

    function approve(address to, uint256 tokenId) external {
        require(_owners[tokenId] == msg.sender, "not owner");
        _tokenApprovals[tokenId] = to;
    }

    function setApprovalForAll(address operator, bool approved) external {
        _operatorApprovals[msg.sender][operator] = approved;
    }

    function setReentry(address target, bytes calldata data) external {
        reentryTarget = target;
        reentryData = data;
        reentryAttempted = false;
        reentrySucceeded = false;
    }

    function transferFrom(address from, address to, uint256 tokenId) external {
        address owner = _owners[tokenId];
        require(owner != address(0), "nonexistent token");
        require(from == owner, "from is not owner");
        require(
            msg.sender == owner ||
                _tokenApprovals[tokenId] == msg.sender ||
                _operatorApprovals[owner][msg.sender],
            "not approved"
        );
        delete _tokenApprovals[tokenId];
        if (transferMode == 1) {
            return; // no-op: ownership never changes
        }
        _owners[tokenId] = transferMode == 2 ? from : to;

        if (reentryTarget != address(0)) {
            address target = reentryTarget;
            bytes memory data = reentryData;
            reentryTarget = address(0);
            reentryAttempted = true;
            (bool ok, ) = target.call(data);
            reentrySucceeded = ok;
        }
    }
}

/// @dev Minimal ERC-20 with switchable return behaviour (true / false /
/// no return data) and an optional reentrancy hook inside transferFrom.
contract MockQcaw {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    /// @dev 0 = return true, 1 = return false (no movement),
    /// 2 = move funds but return nothing, 3 = fee-on-transfer (seller
    /// receives 90%), 4 = no-op returning true (nothing moves).
    uint256 public returnMode;

    address public reentryTarget;
    bytes public reentryData;
    bool public reentryAttempted;
    bool public reentrySucceeded;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setReturnMode(uint256 mode) external {
        returnMode = mode;
    }

    function setReentry(address target, bytes calldata data) external {
        reentryTarget = target;
        reentryData = data;
        reentryAttempted = false;
        reentrySucceeded = false;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount)
        external
        returns (bool)
    {
        if (returnMode == 1) {
            return false;
        }
        if (returnMode == 4) {
            return true; // no-op: reports success, moves nothing
        }
        require(balanceOf[from] >= amount, "insufficient balance");
        require(allowance[from][msg.sender] >= amount, "insufficient allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += returnMode == 3 ? (amount * 90) / 100 : amount;

        if (reentryTarget != address(0)) {
            address target = reentryTarget;
            bytes memory data = reentryData;
            reentryTarget = address(0);
            reentryAttempted = true;
            (bool ok, ) = target.call(data);
            reentrySucceeded = ok;
        }

        if (returnMode == 2) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }
}
