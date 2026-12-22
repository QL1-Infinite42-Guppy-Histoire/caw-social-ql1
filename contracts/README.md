# CawName Marketplace contract

Non-custodial, zero-fee marketplace for QL1 CawName NFTs, settled in qCAW.

**Status: not deployed.** Nothing here is live. The marketplace only becomes
usable after someone deploys the contract (see
`docs/marketplace-deploy/index.html`) and the app is configured with the
deployed address.

## Design

- Hardcoded, no constructor arguments:
  - CawName `0x864f08Af11F6DC2c0De42562e4664d4f033D393f`
  - qCAW `0xd2140E16aDf37194036865E90BbCA1139b739d0D`
- `feeBps()` is `0`: the seller receives the full price. The contract never
  holds funds or NFTs, and has no owner, admin, pause, or upgrade path.
- Non-custodial: the name stays in the seller's wallet while listed; the
  seller grants this contract transfer approval (`approve` per token or
  `setApprovalForAll`). A listing therefore goes stale if the seller
  transfers the name away or revokes approval — `buy` re-checks ownership
  and approval at purchase time, so a stale listing can never be bought.
  Either the listing seller or the name's current owner can `cancel` it, so
  a stale listing cannot permanently block a later owner from listing.
- Listings expire 30 days after `list`/`updatePrice`. Expired,
  transferred-away, approval-revoked, or burned-name listings can be
  removed by anyone via `cancelStale` (which reverts on live listings).
  `listingOf`/`listingDetails` `active` only means a record exists, not
  that it is buyable.
- Fractional qCAW prices are allowed on-chain. The web UI shows listing
  rows as integer part plus `+` when a fraction exists, and the exact
  amount in confirmation.
- `buyWithMaxPriceAndMinDeposit` also guards the qCAW deposited inside
  the name: purchase reverts if it dropped below the buyer's minimum
  (seller withdrawing the deposit after display).
- Purchase postconditions are verified on-chain: seller qCAW balance
  must rise by exactly the price, and the buyer must own the name
  afterwards (fee-on-transfer / no-op tokens revert atomically).
- The constructor reverts unless `block.chainid == 766`.
- **Deposited qCAW warning:** qCAW deposited into a name
  (`cawBalanceOf(tokenId)`) belongs to the name, not the wallet, so it
  moves to the buyer together with the NFT. Sellers who do not intend to
  include that balance must withdraw it before listing.

## ABI

| Function | Notes |
| --- | --- |
| `list(uint256 tokenId, uint256 price)` | Owner only, `price > 0`, marketplace must already be approved. Price is raw qCAW (18 decimals). |
| `cancel(uint256 tokenId)` | Listing seller or current name owner; works even for stale listings. The `Cancelled` event names the original seller. |
| `cancelStale(uint256 tokenId)` | Anyone; only if expired / seller no longer owner / approval gone / burned. Reverts on live listings. |
| `updatePrice(uint256 tokenId, uint256 newPrice)` | Seller only, `newPrice > 0`, name still owned + approved. Extends expiry 30 days. |
| `buy(uint256 tokenId)` | Buyer must have approved ≥ price qCAW. No self-buy. Reverts after expiry. |
| `buyWithMaxPrice(uint256 tokenId, uint256 maxPrice)` | Like `buy`, reverts if price rose above `maxPrice`. |
| `buyWithMaxPriceAndMinDeposit(uint256 tokenId, uint256 maxPrice, uint256 minDeposit)` | Also reverts if deposited qCAW in the name is below `minDeposit`. |
| `listingOf(uint256 tokenId)` | `(seller, price, active)`; `active` = record exists, not buyable. Inactive = `(0x0, 0, false)`. |
| `listingDetails(uint256 tokenId)` | `(seller, price, expiresAt, active)`. |
| `getListings(uint256 offset, uint256 limit)` | `(tokenIds, sellers, prices, expiresAts)` page, including stale records. Order is insertion order except removals swap the last entry into the removed slot. Out-of-range offset / zero limit return empty arrays. |
| `totalListings()` | Number of listing records (including stale). |
| `LISTING_DURATION()` | `30 days`. |
| `feeBps()` | Always `0`. |
| `CAW_NAME()` / `QCAW()` | The hardcoded addresses. |

Events: `Listed(tokenId, seller, price)`, `Cancelled(tokenId, seller,
price)`, `Bought(tokenId, seller, buyer, price)`, `PriceUpdated(tokenId,
seller, price)` — `tokenId` and the addresses are indexed.

## Safety properties

- Checks-effects-interactions: the listing is deleted before either
  transfer, and every mutating function is behind a reentrancy guard.
- Payment and NFT delivery are atomic: qCAW `transferFrom` buyer → seller
  (full price), then CawName `transferFrom` seller → buyer; if either
  fails, the whole transaction reverts and the listing is restored.
- Safe ERC-20 handling: a `false` return, malformed return data, or a
  failed call reverts; a missing return value is accepted.
- Double-listing and double-buying are impossible; zero prices revert.
- Enumerable listings use swap-and-pop removal with an index map, so
  `getListings` pagination stays consistent after buys/cancels.

## Build / test / verify

QL1 is pre-Shanghai (no PUSH0), so compilation pins `evmVersion: "paris"`
and the build fails if a PUSH0 opcode appears. solc / ethers / ganache are
resolved from `$SOLC_PATH` / `$NODE_MODULES_DIR`, `./node_modules`, or the
sibling `~/workspace/guppytube/node_modules`.

```sh
node contracts/compile.mjs            # writes the two artifacts below
node contracts/test/marketplace.test.mjs
node contracts/verify-ql1.mjs         # read-only live QL1 checks, no signing
```

Artifacts (regenerated by `compile.mjs`, do not hand-edit):

- `contracts/CawNameMarketplace.json` — ABI + creation/runtime bytecode.
- `docs/marketplace-deploy/bytecode.json` — same artifact, loaded by the
  deploy page via a relative fetch.

Tests run on ganache pinned to the `merge` hardfork (ganache's Paris) and
chain id 766. Because the production contract hardcodes the real
addresses, behaviour tests compile a copy of the identical source with
only the two address literals replaced by mocks (`contracts/test/Mocks.sol`,
asserted in the test), and additionally deploy the production bytecode
as-is to check its constants, zero fee, and empty state. Coverage:
list/cancel/cancelStale/updatePrice/buy, expiry and resurrection bounds,
fractional prices, minDeposit guard, approval modes (per-token /
operator / one revoked / cleared by buy), full payment with zero fee,
purchase postconditions (fee-on-transfer, no-op qCAW, no-op /
wrong-recipient NFT), stale listing after transfer, revoked approval,
burned name, self-buy, zero price, double list/buy/cancel, qCAW
returning false / returning nothing, reentrancy via both token
contracts, pagination including swap-pop removal, and a 120-listing
randomized enumeration fuzz (300 cancel/buy/relist steps with invariant
checks). A local QL1 fork test with the real CawName/qCAW (impersonated
seller/buyer, nothing sent on-chain) also passed list + buy.

`compile.mjs` fails unless the deploy page's pinned creation
length/SHA-256 and the viewer's pinned runtime SHA-256 match the
compiled bytecode. The deploy page hard-checks the same pin before
enabling deploy, aborts on estimateGas failure, and rechecks
chain/account/hash immediately before sending. The viewer verifies
fee/constants/runtime hash before any marketplace write.

`verify-ql1.mjs` asserts artifact/deploy/viewer/recompiled bytecode and
hash pins all match, independently hardcoded CawName/qCAW addresses,
then checks the live chain: chain id 766, code at both addresses,
CawName ERC-721/165 `supportsInterface`,
`ownerOf`/`getApproved`/`isApprovedForAll`, qCAW
`symbol` (= qCAW) / `decimals` (= 18) / `totalSupply` / `balanceOf` /
`allowance`, and an unsigned `eth_estimateGas` for contract creation.

## Deploy

Open `docs/marketplace-deploy/index.html` (served with the rest of
`docs/`), connect an external wallet, switch/add QL1 (766), and sign once.
The page shows the deployed address copyable. Deploying does **not** make
the marketplace live — the app still has to be configured with that
address.
