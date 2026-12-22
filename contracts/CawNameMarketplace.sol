// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Minimal ERC-721 surface of the QL1 CawName contract that this
/// marketplace relies on. Selectors verified against the live contract.
interface IQcaw {
    function balanceOf(address account) external view returns (uint256);
}

interface ICawName {
    function ownerOf(uint256 tokenId) external view returns (address);
    function getApproved(uint256 tokenId) external view returns (address);
    function isApprovedForAll(address owner, address operator)
        external
        view
        returns (bool);
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @title CawNameMarketplace
/// @notice Non-custodial, zero-fee marketplace for QL1 CawName NFTs, settled
/// in qCAW. The NFT stays in the seller's wallet while listed; the seller
/// only grants this contract transfer approval. A listing therefore goes
/// stale if the seller transfers the name away or revokes approval, and
/// `buy` re-checks ownership and approval at purchase time, so a stale
/// listing can never be bought. Every listing also expires 30 days after
/// it is listed (or repriced): an expired, transferred-away, or
/// approval-revoked listing can be removed by anyone via `cancelStale`,
/// so a forgotten listing cannot block a name forever.
///
/// There is no owner, admin, pause, upgrade path, or fee: the full price is
/// paid to the seller and the contract never holds funds or NFTs.
///
/// WARNING (inherent to CawName, not this contract): qCAW deposited into a
/// name (`cawBalanceOf(tokenId)`) belongs to the name, not the wallet, so it
/// moves to the buyer together with the NFT. Sellers who do not intend to
/// include that balance in the sale must withdraw it before listing.
///
/// Compiled for QL1: solc evmVersion "paris" (QL1 is pre-Shanghai, no PUSH0).
contract CawNameMarketplace {
    /// @notice QL1 CawName NFT contract (hardcoded, no constructor args).
    address public constant CAW_NAME =
        0x864f08Af11F6DC2c0De42562e4664d4f033D393f;
    /// @notice QL1 qCAW ERC-20 contract (hardcoded, no constructor args).
    address public constant QCAW = 0xd2140E16aDf37194036865E90BbCA1139b739d0D;

    /// @notice How long a listing stays buyable after list/updatePrice.
    uint256 public constant LISTING_DURATION = 30 days;

    struct Listing {
        address seller;
        uint64 expiresAt;
        uint256 price;
    }

    /// @notice QL1 only: refuse deployment on any other chain, so the
    /// hardcoded CawName/qCAW addresses can never point at lookalike
    /// contracts elsewhere.
    constructor() {
        require(block.chainid == 766, "QL1 only (chainId 766)");
    }

    mapping(uint256 => Listing) private _listings;
    /// @dev Enumerable set of listed token ids (swap-and-pop removal).
    uint256[] private _listedIds;
    /// @dev tokenId => index in `_listedIds` plus one (0 = not listed).
    mapping(uint256 => uint256) private _indexPlusOne;

    uint256 private _reentrancyStatus = 1;

    event Listed(uint256 indexed tokenId, address indexed seller, uint256 price);
    event Cancelled(
        uint256 indexed tokenId,
        address indexed seller,
        uint256 price
    );
    event Bought(
        uint256 indexed tokenId,
        address indexed seller,
        address indexed buyer,
        uint256 price
    );
    event PriceUpdated(
        uint256 indexed tokenId,
        address indexed seller,
        uint256 price
    );

    modifier nonReentrant() {
        require(_reentrancyStatus == 1, "reentrant call");
        _reentrancyStatus = 2;
        _;
        _reentrancyStatus = 1;
    }

    /// @notice Marketplace fee in basis points. Always zero: the seller
    /// receives the full listed price.
    function feeBps() external pure returns (uint256) {
        return 0;
    }

    /// @notice List a name you own for `price` qCAW (raw units, 18
    /// decimals; fractional qCAW prices are allowed). Requires this
    /// contract to be approved for the token (per-token `approve` or
    /// `setApprovalForAll`) before listing.
    function list(uint256 tokenId, uint256 price) external nonReentrant {
        require(price > 0, "price is zero");
        require(_indexPlusOne[tokenId] == 0, "already listed");
        require(
            ICawName(CAW_NAME).ownerOf(tokenId) == msg.sender,
            "not token owner"
        );
        require(_isApproved(tokenId, msg.sender), "marketplace not approved");

        _listings[tokenId] = Listing({
            seller: msg.sender,
            expiresAt: uint64(block.timestamp + LISTING_DURATION),
            price: price
        });
        _indexPlusOne[tokenId] = _listedIds.length + 1;
        _listedIds.push(tokenId);

        emit Listed(tokenId, msg.sender, price);
    }

    /// @notice Remove a listing. The listing seller can always cancel, even
    /// if the listing has gone stale (name transferred away / approval
    /// revoked). The name's current owner can also cancel: otherwise a
    /// stale listing left behind by a previous owner who disappeared or
    /// lost their key would permanently block the new owner from listing.
    /// The event still names the original listing seller.
    function cancel(uint256 tokenId) external nonReentrant {
        Listing memory listing = _listings[tokenId];
        require(listing.seller != address(0), "not listed");
        require(
            listing.seller == msg.sender ||
                ICawName(CAW_NAME).ownerOf(tokenId) == msg.sender,
            "not seller or owner"
        );

        _removeListing(tokenId);

        emit Cancelled(tokenId, listing.seller, listing.price);
    }

    /// @notice Permissionless cleanup: anyone may remove a listing that
    /// is no longer buyable — expired, seller no longer owns the name,
    /// marketplace approval gone, or the name was burned (ownerOf
    /// reverts). Reverts while the listing is live and buyable, so this
    /// can never grief a valid listing.
    function cancelStale(uint256 tokenId) external nonReentrant {
        Listing memory listing = _listings[tokenId];
        require(listing.seller != address(0), "not listed");
        require(_isStale(tokenId, listing), "listing is live");

        _removeListing(tokenId);

        emit Cancelled(tokenId, listing.seller, listing.price);
    }

    /// @notice Change the price of your listing and extend its expiry to
    /// 30 days from now. The name must still be yours and still approved,
    /// so a transferred-away listing cannot be repriced back into looking
    /// buyable; repricing your own expired listing deliberately revives
    /// it for another 30 days.
    function updatePrice(uint256 tokenId, uint256 newPrice)
        external
        nonReentrant
    {
        require(newPrice > 0, "price is zero");
        Listing storage listing = _listings[tokenId];
        require(listing.seller != address(0), "not listed");
        require(listing.seller == msg.sender, "not seller");
        require(
            ICawName(CAW_NAME).ownerOf(tokenId) == msg.sender,
            "not token owner"
        );
        require(_isApproved(tokenId, msg.sender), "marketplace not approved");

        listing.price = newPrice;
        listing.expiresAt = uint64(block.timestamp + LISTING_DURATION);

        emit PriceUpdated(tokenId, msg.sender, newPrice);
    }

    /// @notice Buy a listed name at its current price. The buyer must have
    /// approved this contract to spend at least `price` qCAW.
    function buy(uint256 tokenId) external nonReentrant {
        _buy(tokenId, type(uint256).max, 0);
    }

    /// @notice Buy, but revert if the price has risen above `maxPrice`
    /// since the buyer last saw it (front-running / repricing guard).
    function buyWithMaxPrice(uint256 tokenId, uint256 maxPrice)
        external
        nonReentrant
    {
        _buy(tokenId, maxPrice, 0);
    }

    /// @notice Buy with both guards: revert if the price rose above
    /// `maxPrice`, or if the qCAW deposited inside the name dropped
    /// below `minDeposit` since the buyer last saw it (the seller
    /// withdrawing the deposit between display and purchase). The
    /// deposited balance moves with the NFT, so it is part of what
    /// the buyer is paying for.
    function buyWithMaxPriceAndMinDeposit(
        uint256 tokenId,
        uint256 maxPrice,
        uint256 minDeposit
    ) external nonReentrant {
        _buy(tokenId, maxPrice, minDeposit);
    }

    /// @notice One listing: (seller, price, active). `active` only means
    /// a listing record exists — it does NOT mean buyable. A record can
    /// be expired, or stale because the seller transferred the name away
    /// or revoked approval; check `listingDetails` expiry plus current
    /// owner/approval before treating it as buyable. Inactive listings
    /// return (address(0), 0, false).
    function listingOf(uint256 tokenId)
        external
        view
        returns (address seller, uint256 price, bool active)
    {
        Listing memory listing = _listings[tokenId];
        return (listing.seller, listing.price, listing.seller != address(0));
    }

    /// @notice One listing with expiry: (seller, price, expiresAt,
    /// active). Same `active` caveat as `listingOf`: record exists, not
    /// necessarily buyable. Inactive returns (address(0), 0, 0, false).
    function listingDetails(uint256 tokenId)
        external
        view
        returns (
            address seller,
            uint256 price,
            uint256 expiresAt,
            bool active
        )
    {
        Listing memory listing = _listings[tokenId];
        return (
            listing.seller,
            listing.price,
            uint256(listing.expiresAt),
            listing.seller != address(0)
        );
    }

    /// @notice Number of currently listed names.
    function totalListings() external view returns (uint256) {
        return _listedIds.length;
    }

    /// @notice Page through listing records (including expired/stale
    /// ones not yet cleaned up — filter by expiry, current owner, and
    /// approval before showing as buyable). Order is insertion order except that
    /// removals swap the last entry into the removed slot, so order is not
    /// stable across removals. An out-of-range offset or a zero limit
    /// returns empty arrays.
    function getListings(uint256 offset, uint256 limit)
        external
        view
        returns (
            uint256[] memory tokenIds,
            address[] memory sellers,
            uint256[] memory prices,
            uint256[] memory expiresAts
        )
    {
        uint256 total = _listedIds.length;
        if (offset >= total || limit == 0) {
            return (
                new uint256[](0),
                new address[](0),
                new uint256[](0),
                new uint256[](0)
            );
        }
        uint256 count = total - offset;
        if (count > limit) {
            count = limit;
        }
        tokenIds = new uint256[](count);
        sellers = new address[](count);
        prices = new uint256[](count);
        expiresAts = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            uint256 tokenId = _listedIds[offset + i];
            Listing memory listing = _listings[tokenId];
            tokenIds[i] = tokenId;
            sellers[i] = listing.seller;
            prices[i] = listing.price;
            expiresAts[i] = uint256(listing.expiresAt);
        }
    }

    function _buy(uint256 tokenId, uint256 maxPrice, uint256 minDeposit) internal {
        Listing memory listing = _listings[tokenId];
        require(listing.seller != address(0), "not listed");
        require(msg.sender != listing.seller, "cannot buy own listing");
        require(listing.price <= maxPrice, "price above max");
        require(block.timestamp < listing.expiresAt, "listing expired");
        // Stale-listing guards: the seller must still own the name and this
        // contract must still be approved to move it.
        require(
            ICawName(CAW_NAME).ownerOf(tokenId) == listing.seller,
            "seller no longer owns token"
        );
        require(
            _isApproved(tokenId, listing.seller),
            "marketplace not approved"
        );
        if (minDeposit > 0) {
            require(
                _depositedQcaw(tokenId) >= minDeposit,
                "deposited qCAW below minimum"
            );
        }

        // Delete first (checks-effects-interactions): even without the
        // reentrancy guard, no callback could buy or cancel this listing a
        // second time. If either transfer below fails, the whole
        // transaction reverts and the listing is restored.
        _removeListing(tokenId);

        // Full price to the seller, zero fee, then the NFT to the buyer.
        // Atomic: payment and delivery succeed or fail together.
        // Postconditions are verified, not assumed: the seller's qCAW
        // balance must rise by exactly the price (a fee-on-transfer or
        // no-op token reverts the whole purchase), and the buyer must
        // actually own the name afterwards (a no-op or wrong-recipient
        // NFT transfer likewise reverts). Self-buy is already blocked
        // above, so seller != buyer here.
        uint256 sellerBalanceBefore = IQcaw(QCAW).balanceOf(listing.seller);
        _safeTransferFromQcaw(msg.sender, listing.seller, listing.price);
        require(
            IQcaw(QCAW).balanceOf(listing.seller) ==
                sellerBalanceBefore + listing.price,
            "seller did not receive full price"
        );
        ICawName(CAW_NAME).transferFrom(listing.seller, msg.sender, tokenId);
        require(
            ICawName(CAW_NAME).ownerOf(tokenId) == msg.sender,
            "buyer did not receive token"
        );

        emit Bought(tokenId, listing.seller, msg.sender, listing.price);
    }

    /// @dev qCAW deposited inside a name. The live CawName exposes this
    /// read at selector 0x532f3a34 (verified against QL1; the viewer's
    /// cawBalanceOf read). Called low-level because the exact source
    /// signature is not published; a failed or malformed read reverts.
    function _depositedQcaw(uint256 tokenId) internal view returns (uint256) {
        (bool success, bytes memory returnData) = CAW_NAME.staticcall(
            abi.encodeWithSelector(0x532f3a34, tokenId)
        );
        require(
            success && returnData.length == 32,
            "deposited qCAW read failed"
        );
        return abi.decode(returnData, (uint256));
    }

    /// @dev A listing is stale when it cannot be bought: expired, the
    /// seller no longer owns the name (or it was burned, so ownerOf
    /// reverts), or marketplace approval is gone (or the approval reads
    /// themselves revert).
    function _isStale(uint256 tokenId, Listing memory listing)
        internal
        view
        returns (bool)
    {
        if (block.timestamp >= listing.expiresAt) {
            return true;
        }
        try ICawName(CAW_NAME).ownerOf(tokenId) returns (address owner) {
            if (owner != listing.seller) {
                return true;
            }
        } catch {
            return true;
        }
        return !_isApprovedSafe(tokenId, listing.seller);
    }

    function _isApprovedSafe(uint256 tokenId, address owner)
        internal
        view
        returns (bool)
    {
        ICawName cawName = ICawName(CAW_NAME);
        try cawName.getApproved(tokenId) returns (address approved) {
            if (approved == address(this)) {
                return true;
            }
        } catch {
            return false;
        }
        try cawName.isApprovedForAll(owner, address(this)) returns (
            bool all
        ) {
            return all;
        } catch {
            return false;
        }
    }

    function _isApproved(uint256 tokenId, address owner)
        internal
        view
        returns (bool)
    {
        ICawName cawName = ICawName(CAW_NAME);
        return cawName.getApproved(tokenId) == address(this) ||
            cawName.isApprovedForAll(owner, address(this));
    }

    function _removeListing(uint256 tokenId) internal {
        uint256 indexPlusOne = _indexPlusOne[tokenId];
        uint256 lastIndex = _listedIds.length - 1;
        uint256 index = indexPlusOne - 1;
        if (index != lastIndex) {
            uint256 lastTokenId = _listedIds[lastIndex];
            _listedIds[index] = lastTokenId;
            _indexPlusOne[lastTokenId] = indexPlusOne;
        }
        _listedIds.pop();
        delete _indexPlusOne[tokenId];
        delete _listings[tokenId];
    }

    /// @dev ERC-20 transferFrom that accepts tokens returning true or
    /// returning nothing, and reverts on a false return, malformed return
    /// data, or a failed call.
    function _safeTransferFromQcaw(address from, address to, uint256 amount)
        internal
    {
        (bool success, bytes memory returnData) = QCAW.call(
            abi.encodeWithSignature(
                "transferFrom(address,address,uint256)",
                from,
                to,
                amount
            )
        );
        require(success, "qCAW transferFrom failed");
        if (returnData.length > 0) {
            require(
                returnData.length == 32 &&
                    abi.decode(returnData, (bool)),
                "qCAW transferFrom returned false"
            );
        }
    }
}
