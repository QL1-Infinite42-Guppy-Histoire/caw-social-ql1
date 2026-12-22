// Compile CawNameMarketplace for QL1 and write the artifacts:
//   contracts/CawNameMarketplace.json      (abi + creation/runtime bytecode)
//   docs/marketplace-deploy/bytecode.json  (loaded by the deploy page)
//
// QL1 is pre-Shanghai, so this pins evmVersion "paris" and fails the build
// if a PUSH0 opcode appears in the creation or runtime code.
//
// Usage: node contracts/compile.mjs
// solc is resolved from $SOLC_PATH, ./node_modules, or the sibling
// guppytube workspace (~/workspace/guppytube/node_modules/solc).

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const require = createRequire(import.meta.url);

export const CAW_NAME = '0x864f08Af11F6DC2c0De42562e4664d4f033D393f';
export const QCAW = '0xd2140E16aDf37194036865E90BbCA1139b739d0D';
export const EVM_VERSION = 'paris';

function loadSolc() {
  const candidates = [
    process.env.SOLC_PATH,
    join(repoRoot, 'node_modules', 'solc'),
    join(repoRoot, '..', 'guppytube', 'node_modules', 'solc'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return require(candidate);
  }
  throw new Error(
    `solc not found; tried: ${candidates.join(', ')} (set SOLC_PATH)`,
  );
}

/// True if the code contains a real PUSH0 opcode. Scans actual opcode
/// positions (skipping PUSH immediates) and strips the CBOR metadata
/// trailer first — a naive byte/opcode-string search false-positives on
/// 0x5f bytes inside the metadata hash.
export function hasPush0(hex) {
  let bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (bytes.length > 2) {
    const metaLen = bytes.readUInt16BE(bytes.length - 2);
    if (metaLen > 0 && metaLen + 2 < bytes.length) {
      const trailer = bytes.subarray(bytes.length - 2 - metaLen);
      // solc metadata contains the "dsolc" CBOR key (64736f6c63).
      if (trailer.includes(Buffer.from('64736f6c63', 'hex'))) {
        bytes = bytes.subarray(0, bytes.length - 2 - metaLen);
      }
    }
  }
  for (let i = 0; i < bytes.length; i++) {
    const op = bytes[i];
    if (op === 0x5f) return true; // PUSH0
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f; // skip PUSHn immediate
  }
  return false;
}

export function marketplaceSource() {
  return readFileSync(join(here, 'CawNameMarketplace.sol'), 'utf8');
}

/// Compile the given sources ({ fileName: source }) and return
/// { contractName: { abi, bytecode, deployedBytecode } } for every contract.
export function compileSources(sources) {
  const solc = loadSolc();
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(
      Object.entries(sources).map(([name, content]) => [name, { content }]),
    ),
    settings: {
      evmVersion: EVM_VERSION,
      optimizer: { enabled: true, runs: 200 },
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode.object',
            'evm.bytecode.opcodes',
            'evm.deployedBytecode.object',
            'evm.deployedBytecode.opcodes',
          ],
        },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error');
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  }
  for (const warning of output.errors ?? []) {
    console.warn(warning.formattedMessage);
  }
  const contracts = {};
  for (const file of Object.values(output.contracts ?? {})) {
    for (const [name, compiled] of Object.entries(file)) {
      for (const [label, code] of [
        ['creation', compiled.evm.bytecode.object],
        ['runtime', compiled.evm.deployedBytecode.object],
      ]) {
        if (hasPush0(code)) {
          throw new Error(`${name} ${label} code contains PUSH0 (QL1 cannot run it)`);
        }
      }
      contracts[name] = {
        abi: compiled.abi,
        bytecode: `0x${compiled.evm.bytecode.object}`,
        deployedBytecode: `0x${compiled.evm.deployedBytecode.object}`,
      };
    }
  }
  return { contracts, solcVersion: solc.version() };
}

export function compileMarketplace(source = marketplaceSource()) {
  const { contracts, solcVersion } = compileSources({
    'CawNameMarketplace.sol': source,
  });
  return { ...contracts.CawNameMarketplace, solcVersion };
}

export function bytecodeSha256(bytecode) {
  return createHash('sha256')
    .update(Buffer.from(bytecode.replace(/^0x/, ''), 'hex'))
    .digest('hex');
}

function main() {
  const { abi, bytecode, deployedBytecode, solcVersion } = compileMarketplace();
  const artifact = {
    contractName: 'CawNameMarketplace',
    chain: 'QL1',
    chainId: 766,
    cawName: CAW_NAME,
    qCaw: QCAW,
    feeBps: 0,
    compiler: `solc ${solcVersion}`,
    evmVersion: EVM_VERSION,
    optimizer: { enabled: true, runs: 200 },
    // The deploy page hard-checks these against its own pinned copies
    // before enabling the deploy button, so a stale CDN artifact can
    // never be deployed by accident.
    bytecodeLength: (bytecode.length - 2) / 2,
    bytecodeSha256: bytecodeSha256(bytecode),
    deployedBytecodeLength: (deployedBytecode.length - 2) / 2,
    deployedBytecodeSha256: bytecodeSha256(deployedBytecode),
    abi,
    bytecode,
    deployedBytecode,
  };
  writeFileSync(
    join(here, 'CawNameMarketplace.json'),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
  const deployDir = join(repoRoot, 'docs', 'marketplace-deploy');
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(
    join(deployDir, 'bytecode.json'),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
  // Cross-check every pinned copy of the hashes: the deploy page pins
  // the creation length/SHA-256, the web viewer pins the runtime
  // SHA-256 it verifies before any marketplace write. A mismatch means
  // a stale pin would either block deployment or, worse, bless the
  // wrong bytecode — fail the build until the pins are updated.
  const deployHtml = readFileSync(join(deployDir, 'index.html'), 'utf8');
  const pinLength = deployHtml.match(/bytecodeLength:\s*(\d+)/);
  const pinHash = deployHtml.match(/bytecodeSha256:\s*'([0-9a-f]{64})'/);
  if (!pinLength || Number(pinLength[1]) !== artifact.bytecodeLength ||
      !pinHash || pinHash[1] !== artifact.bytecodeSha256) {
    throw new Error(
      'docs/marketplace-deploy/index.html pinned bytecodeLength/' +
      'bytecodeSha256 do not match the compiled creation bytecode ' +
      `(${artifact.bytecodeLength} bytes, ${artifact.bytecodeSha256}). ` +
      'Update the pins in the deploy page, then re-run compile.',
    );
  }
  const viewerJs = readFileSync(join(repoRoot, 'docs', 'viewer.js'), 'utf8');
  const runtimePin = viewerJs.match(
    /CAW_MARKETPLACE_RUNTIME_SHA256\s*=\s*'([0-9a-f]{64})'/,
  );
  if (!runtimePin || runtimePin[1] !== artifact.deployedBytecodeSha256) {
    throw new Error(
      'docs/viewer.js CAW_MARKETPLACE_RUNTIME_SHA256 does not match ' +
      'the compiled runtime bytecode ' +
      `(${artifact.deployedBytecodeLength} bytes, ` +
      `${artifact.deployedBytecodeSha256}). Update the pin in ` +
      'viewer.js, then re-run compile.',
    );
  }
  const bytes = (hex) => (hex.length - 2) / 2;
  console.log(`solc ${solcVersion}, evmVersion ${EVM_VERSION}, no PUSH0`);
  console.log(`creation bytecode: ${bytes(bytecode)} bytes`);
  console.log(`creation bytecode sha256: ${bytecodeSha256(bytecode)}`);
  console.log(`runtime bytecode:  ${bytes(deployedBytecode)} bytes`);
  console.log(`runtime bytecode sha256: ${bytecodeSha256(deployedBytecode)}`);
  console.log('deploy page + viewer hash pins match');
  console.log('wrote contracts/CawNameMarketplace.json');
  console.log('wrote docs/marketplace-deploy/bytecode.json');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
