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

const here = dirname(fileURLToPath(import.meta.url));
const RPC = process.env.QL1_RPC ?? 'https://evm-rpc-ql1.mschihuahua.org';
const artifact = JSON.parse(
  readFileSync(join(here, 'CawNameMarketplace.json'), 'utf8'),
);
const { cawName: CAW_NAME, qCaw: QCAW } = artifact;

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

  console.log(`qCAW symbol: ${asString(await call(QCAW, SEL.symbol))}`);
  console.log(`qCAW decimals: ${asUint(await call(QCAW, SEL.decimals))}`);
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
