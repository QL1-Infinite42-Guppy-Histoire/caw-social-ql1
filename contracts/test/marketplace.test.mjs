// Marketplace tests on a local ganache chain pinned to the "merge"
// hardfork (ganache's name for Paris) and chain id 766, mirroring QL1.
//
// The production contract hardcodes the real CawName / qCAW addresses, so
// the behaviour tests compile a copy of the exact same source with only
// those two address literals replaced by the mock contracts' addresses
// (asserted below). The production bytecode itself is also deployed as-is
// and checked for its constants, feeBps, and empty-state reads.
//
// Usage: node contracts/test/marketplace.test.mjs
// ethers/ganache resolve from $NODE_MODULES_DIR, ./node_modules, or the
// sibling guppytube workspace.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAW_NAME,
  QCAW,
  compileMarketplace,
  compileSources,
  marketplaceSource,
} from '../compile.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const require = createRequire(import.meta.url);

function loadModule(name) {
  const bases = [
    process.env.NODE_MODULES_DIR,
    join(repoRoot, 'node_modules'),
    join(repoRoot, '..', 'guppytube', 'node_modules'),
  ].filter(Boolean);
  for (const base of bases) {
    const candidate = join(base, name);
    if (existsSync(candidate)) return require(candidate);
  }
  throw new Error(`${name} not found; tried: ${bases.join(', ')}`);
}

const { ethers } = loadModule('ethers');
const ganache = loadModule('ganache');

// Explicit gas limit on state-changing calls: ganache's eth_estimateGas
// can run against a stale pending state (an approval toggle was invisible
// to it while eth_call and real sends saw it), so tests skip estimation
// and let reverting transactions mine and fail on-chain instead.
const OV = { gasLimit: 2_000_000 };
const PRICE = 1_000n * 10n ** 18n; // 1,000 qCAW
let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

async function expectRevert(promise, label) {
  try {
    const tx = await promise;
    if (tx && typeof tx.wait === 'function') await tx.wait();
  } catch {
    return;
  }
  assert.fail(`expected revert: ${label}`);
}

async function main() {
  const server = ganache.server({
    chain: { chainId: 766, hardfork: 'merge' },
    logging: { quiet: true },
  });
  await server.listen(0);
  const provider = new ethers.JsonRpcProvider(
    `http://127.0.0.1:${server.address().port}`,
    766,
    { staticNetwork: true },
  );
  provider.pollingInterval = 50;
  const [seller, buyer, third] = await Promise.all([0, 1, 2].map((i) =>
    provider.getSigner(i),
  ));
  const sellerAddr = await seller.getAddress();
  const buyerAddr = await buyer.getAddress();
  const thirdAddr = await third.getAddress();

  // --- production bytecode, deployed as-is -------------------------------
  const production = compileMarketplace();
  const prodFactory = new ethers.ContractFactory(
    production.abi,
    production.bytecode,
    seller,
  );
  const prod = await prodFactory.deploy();
  await prod.waitForDeployment();
  const prodDeployTx = prod.deploymentTransaction();
  const prodReceipt = await prodDeployTx.wait();

  await test('production bytecode: constants, zero fee, empty state', async () => {
    assert.equal(await prod.CAW_NAME(), CAW_NAME);
    assert.equal(await prod.QCAW(), QCAW);
    assert.equal(await prod.feeBps(), 0n);
    assert.equal(await prod.totalListings(), 0n);
    const [s, p, active] = await prod.listingOf(1);
    assert.equal(s, ethers.ZeroAddress);
    assert.equal(p, 0n);
    assert.equal(active, false);
    const [ids, sellers, prices, expiresAts] = await prod.getListings(0, 10);
    assert.deepEqual(
      [ids.length, sellers.length, prices.length, expiresAts.length],
      [0, 0, 0, 0],
    );
    const details = await prod.listingDetails(1);
    assert.deepEqual([...details], [ethers.ZeroAddress, 0n, 0n, false]);
    console.log(
      `   (local deploy gas used: ${prodReceipt.gasUsed}, ` +
        `creation ${(production.bytecode.length - 2) / 2} bytes, ` +
        `runtime ${(production.deployedBytecode.length - 2) / 2} bytes)`,
    );
  });

  // --- behaviour tests against mocks --------------------------------------
  const mocks = compileSources({
    'Mocks.sol': readFileSync(join(here, 'Mocks.sol'), 'utf8'),
  }).contracts;
  const nft = await new ethers.ContractFactory(
    mocks.MockCawName.abi,
    mocks.MockCawName.bytecode,
    seller,
  ).deploy();
  await nft.waitForDeployment();
  const qcaw = await new ethers.ContractFactory(
    mocks.MockQcaw.abi,
    mocks.MockQcaw.bytecode,
    seller,
  ).deploy();
  await qcaw.waitForDeployment();
  const nftAddr = await nft.getAddress();
  const qcawAddr = await qcaw.getAddress();

  const source = marketplaceSource();
  const testSource = source
    .replaceAll(CAW_NAME, nftAddr)
    .replaceAll(QCAW, qcawAddr);
  assert.notEqual(testSource, source);
  assert.ok(!testSource.includes(CAW_NAME) && !testSource.includes(QCAW));
  // Only the two address literals differ from production source.
  assert.equal(
    testSource.replaceAll(nftAddr, CAW_NAME).replaceAll(qcawAddr, QCAW),
    source,
  );
  const testBuild = compileMarketplace(testSource);
  const market = await new ethers.ContractFactory(
    testBuild.abi,
    testBuild.bytecode,
    seller,
  ).deploy();
  await market.waitForDeployment();
  const marketAddr = await market.getAddress();
  const marketAs = (signer) => market.connect(signer);
  const nftAs = (signer) => nft.connect(signer);
  const qcawAs = (signer) => qcaw.connect(signer);

  await (await qcaw.mint(buyerAddr, PRICE * 100n, OV)).wait();
  await (await qcaw.mint(thirdAddr, PRICE * 100n, OV)).wait();
  await (await qcawAs(buyer).approve(marketAddr, PRICE * 100n, OV)).wait();
  await (await qcawAs(third).approve(marketAddr, PRICE * 100n, OV)).wait();

  let nextId = 1;
  async function mintTo(owner) {
    const id = nextId++;
    await (await nft.mint(await owner.getAddress(), id)).wait();
    return id;
  }
  async function listApproved(id, price = PRICE, owner = seller) {
    await (await nftAs(owner).setApprovalForAll(marketAddr, true, OV)).wait();
    await (await marketAs(owner).list(id, price, OV)).wait();
  }

  await test('list: owner + operator approval, event, listingOf', async () => {
    const id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    const tx = await market.list(id, PRICE, OV);
    const receipt = await tx.wait();
    const log = receipt.logs
      .map((l) => market.interface.parseLog(l))
      .find((l) => l && l.name === 'Listed');
    assert.ok(log, 'Listed event');
    assert.equal(log.args.tokenId, BigInt(id));
    assert.equal(log.args.seller, sellerAddr);
    assert.equal(log.args.price, PRICE);
    const [s, p, active] = await market.listingOf(id);
    assert.deepEqual([s, p, active], [sellerAddr, PRICE, true]);
    await (await market.cancel(id, OV)).wait();
  });

  await test('list: per-token approve also works', async () => {
    const id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    assert.equal((await market.listingOf(id))[2], true);
    await (await market.cancel(id, OV)).wait();
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
  });

  await test('list reverts: zero price / not owner / no approval / double', async () => {
    const id = await mintTo(seller);
    await expectRevert(market.list(id, 0, OV), 'zero price');
    await expectRevert(marketAs(buyer).list(id, PRICE, OV), 'not owner');
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await expectRevert(market.list(id, PRICE, OV), 'no approval');
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await expectRevert(market.list(id, PRICE, OV), 'double list');
    await (await market.cancel(id, OV)).wait();
  });

  await test('cancel: seller, event, listing gone, re-list works', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await expectRevert(
      marketAs(third).cancel(id, OV),
      'cancel live listing by unrelated third party',
    );
    const receipt = await (await market.cancel(id, OV)).wait();
    const log = receipt.logs
      .map((l) => market.interface.parseLog(l))
      .find((l) => l && l.name === 'Cancelled');
    assert.ok(log && log.args.price === PRICE, 'Cancelled event with price');
    assert.equal((await market.listingOf(id))[2], false);
    await expectRevert(market.cancel(id, OV), 'cancel unlisted');
    await (await market.list(id, PRICE * 2n, OV)).wait();
    assert.equal((await market.listingOf(id))[1], PRICE * 2n);
    await (await market.cancel(id, OV)).wait();
  });

  await test('updatePrice: seller only, zero reverts, new price applies', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await expectRevert(marketAs(buyer).updatePrice(id, PRICE * 2n, OV), 'non-seller');
    await expectRevert(market.updatePrice(id, 0, OV), 'zero price');
    await (await market.updatePrice(id, PRICE * 3n, OV)).wait();
    assert.equal((await market.listingOf(id))[1], PRICE * 3n);
    await expectRevert(
      marketAs(buyer).buyWithMaxPrice(id, PRICE * 2n, OV),
      'buyWithMaxPrice below price',
    );
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    await (await marketAs(buyer).buyWithMaxPrice(id, PRICE * 3n, OV)).wait();
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore + PRICE * 3n);
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('buy: full payment to seller, zero fee, NFT moves, event', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    const receipt = await (await marketAs(buyer).buy(id, OV)).wait();
    const log = receipt.logs
      .map((l) => market.interface.parseLog(l))
      .find((l) => l && l.name === 'Bought');
    assert.ok(log, 'Bought event');
    assert.equal(log.args.seller, sellerAddr);
    assert.equal(log.args.buyer, buyerAddr);
    assert.equal(log.args.price, PRICE);
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore + PRICE);
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore - PRICE);
    assert.equal(await qcaw.balanceOf(marketAddr), 0n, 'marketplace keeps nothing');
    assert.equal(await nft.ownerOf(id), buyerAddr);
    assert.equal((await market.listingOf(id))[2], false);
    await expectRevert(marketAs(third).buy(id, OV), 'double buy');
  });

  await test('buy reverts: self-buy / unlisted / no qCAW allowance', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await expectRevert(market.buy(id, OV), 'self buy');
    await expectRevert(marketAs(buyer).buy(999999, OV), 'unlisted');
    await (await qcawAs(third).approve(marketAddr, 0, OV)).wait();
    await expectRevert(marketAs(third).buy(id, OV), 'no allowance');
    await (await qcawAs(third).approve(marketAddr, PRICE * 100n, OV)).wait();
    await (await market.cancel(id, OV)).wait();
  });

  await test('stale listing: seller transferred name away, buy reverts', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await nft.transferFrom(sellerAddr, thirdAddr, id, OV)).wait();
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    await expectRevert(marketAs(buyer).buy(id, OV), 'stale owner');
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore, 'buyer not charged');
    assert.equal(await nft.ownerOf(id), thirdAddr);
    // Seller can still clean the stale listing up.
    await (await market.cancel(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
  });

  await test('stale listing: new owner cancels, then can approve and list', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await nft.transferFrom(sellerAddr, thirdAddr, id, OV)).wait();

    // The stale listing blocks the new owner from listing until cancelled,
    // and an unrelated account still cannot cancel it for them.
    await (await nftAs(third).setApprovalForAll(marketAddr, true, OV)).wait();
    await expectRevert(marketAs(third).list(id, PRICE * 2n, OV), 'already listed');
    await expectRevert(
      marketAs(buyer).cancel(id, OV),
      'cancel stale listing by unrelated third party',
    );

    const receipt = await (await marketAs(third).cancel(id, OV)).wait();
    const log = receipt.logs
      .map((l) => market.interface.parseLog(l))
      .find((l) => l && l.name === 'Cancelled');
    assert.ok(log, 'Cancelled event');
    assert.equal(log.args.tokenId, BigInt(id));
    assert.equal(log.args.seller, sellerAddr, 'event names original seller');
    assert.equal(log.args.price, PRICE);
    assert.equal((await market.listingOf(id))[2], false);

    await (await marketAs(third).list(id, PRICE * 2n, OV)).wait();
    const [newSeller, newPrice, active] = await market.listingOf(id);
    assert.deepEqual([newSeller, newPrice, active], [thirdAddr, PRICE * 2n, true]);
    await (await marketAs(third).cancel(id, OV)).wait();
  });

  await test('revoked approval: buy and updatePrice revert, cancel works', async () => {
    const id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await (await nft.approve(ethers.ZeroAddress, id, OV)).wait(); // revoke per-token approval
    await expectRevert(marketAs(buyer).buy(id, OV), 'approval revoked');
    await expectRevert(market.updatePrice(id, PRICE * 2n, OV), 'update while revoked');
    await (await market.cancel(id, OV)).wait();
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
  });

  await test('qCAW returning false: buy reverts atomically', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await qcaw.setReturnMode(1, OV)).wait();
    await expectRevert(marketAs(buyer).buy(id, OV), 'false return');
    await (await qcaw.setReturnMode(0, OV)).wait();
    assert.equal(await nft.ownerOf(id), sellerAddr, 'NFT unmoved');
    assert.equal((await market.listingOf(id))[2], true, 'listing restored');
    await (await market.cancel(id, OV)).wait();
  });

  await test('qCAW returning nothing: buy still succeeds', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await qcaw.setReturnMode(2, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    await (await qcaw.setReturnMode(0, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('reentrancy via qCAW transferFrom cannot double-buy/cancel', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const buyData = market.interface.encodeFunctionData('buy', [id]);
    await (await qcaw.setReentry(marketAddr, buyData, OV)).wait();
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await qcaw.reentryAttempted(), true);
    assert.equal(await qcaw.reentrySucceeded(), false, 'inner buy blocked');
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore + PRICE, 'paid once');
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('reentrancy via NFT transferFrom cannot re-enter', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const cancelData = market.interface.encodeFunctionData('cancel', [id]);
    await (await nft.setReentry(marketAddr, cancelData, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.reentryAttempted(), true);
    assert.equal(await nft.reentrySucceeded(), false, 'inner cancel blocked');
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('pagination: pages, swap-pop removal, out-of-range', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const id = await mintTo(seller);
      await listApproved(id, PRICE + BigInt(i) * 10n ** 18n);
      ids.push(id);
    }
    assert.equal(await market.totalListings(), 5n);
    let [pageIds, pageSellers, pagePrices] = await market.getListings(0, 2);
    assert.deepEqual(pageIds.map(Number), [ids[0], ids[1]]);
    assert.ok(pageSellers.every((s) => s === sellerAddr));
    assert.deepEqual([...pagePrices], [PRICE, PRICE + 10n ** 18n]);
    const [, , , pageExpiries] = await market.getListings(0, 2);
    const nowSec = BigInt((await provider.getBlock('latest')).timestamp);
    for (const exp of pageExpiries) {
      assert.ok(exp > nowSec && exp <= nowSec + 30n * 24n * 3600n, 'expiry within 30 days');
    }
    [pageIds] = await market.getListings(2, 2);
    assert.deepEqual(pageIds.map(Number), [ids[2], ids[3]]);
    [pageIds] = await market.getListings(4, 2);
    assert.deepEqual(pageIds.map(Number), [ids[4]]);
    [pageIds] = await market.getListings(5, 2);
    assert.equal(pageIds.length, 0, 'offset at end');
    [pageIds] = await market.getListings(100, 2);
    assert.equal(pageIds.length, 0, 'offset beyond end');
    [pageIds] = await market.getListings(0, 0);
    assert.equal(pageIds.length, 0, 'zero limit');
    [pageIds] = await market.getListings(0, 1000);
    assert.equal(pageIds.length, 5, 'limit larger than total');

    // Remove the middle entry: last id swaps into its slot.
    await (await market.cancel(ids[1], OV)).wait();
    [pageIds, , pagePrices] = await market.getListings(0, 10);
    assert.deepEqual(pageIds.map(Number), [ids[0], ids[4], ids[2], ids[3]]);
    assert.deepEqual([...pagePrices], [PRICE, PRICE + 4n * 10n ** 18n, PRICE + 2n * 10n ** 18n, PRICE + 3n * 10n ** 18n]);
    // The swapped entry is still buyable at its own price.
    await (await marketAs(buyer).buy(ids[4], OV)).wait();
    [pageIds] = await market.getListings(0, 10);
    assert.deepEqual(pageIds.map(Number), [ids[0], ids[3], ids[2]]);
    for (const id of [ids[0], ids[2], ids[3]]) await (await market.cancel(id, OV)).wait();
    assert.equal(await market.totalListings(), 0n);
  });

  async function warpDays(days) {
    await provider.send('evm_increaseTime', [days * 24 * 3600]);
    await provider.send('evm_mine', []);
  }

  await test('fractional qCAW prices are allowed', async () => {
    const id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    await (await market.list(id, 15n * 10n ** 17n, OV)).wait(); // 1.5 qCAW
    assert.equal((await market.listingOf(id))[1], 15n * 10n ** 17n);
    await (await market.updatePrice(id, 25n * 10n ** 17n, OV)).wait(); // 2.5 qCAW
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore + 25n * 10n ** 17n);
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('minDeposit: buy reverts if deposit withdrawn, succeeds if intact', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await nft.setDeposit(id, PRICE / 2n, OV)).wait();
    // Deposit intact: minDeposit equal to the balance succeeds.
    await expectRevert(
      marketAs(buyer).buyWithMaxPriceAndMinDeposit(id, PRICE, PRICE / 2n + 1n, OV),
      'minDeposit above balance',
    );
    // Seller withdraws the deposit after the buyer saw it.
    await (await nft.setDeposit(id, 0, OV)).wait();
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    await expectRevert(
      marketAs(buyer).buyWithMaxPriceAndMinDeposit(id, PRICE, PRICE / 2n, OV),
      'deposit withdrawn before buy',
    );
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore, 'buyer not charged');
    assert.equal(await nft.ownerOf(id), sellerAddr);
    // Restored deposit: purchase goes through at exact price.
    await (await nft.setDeposit(id, PRICE / 2n, OV)).wait();
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    await (await marketAs(buyer).buyWithMaxPriceAndMinDeposit(id, PRICE, PRICE / 2n, OV)).wait();
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore + PRICE);
    assert.equal(await nft.ownerOf(id), buyerAddr);
    // Price guard still applies alongside minDeposit.
    const id2 = await mintTo(seller);
    await listApproved(id2);
    await expectRevert(
      marketAs(buyer).buyWithMaxPriceAndMinDeposit(id2, PRICE - 1n, 0, OV),
      'maxPrice below price with minDeposit',
    );
    await (await market.cancel(id2, OV)).wait();
  });

  await test('approval modes: per-token only buy succeeds', async () => {
    const id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
  });

  await test('approval cleared by buy: relist needs fresh approval', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await (await marketAs(buyer).buy(id, OV)).wait();
    await (await nftAs(buyer).setApprovalForAll(marketAddr, false, OV)).wait();
    await expectRevert(marketAs(buyer).list(id, PRICE, OV), 'relist without approval');
    await (await nftAs(buyer).approve(marketAddr, id, OV)).wait();
    await (await marketAs(buyer).list(id, PRICE, OV)).wait();
    await (await marketAs(buyer).cancel(id, OV)).wait();
  });

  await test('approval modes: one revoked, the other still works', async () => {
    // Both granted, per-token revoked -> operator approval carries.
    let id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await nft.approve(ethers.ZeroAddress, id, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
    // Both granted, operator revoked -> per-token approval carries.
    id = await mintTo(seller);
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
  });

  await test('postcondition: fee-on-transfer qCAW reverts atomically', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const sellerBefore = await qcaw.balanceOf(sellerAddr);
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    await (await qcaw.setReturnMode(3, OV)).wait(); // seller would get 90%
    await expectRevert(marketAs(buyer).buy(id, OV), 'fee-on-transfer');
    await (await qcaw.setReturnMode(0, OV)).wait();
    assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore);
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore);
    assert.equal(await nft.ownerOf(id), sellerAddr);
    assert.equal((await market.listingOf(id))[2], true, 'listing restored');
    await (await market.cancel(id, OV)).wait();
  });

  await test('postcondition: no-op qCAW transfer reverts atomically', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    await (await qcaw.setReturnMode(4, OV)).wait(); // returns true, moves nothing
    await expectRevert(marketAs(buyer).buy(id, OV), 'no-op qCAW');
    await (await qcaw.setReturnMode(0, OV)).wait();
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore);
    assert.equal(await nft.ownerOf(id), sellerAddr);
    assert.equal((await market.listingOf(id))[2], true);
    await (await market.cancel(id, OV)).wait();
  });

  await test('postcondition: no-op / wrong-recipient NFT transfer reverts', async () => {
    for (const mode of [1, 2]) {
      const id = await mintTo(seller);
      await listApproved(id);
      const sellerBefore = await qcaw.balanceOf(sellerAddr);
      const buyerBefore = await qcaw.balanceOf(buyerAddr);
      await (await nft.setTransferMode(mode, OV)).wait();
      await expectRevert(marketAs(buyer).buy(id, OV), 'NFT transfer mode ' + mode);
      await (await nft.setTransferMode(0, OV)).wait();
      assert.equal(await qcaw.balanceOf(sellerAddr), sellerBefore, 'payment rolled back');
      assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore);
      assert.equal(await nft.ownerOf(id), sellerAddr);
      assert.equal((await market.listingOf(id))[2], true);
      await (await market.cancel(id, OV)).wait();
    }
  });

  await test('expiry: listingDetails, buy reverts after 30 days, cancelStale by anyone', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    const [s2, p2, expiresAt, active] = await market.listingDetails(id);
    assert.deepEqual([s2, p2, active], [sellerAddr, PRICE, true]);
    const nowSec = BigInt((await provider.getBlock('latest')).timestamp);
    assert.ok(expiresAt > nowSec + 29n * 24n * 3600n, 'expiry ~30 days out');
    assert.ok(expiresAt <= nowSec + 30n * 24n * 3600n, 'expiry not beyond 30 days');
    await expectRevert(marketAs(third).cancelStale(id, OV), 'cancelStale live listing');
    await warpDays(31);
    const buyerBefore = await qcaw.balanceOf(buyerAddr);
    await expectRevert(marketAs(buyer).buy(id, OV), 'buy expired listing');
    assert.equal(await qcaw.balanceOf(buyerAddr), buyerBefore, 'buyer not charged');
    // listingOf active only means the record exists, not buyable.
    assert.equal((await market.listingOf(id))[2], true);
    await (await marketAs(third).cancelStale(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
    assert.equal(await market.totalListings(), 0n);
  });

  await test('expiry: updatePrice extends expiry by 30 days', async () => {
    const id = await mintTo(seller);
    await listApproved(id);
    await warpDays(20);
    await (await market.updatePrice(id, PRICE * 2n, OV)).wait();
    await warpDays(20); // 40 days after listing, 20 after repricing
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
  });

  await test('resurrection: transfer back revives only until expiry', async () => {
    // Back before expiry: buyable again (approval-for-all still stands).
    let id = await mintTo(seller);
    await listApproved(id);
    await (await nft.transferFrom(sellerAddr, thirdAddr, id, OV)).wait();
    await expectRevert(marketAs(buyer).buy(id, OV), 'transferred away');
    await (await nftAs(third).transferFrom(thirdAddr, sellerAddr, id, OV)).wait();
    await (await marketAs(buyer).buy(id, OV)).wait();
    assert.equal(await nft.ownerOf(id), buyerAddr);
    // Back after expiry: still dead, anyone can clean up.
    id = await mintTo(seller);
    await listApproved(id);
    await (await nft.transferFrom(sellerAddr, thirdAddr, id, OV)).wait();
    await warpDays(31);
    await (await nftAs(third).transferFrom(thirdAddr, sellerAddr, id, OV)).wait();
    await expectRevert(marketAs(buyer).buy(id, OV), 'resurrected after expiry');
    await (await marketAs(buyer).cancelStale(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
  });

  await test('cancelStale: revoked approval / transferred / burned; live reverts', async () => {
    // Revoked approval.
    let id = await mintTo(seller);
    await (await nft.setApprovalForAll(marketAddr, false, OV)).wait();
    await (await nft.approve(marketAddr, id, OV)).wait();
    await (await market.list(id, PRICE, OV)).wait();
    await expectRevert(marketAs(third).cancelStale(id, OV), 'live per-token listing');
    await (await nft.approve(ethers.ZeroAddress, id, OV)).wait();
    await (await marketAs(third).cancelStale(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    // Transferred away: an unrelated account can clean up.
    id = await mintTo(seller);
    await listApproved(id);
    await (await nft.transferFrom(sellerAddr, thirdAddr, id, OV)).wait();
    await (await marketAs(buyer).cancelStale(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
    // Burned: ownerOf reverts, cleanup still works.
    id = await mintTo(seller);
    await listApproved(id);
    await (await nft.burn(id, OV)).wait();
    await (await marketAs(buyer).cancelStale(id, OV)).wait();
    assert.equal((await market.listingOf(id))[2], false);
    await expectRevert(marketAs(buyer).cancelStale(id, OV), 'cancelStale unlisted');
  });

  await test('enumeration fuzz: 120 listings, random cancel/buy/relist', async () => {
    await (await qcaw.mint(buyerAddr, PRICE * 10000n, OV)).wait();
    await (await qcaw.mint(thirdAddr, PRICE * 10000n, OV)).wait();
    await (await qcawAs(buyer).approve(marketAddr, PRICE * 10000n, OV)).wait();
    await (await qcawAs(third).approve(marketAddr, PRICE * 10000n, OV)).wait();
    await (await nft.setApprovalForAll(marketAddr, true, OV)).wait();
    await (await nftAs(buyer).setApprovalForAll(marketAddr, true, OV)).wait();
    await (await nftAs(third).setApprovalForAll(marketAddr, true, OV)).wait();
    const actorOf = (addr) => addr === sellerAddr ? seller : addr === buyerAddr ? buyer : third;
    const buyerFor = (sellerA) => sellerA === buyerAddr ? third : buyer;

    const model = new Map(); // id -> {seller, price}
    const owners = new Map(); // id -> owner address
    const allIds = [];
    for (let i = 0; i < 120; i++) {
      const id = await mintTo(seller);
      const price = PRICE + BigInt(i) * 10n ** 18n;
      await (await market.list(id, price, OV)).wait();
      model.set(id, { seller: sellerAddr, price });
      owners.set(id, sellerAddr);
      allIds.push(id);
    }
    // Deterministic RNG (mulberry32) so failures reproduce.
    let seed = 0x42c0ffee;
    const rand = () => {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    async function checkInvariant(label) {
      assert.equal(await market.totalListings(), BigInt(model.size), label + ': total');
      const seen = new Map();
      let offset = 0;
      for (;;) {
        const [ids, sellers, prices, expiries] = await market.getListings(offset, 37);
        if (ids.length === 0) break;
        ids.forEach((rawId, i) => {
          const id = Number(rawId);
          assert.ok(!seen.has(id), label + ': duplicate id ' + id);
          seen.set(id, { seller: sellers[i], price: prices[i], expiresAt: expiries[i] });
        });
        offset += ids.length;
      }
      assert.equal(seen.size, model.size, label + ': enumerated size');
      for (const [id, want] of model) {
        const got = seen.get(id);
        assert.ok(got, label + ': missing id ' + id);
        assert.equal(got.seller, want.seller, label + ': seller of ' + id);
        assert.equal(got.price, want.price, label + ': price of ' + id);
        assert.ok(got.expiresAt > 0n, label + ': expiry of ' + id);
        const [ds, dp, de, da] = await market.listingDetails(id);
        assert.deepEqual([ds, dp, da], [want.seller, want.price, true]);
        assert.equal(de, got.expiresAt, label + ': details expiry of ' + id);
      }
    }
    await checkInvariant('initial');
    for (let step = 0; step < 300; step++) {
      const id = allIds[Math.floor(rand() * allIds.length)];
      const listed = model.get(id);
      const roll = rand();
      if (listed && roll < 0.4) {
        await (await marketAs(actorOf(listed.seller)).cancel(id, OV)).wait();
        model.delete(id);
      } else if (listed) {
        const buyerSigner = buyerFor(listed.seller);
        await (await marketAs(buyerSigner).buy(id, OV)).wait();
        owners.set(id, await buyerSigner.getAddress());
        model.delete(id);
      } else {
        const owner = owners.get(id);
        const price = PRICE + BigInt(Math.floor(rand() * 500)) * 10n ** 18n;
        await (await marketAs(actorOf(owner)).list(id, price, OV)).wait();
        model.set(id, { seller: owner, price });
      }
      if (step % 50 === 49) await checkInvariant('step ' + (step + 1));
    }
    await checkInvariant('final');
    for (const [id, want] of [...model]) {
      await (await marketAs(actorOf(want.seller)).cancel(id, OV)).wait();
    }
    assert.equal(await market.totalListings(), 0n);
  });


  console.log(`\n${passed} tests passed`);
  await server.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
