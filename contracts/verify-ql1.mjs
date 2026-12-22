// Read-only verification against live QL1 (no signing, no sending):
//   - chain id, contract code presence at the hardcoded addresses
//   - CawName ERC-721 surface the marketplace calls
//     (ownerOf / getApproved / isApprovedForAll / supportsInterface)
//   - qCAW ERC-20 surface (symbol / decimals / totalSupply / balanceOf /
//     allowance; transferFrom shares the ERC-721 selector 0x23b872dd)
//   - eth_estimateGas for creating the marketplace from the compiled
//     artifact, proving QL1 accepts the Paris bytecode
//
// Usage: node contracts/verify-ql1.mjs   (QL1_RPC overrides the endpoint)

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytecodeSha256, compileMarketplace } from './compile.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RPC = process.env.QL1_RPC ?? 'https://evm-rpc-ql1.mschihuahua.org';
const artifact = JSON.parse(
  readFileSync(join(here, 'CawNameMarketplace.json'), 'utf8'),
);
// Independently hardcoded known addresses: the artifact must agree
// with these, not merely with itself.
const CAW_NAME = '0x864f08Af11F6DC2c0De42562e4664d4f033D393f';
const QCAW = '0xd2140E16aDf37194036865E90BbCA1139b739d0D';
function assertEq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${expected}, got ${actual}`);
  }
  const shown = String(actual).length > 80 ? String(actual).slice(0, 77) + '…' : actual;
  console.log(`assert ok: ${label} = ${shown}`);
}
assertEq(artifact.cawName, CAW_NAME, 'artifact cawName');
assertEq(artifact.qCaw, QCAW, 'artifact qCaw');
assertEq(artifact.chainId, 766, 'artifact chainId');
assertEq(artifact.feeBps, 0, 'artifact feeBps');
assertEq(artifact.evmVersion, 'paris', 'artifact evmVersion');

// Artifact vs deploy-page bytecode.json must be identical.
const deployArtifact = JSON.parse(
  readFileSync(join(here, '..', 'docs', 'marketplace-deploy', 'bytecode.json'), 'utf8'),
);
assertEq(deployArtifact.bytecode, artifact.bytecode, 'deploy bytecode == artifact bytecode');
assertEq(deployArtifact.deployedBytecode, artifact.deployedBytecode, 'deploy runtime == artifact runtime');

// Length/hash fields must match the actual bytecode.
for (const [label, code, len, hash] of [
  ['creation', artifact.bytecode, artifact.bytecodeLength, artifact.bytecodeSha256],
  ['runtime', artifact.deployedBytecode, artifact.deployedBytecodeLength, artifact.deployedBytecodeSha256],
]) {
  assertEq((code.length - 2) / 2, len, `${label} length`);
  assertEq(bytecodeSha256(code), hash, `${label} sha256`);
}
// Deploy page pin (creation) and viewer pin (runtime) must match.
const deployHtml = readFileSync(
  join(here, '..', 'docs', 'marketplace-deploy', 'index.html'), 'utf8');
assertEq(Number(deployHtml.match(/bytecodeLength:\s*(\d+)/)?.[1]),
  artifact.bytecodeLength, 'deploy page pinned length');
assertEq(deployHtml.match(/bytecodeSha256:\s*'([0-9a-f]{64})'/)?.[1],
  artifact.bytecodeSha256, 'deploy page pinned sha256');
const viewerJs = readFileSync(join(here, '..', 'docs', 'viewer.js'), 'utf8');
assertEq(
  viewerJs.match(/CAW_MARKETPLACE_RUNTIME_SHA256\s*=\s*'([0-9a-f]{64})'/)?.[1],
  artifact.deployedBytecodeSha256, 'viewer pinned runtime sha256');
// Recompiling the source must reproduce the artifact exactly.
const recompiled = compileMarketplace();
assertEq(recompiled.bytecode, artifact.bytecode, 'recompiled creation bytecode');
assertEq(recompiled.deployedBytecode, artifact.deployedBytecode, 'recompiled runtime bytecode');
assertEq(JSON.stringify(recompiled.abi), JSON.stringify(artifact.abi), 'recompiled ABI');

const SEL = {
  ownerOf: '0x6352211e',
  getApproved: '0x081812fc',
  isApprovedForAll: '0xe985e9c5',
  supportsInterface: '0x01ffc9a7',
  balanceOf: '0x70a08231',
  allowance: '0xdd62ed3e',
  decimals: '0x313ce567',
  symbol: '0x95d89b41',
  totalSupply: '0x18160ddd',
  // Deposited-qCAW-per-name read used by docs/viewer.js (cawBalanceOf).
  cawBalanceOf: '0x532f3a34',
};
const word = (value) => BigInt(value).toString(16).padStart(64, '0');
const addrWord = (addr) => addr.slice(2).toLowerCase().padStart(64, '0');

let nextId = 1;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const body = await res.json();
  if (body.error) {
    throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  }
  return body.result;
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const asUint = (hex) => BigInt(hex);
const asAddr = (hex) => `0x${hex.slice(-40)}`;
const asBool = (hex) => asUint(hex) !== 0n;
function asString(hex) {
  const bytes = Buffer.from(hex.slice(2), 'hex');
  const length = Number(BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`));
  return bytes.subarray(64, 64 + length).toString('utf8');
}

async function main() {
  console.log(`RPC: ${RPC}`);
  const chainId = Number(asUint(await rpc('eth_chainId', [])));
  console.log(`chainId: ${chainId}`);
  if (chainId !== 766) throw new Error(`expected QL1 chainId 766, got ${chainId}`);

  for (const [label, addr] of [['CawName', CAW_NAME], ['qCAW', QCAW]]) {
    const code = await rpc('eth_getCode', [addr, 'latest']);
    console.log(`${label} ${addr}: ${(code.length - 2) / 2} bytes of code`);
    if (code === '0x') throw new Error(`${label} has no code at ${addr}`);
  }

  const erc721 = await call(
    CAW_NAME,
    SEL.supportsInterface + '80ac58cd'.padEnd(64, '0'),
  );
  const erc165 = await call(
    CAW_NAME,
    SEL.supportsInterface + '01ffc9a7'.padEnd(64, '0'),
  );
  console.log(`CawName supportsInterface ERC-721: ${asBool(erc721)}, ERC-165: ${asBool(erc165)}`);

  const owner1 = asAddr(await call(CAW_NAME, SEL.ownerOf + word(1)));
  const approved1 = asAddr(await call(CAW_NAME, SEL.getApproved + word(1)));
  const operator = asBool(
    await call(
      CAW_NAME,
      SEL.isApprovedForAll + addrWord(owner1) + addrWord(QCAW),
    ),
  );
  const deposited1 = asUint(await call(CAW_NAME, SEL.cawBalanceOf + word(1)));
  console.log(`CawName ownerOf(1): ${owner1}`);
  console.log(`CawName getApproved(1): ${approved1}`);
  console.log(`CawName isApprovedForAll(ownerOf(1), qCAW): ${operator}`);
  console.log(`CawName deposited qCAW of #1 (raw): ${deposited1}`);

  assertEq(asString(await call(QCAW, SEL.symbol)), 'qCAW', 'qCAW symbol');
  assertEq(Number(asUint(await call(QCAW, SEL.decimals))), 18, 'qCAW decimals');
  assertEq(asBool(erc721), true, 'CawName ERC-721 interface');
  assertEq(asBool(erc165), true, 'CawName ERC-165 interface');
  console.log(`qCAW totalSupply (raw): ${asUint(await call(QCAW, SEL.totalSupply))}`);
  console.log(
    `qCAW balanceOf(CawName) (raw): ${asUint(await call(QCAW, SEL.balanceOf + addrWord(CAW_NAME)))}`,
  );
  console.log(
    `qCAW allowance(ownerOf(1), CawName) (raw): ${asUint(
      await call(QCAW, SEL.allowance + addrWord(owner1) + addrWord(CAW_NAME)),
    )}`,
  );

  const creationBytes = (artifact.bytecode.length - 2) / 2;
  const runtimeBytes = (artifact.deployedBytecode.length - 2) / 2;
  console.log(
    `marketplace creation bytecode: ${creationBytes} bytes, runtime: ${runtimeBytes} bytes (${artifact.compiler}, ${artifact.evmVersion})`,
  );
  const estimate = await rpc('eth_estimateGas', [
    {
      from: '0x0000000000000000000000000000000000000001',
      data: artifact.bytecode,
      value: '0x0',
    },
  ]);
  console.log(`eth_estimateGas (creation, unsigned): ${asUint(estimate)}`);
  console.log('QL1 verification OK (nothing was signed or sent)');
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
