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
    const [ids, sellers, prices] = await prod.getListings(0, 10);
    assert.deepEqual([ids.length, sellers.length, prices.length], [0, 0, 0]);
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
      await listApproved(id, PRICE + BigInt(i));
      ids.push(id);
    }
    assert.equal(await market.totalListings(), 5n);
    let [pageIds, pageSellers, pagePrices] = await market.getListings(0, 2);
    assert.deepEqual(pageIds.map(Number), [ids[0], ids[1]]);
    assert.ok(pageSellers.every((s) => s === sellerAddr));
    assert.deepEqual([...pagePrices], [PRICE, PRICE + 1n]);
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
    assert.deepEqual([...pagePrices], [PRICE, PRICE + 4n, PRICE + 2n, PRICE + 3n]);
    // The swapped entry is still buyable at its own price.
    await (await marketAs(buyer).buy(ids[4], OV)).wait();
    [pageIds] = await market.getListings(0, 10);
    assert.deepEqual(pageIds.map(Number), [ids[0], ids[3], ids[2]]);
    for (const id of [ids[0], ids[2], ids[3]]) await (await market.cancel(id, OV)).wait();
    assert.equal(await market.totalListings(), 0n);
  });

  console.log(`\n${passed} tests passed`);
  await server.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
